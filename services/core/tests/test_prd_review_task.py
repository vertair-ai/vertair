"""
New PRD REQ-04: one review task per finished or stopped draft.

A drafting task (a task with a ``drafts`` link to its PRD step item) that
moves to a status whose baseline is ``done``, ``needs-clarification``,
``failed`` or ``cancelled`` gets one ``ready`` task under the step item,
assigned to the requester, with no agent and no artifact link, and linked to
it by ``reviews``. One test per acceptance row, and one per case that
creates none.

The step item and its drafting task are made as the request makes them
(``library/prd_requests.py``): through ``store.create_work_item`` and
``store.create_link`` with the requester as the actor. Status changes go
through ``store.transition_status`` and the command consumer's
``handle_command``, the paths ScrumMaster's report, Core's rollup and the
admin reach.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import Client

from artifacts.definition_steps import DRAFTS_LINK_TYPE, PRD_STEP_IRI, PRD_STEP_NAME_PREFIX, REVIEWS_LINK_TYPE
from tests.test_library_decision_put import pm_agents  # noqa: F401 - a pytest fixture, used by name
from tests.test_v82_audit_story_support import DRAFTING
from workitems import assignment, command_consumer, prd_review, project_config, store, write_gate
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemComment, WorkItemLink

PROJECT = 'test-project'
REQUESTER = 'ada'
TITLE = 'Billing'
STOPS = ['done', 'needs-clarification', 'failed', 'cancelled']


@pytest.fixture
def env(clean_db, pm_agents):  # noqa: F811 - pm_agents is the imported fixture
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    get_user_model().objects.create_user(REQUESTER).groups.add(group)
    return group


def request_prd(*, requester=REQUESTER, title=TITLE, status='in-progress') -> tuple[uuid.UUID, uuid.UUID]:
    """The step item and its drafting task, as a PRD request makes them, the
    task then moved to ``status``. Returns (step id, task id)."""
    step_id, task_id = uuid.uuid4(), uuid.uuid4()
    write = {'actor': requester, 'origin': write_gate.Origins.ADMIN_UI}
    store.create_work_item({'id': step_id, 'project': PROJECT, 'type': PRD_STEP_IRI, 'status': 'proposed',
                            'displayName': PRD_STEP_NAME_PREFIX + title}, **write)
    store.create_work_item({'id': task_id, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'parentId': step_id, 'displayName': f'Draft Major-version PRD: {title}',
                            'assigneeAgentId': DRAFTING, 'description': 'Produced type: Major-version PRD'},
                           **write)
    store.create_link(task_id, step_id, DRAFTS_LINK_TYPE, **write)
    if status != 'ready':
        move(task_id, status)
    return step_id, task_id


def move(item_id, *statuses, actor='scrummaster'):
    for status in statuses:
        store.transition_status(item_id, status, actor=actor)


def status_command(item_id, status, message_id=None):
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'transitionStatus', 'actor': 'scrummaster', 'workItemId': str(item_id), 'status': status})
    if message_id:
        envelope['messageId'] = message_id
    return envelope


def reviews(task_id) -> list[WorkItem]:
    ids = WorkItemLink.objects.filter(to_work_item_id=task_id, link_type=REVIEWS_LINK_TYPE) \
        .values_list('from_work_item_id', flat=True)
    return list(WorkItem.all_objects.filter(id__in=ids).order_by('created_at', 'id'))


def item(item_id) -> WorkItem:
    return WorkItem.all_objects.get(id=item_id)


# ------------------------------------------------------------------ created

@pytest.mark.parametrize('stop', STOPS)
def test_req04_each_stop_reached_from_in_progress_creates_one_review_task_for_the_requester(env, stop):
    step_id, task_id = request_prd()

    move(task_id, stop)

    assert item(task_id).status == stop
    (review,) = reviews(task_id)
    assert (review.type, review.display_name, review.status, review.parent_id, review.project) == (
        'task', 'PRD draft: Billing', 'ready', step_id, PROJECT)
    assert review.assignee_user.get_username() == REQUESTER
    assert review.assignee_agent_id is None, 'a task with no agent is never dispatched'
    assert not WorkItemArtifactLink.objects.filter(work_item=review).exists()
    assert review.description == prd_review.DESCRIPTION
    assert set(review.history.values_list('actor', flat=True)) == {'platform:core'}
    (link,) = WorkItemLink.objects.filter(from_work_item=review)
    assert (link.link_type, link.to_work_item_id) == (REVIEWS_LINK_TYPE, task_id)


def test_req04_the_review_task_takes_the_whole_step_name_when_it_no_longer_starts_with_the_prefix(env):
    step_id, task_id = request_prd()
    WorkItem.objects.filter(id=step_id).update(display_name='Billing, renamed')

    move(task_id, 'done')

    (review,) = reviews(task_id)
    assert review.display_name == 'PRD draft: Billing, renamed'


def test_req04_the_review_task_is_listed_under_assigned_to_me(env):
    _, task_id = request_prd()
    move(task_id, 'needs-clarification')

    (review,) = reviews(task_id)
    listed = Client().get('/work-items', {'assigneeUser': REQUESTER}).json()
    assert [row['id'] for row in listed] == [str(review.id)]


def test_req04_the_step_item_is_not_done_while_the_review_task_is_open(env):
    step_id, task_id = request_prd()

    move(task_id, 'done')

    (review,) = reviews(task_id)
    assert item(step_id).status != 'done'
    move(review.id, 'in-progress', 'done')
    assert item(step_id).status == 'done'


# ------------------------------------------------------------- none created

def test_req04_a_repeated_report_creates_none(env):
    _, task_id = request_prd()

    move(task_id, 'done')
    move(task_id, 'done')

    assert len(reviews(task_id)) == 1


def test_req04_a_repeated_status_command_creates_none(env):
    _, task_id = request_prd()

    command_consumer.handle_command(status_command(task_id, 'failed', message_id='report-1'))
    command_consumer.handle_command(status_command(task_id, 'failed', message_id='report-1'))
    command_consumer.handle_command(status_command(task_id, 'failed', message_id='report-2'))

    assert item(task_id).status == 'failed'
    assert len(reviews(task_id)) == 1


@pytest.mark.parametrize('review_status', ['ready', 'done'], ids=['review-open', 'review-finished'])
def test_req04_a_draft_stopped_with_a_question_then_cancelled_has_one_review_task(env, review_status):
    _, task_id = request_prd()
    move(task_id, 'needs-clarification')
    (review,) = reviews(task_id)
    if review_status == 'done':
        move(review.id, 'in-progress', 'done')

    move(task_id, 'cancelled')

    assert item(task_id).status == 'cancelled'
    assert reviews(task_id) == [review]


@pytest.mark.parametrize('stop', ['done', 'failed'])
def test_req04_a_cancel_after_any_reviewed_stop_creates_none(env, stop):
    _, task_id = request_prd()
    move(task_id, stop)
    (review,) = reviews(task_id)
    move(review.id, 'in-progress', 'done')

    move(task_id, 'cancelled')

    assert reviews(task_id) == [review]


def test_req04_a_task_without_a_drafts_link_creates_none(env):
    step_id, task_id = request_prd()
    other = uuid.uuid4()
    store.create_work_item({'id': other, 'project': PROJECT, 'type': 'task', 'status': 'in-progress',
                            'parentId': step_id, 'displayName': 'Not a draft'}, actor=REQUESTER)

    for status in STOPS:
        sibling = uuid.uuid4()
        store.create_work_item({'id': sibling, 'project': PROJECT, 'type': 'task', 'status': 'in-progress',
                                'displayName': f'Plain {status}'}, actor=REQUESTER)
        move(sibling, status)
        assert reviews(sibling) == []
    move(other, 'done')

    assert reviews(other) == []
    assert not WorkItemLink.objects.filter(link_type=REVIEWS_LINK_TYPE).exists()


def test_req04_an_open_review_task_blocks_a_second_and_a_deleted_one_does_not(env):
    _, task_id = request_prd()
    move(task_id, 'needs-clarification')
    (first,) = reviews(task_id)

    move(task_id, 'in-progress', 'failed')
    assert reviews(task_id) == [first], 'the open review task covers this stop'

    move(task_id, 'in-progress')
    WorkItem.objects.filter(id=first.id).update(deleted_at=first.updated_at)
    move(task_id, 'done')
    assert len(reviews(task_id)) == 2


def test_req04_a_deleted_step_item_creates_none(env):
    step_id, task_id = request_prd()
    WorkItem.objects.filter(id=step_id).update(deleted_at=item(step_id).updated_at)

    move(task_id, 'done')

    assert item(task_id).status == 'done'
    assert reviews(task_id) == []


@pytest.mark.parametrize('change', ['inactive', 'not-assignable', 'gone'])
def test_req04_a_requester_who_can_no_longer_be_assigned_gets_none_and_one_comment(env, change):
    _, task_id = request_prd()
    user = get_user_model().objects.get(username=REQUESTER)
    if change == 'inactive':
        user.is_active = False
        user.save()
    elif change == 'not-assignable':
        user.groups.remove(env)
    else:
        user.delete()

    move(task_id, 'done')

    assert item(task_id).status == 'done'
    assert reviews(task_id) == []
    (comment,) = WorkItemComment.objects.filter(work_item_id=task_id)
    assert comment.author == 'platform:core'
    assert REQUESTER in comment.body and 'can no longer be assigned' in comment.body


def test_req04_a_project_that_does_not_record_writes_in_core_creates_none(env, monkeypatch):
    _, task_id = request_prd()
    task = item(task_id)
    monkeypatch.setattr(write_gate, 'mode_of', lambda project: project_config.JIRA)

    prd_review.after_status_change(task, 'in-progress', 'done')

    assert reviews(task_id) == []
    assert not WorkItemComment.objects.filter(work_item_id=task_id).exists()


# ---------------------------------------------------------------- atomicity

def test_req04_a_failure_at_its_creation_leaves_the_status_and_the_redelivery_does_both(env, monkeypatch):
    _, task_id = request_prd()
    real_create = store.create_work_item

    def failing_create(fields, **kwargs):
        if fields['displayName'].startswith(prd_review.NAME_PREFIX):
            raise RuntimeError('injected failure')
        return real_create(fields, **kwargs)

    monkeypatch.setattr(store, 'create_work_item', failing_create)
    with pytest.raises(RuntimeError, match='injected failure'):
        command_consumer.handle_command(status_command(task_id, 'done', message_id='report-1'))
    assert item(task_id).status == 'in-progress'
    assert reviews(task_id) == []

    monkeypatch.setattr(store, 'create_work_item', real_create)
    command_consumer.handle_command(status_command(task_id, 'done', message_id='report-1'))
    assert item(task_id).status == 'done'
    assert len(reviews(task_id)) == 1

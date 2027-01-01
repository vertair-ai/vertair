"""
Reshape Features REQ-07 (the task): the review task of a feature draft.

When the drafting task of a request to merge planned features stops,
Core creates one review task by the rule of New PRD REQ-04
(``workitems/prd_review.py``), with the texts of REQ-07's table: the name
``Feature draft: <title>``, the description of a feature draft, and a comment
that names a "feature review task" when the requester can no longer be
assigned. The review of a PRD draft keeps its texts to the letter.

The step item and its drafting task are made as the request makes them
(``library/feature_requests.py``): a step item of the type ``lifecycleStep4``
without a parent, named with ``FEATURE_STEP_NAME_PREFIX``, a drafting task
under it whose description holds the request's block
(``feature_requests.task_description``), and a ``drafts`` link, each through
``store`` with the requester as the actor. Status changes go through
``store.transition_status``, as in ``tests/test_prd_review_task.py``.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group

from artifacts.definition_steps import (
    DRAFTS_LINK_TYPE, FEATURE_STEP_IRI, FEATURE_STEP_NAME_PREFIX, REVIEWS_LINK_TYPE,
)
from library import feature_requests
from library.feature_requests import RequestedFeature
from tests.test_library_decision_put import pm_agents  # noqa: F401 - a pytest fixture, used by name
from tests.test_prd_review_task import PROJECT, REQUESTER, item, move, request_prd, reviews
from tests.test_v82_audit_story_support import DRAFTING
from workitems import assignment, prd_review, store, write_gate
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemComment, WorkItemLink

PRD_ID = str(uuid.uuid4())
PRD_PATH = 'strategy/prds/pay/PRD.md'
MERGE_TITLE = 'Merge Billing + Invoices'
FEATURE_DESCRIPTION = ('Review the feature draft of the linked drafting task: read where it stands, then accept '
                       'it, answer its question, send it back, or close it without accepting.')
PRD_DESCRIPTION = ('Review the PRD draft of the linked drafting task: read where it stands, then accept it, '
                   'answer its question, or send it back.')


@pytest.fixture
def env(clean_db, pm_agents):  # noqa: F811 - pm_agents is the imported fixture
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    get_user_model().objects.create_user(REQUESTER).groups.add(group)
    return group


def _features() -> list[RequestedFeature]:
    return [RequestedFeature(str(uuid.uuid4()), 'strategy/prds/pay/features/billing.md'),
            RequestedFeature(f'{PRD_ID}:invoices', None)]


def request_reshape(*, title: str | None = None, status='in-progress') -> tuple[uuid.UUID, uuid.UUID]:
    """The step item and its drafting task, as a request to merge makes
    them, the task then moved to ``status``. Returns (step id, task id)."""
    title = title or MERGE_TITLE
    step_id, task_id = uuid.uuid4(), uuid.uuid4()
    write = {'actor': REQUESTER, 'origin': write_gate.Origins.ADMIN_UI}
    store.create_work_item({'id': step_id, 'project': PROJECT, 'type': FEATURE_STEP_IRI, 'status': 'proposed',
                            'displayName': FEATURE_STEP_NAME_PREFIX + title}, **write)
    store.create_work_item({
        'id': task_id, 'project': PROJECT, 'type': 'task', 'status': 'ready', 'parentId': step_id,
        'displayName': feature_requests.DRAFTING_TASK_PREFIX + title, 'assigneeAgentId': DRAFTING,
        'description': feature_requests.task_description('merge', PRD_ID, PRD_PATH, _features(),
                                                         'One page for both.'),
    }, **write)
    store.create_link(task_id, step_id, DRAFTS_LINK_TYPE, **write)
    if status != 'ready':
        move(task_id, status)
    return step_id, task_id


def send_back(task_id, review: WorkItem) -> None:
    """What ``send-back`` does (New PRD REQ-06): the draft reopens, then the
    review task closes."""
    move(task_id, 'ready', actor=REQUESTER)
    move(review.id, 'in-progress', 'done', actor=REQUESTER)


def unassignable_code() -> str:
    return assignment.validate_assignment(PROJECT, None, username=REQUESTER)['code']


# ------------------------------------------------------------------ created

@pytest.mark.parametrize('stop', ['done', 'needs-clarification', 'failed', 'cancelled'])
def test_req07_a_stopped_merge_gives_one_feature_review_task(env, stop):
    step_id, task_id = request_reshape()
    assert feature_requests.reshape_request(item(task_id)) is not None, 'the set-up makes a reshape request'

    move(task_id, stop)

    assert item(task_id).status == stop
    (review,) = reviews(task_id)
    assert (review.type, review.display_name, review.status, review.parent_id, review.project) == (
        'task', f'Feature draft: {MERGE_TITLE}', 'ready', step_id, PROJECT)
    assert review.description == FEATURE_DESCRIPTION == prd_review.FEATURE_DESCRIPTION
    assert review.assignee_user.get_username() == REQUESTER
    assert review.assignee_agent_id is None, 'a task with no agent is never dispatched'
    assert not WorkItemArtifactLink.objects.filter(work_item=review).exists()
    assert set(review.history.values_list('actor', flat=True)) == {'platform:core'}
    (link,) = WorkItemLink.objects.filter(from_work_item=review)
    assert (link.link_type, link.to_work_item_id) == (REVIEWS_LINK_TYPE, task_id)


def test_req07_the_title_is_the_step_name_without_the_feature_prefix_and_whole_when_renamed(env):
    _, task_id = request_reshape(title='Merge A + B')
    move(task_id, 'done')
    (review,) = reviews(task_id)
    assert review.display_name == 'Feature draft: Merge A + B'

    step_id, renamed = request_reshape()
    WorkItem.objects.filter(id=step_id).update(display_name='Billing, renamed')
    move(renamed, 'done')
    (review,) = reviews(renamed)
    assert review.display_name == 'Feature draft: Billing, renamed'


def test_req07_a_sent_back_draft_that_finishes_again_gives_one_new_review_task(env):
    _, task_id = request_reshape()
    move(task_id, 'done')
    (first,) = reviews(task_id)

    send_back(task_id, first)
    assert reviews(task_id) == [first], 'a send-back creates no review task'
    move(task_id, 'in-progress', 'done')

    first, second = reviews(task_id)
    assert (first.status, second.status) == ('done', 'ready')
    assert (second.display_name, second.description) == (f'Feature draft: {MERGE_TITLE}', FEATURE_DESCRIPTION)
    assert second.assignee_user.get_username() == REQUESTER


def test_req07_an_open_feature_review_task_blocks_a_second(env):
    _, task_id = request_reshape()
    move(task_id, 'needs-clarification')
    (first,) = reviews(task_id)

    move(task_id, 'in-progress', 'failed')

    assert reviews(task_id) == [first]


@pytest.mark.parametrize('change', ['inactive', 'not-assignable', 'gone'])
def test_req07_a_requester_who_can_no_longer_be_assigned_gets_the_comment_of_a_feature_review_task(env, change):
    _, task_id = request_reshape()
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
    assert comment.body == (f'No feature review task was created for this draft, because the requester '
                            f'"{REQUESTER}" can no longer be assigned ({unassignable_code()}).')


# --------------------------------------------------------------- PRD drafts

def test_req07_the_review_of_a_prd_draft_keeps_its_texts_to_the_letter(env):
    step_id, task_id = request_prd()

    move(task_id, 'done')

    (review,) = reviews(task_id)
    assert (review.display_name, review.description, review.parent_id) == (
        'PRD draft: Billing', PRD_DESCRIPTION, step_id)
    assert prd_review.DESCRIPTION == PRD_DESCRIPTION


def test_req07_the_comment_for_a_prd_draft_keeps_its_text_to_the_letter(env):
    _, task_id = request_prd()
    get_user_model().objects.filter(username=REQUESTER).update(is_active=False)

    move(task_id, 'done')

    (comment,) = WorkItemComment.objects.filter(work_item_id=task_id)
    assert comment.body == (f'No PRD review task was created for this draft, because the requester '
                            f'"{REQUESTER}" can no longer be assigned ({unassignable_code()}).')


def test_req07_a_drafting_task_whose_block_cannot_be_read_keeps_the_texts_of_a_prd_draft(env):
    """Only a task that ``reshape_request`` recognizes gets the feature
    texts; any other task with a ``drafts`` link keeps the present ones."""
    _, task_id = request_reshape(status='ready')
    WorkItem.objects.filter(id=task_id).update(description='Produced type: Feature Specification')

    move(task_id, 'in-progress', 'done')

    (review,) = reviews(task_id)
    assert (review.display_name, review.description) == (f'PRD draft: {FEATURE_STEP_NAME_PREFIX}{MERGE_TITLE}',
                                                         PRD_DESCRIPTION)


def test_req07_a_drafting_task_whose_block_asks_for_a_split_keeps_the_texts_of_a_prd_draft(env):
    """Core knows only the merge: a block with ``Request: split`` is no
    reshape request, so its review gets the present texts."""
    _, task_id = request_reshape(status='ready')
    description = item(task_id).description
    assert 'Request: merge\n' in description
    WorkItem.objects.filter(id=task_id).update(description=description.replace('Request: merge', 'Request: split', 1))
    assert feature_requests.reshape_request(item(task_id)) is None

    move(task_id, 'in-progress', 'done')

    (review,) = reviews(task_id)
    assert (review.display_name, review.description) == (f'PRD draft: {FEATURE_STEP_NAME_PREFIX}{MERGE_TITLE}',
                                                         PRD_DESCRIPTION)

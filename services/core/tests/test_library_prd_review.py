"""
New PRD REQ-05 and REQ-06: ``prdReview`` in ``GET /api/work-items/<id>``, and
``POST /api/work-items/<id>/review``, through Core's real HTTP routes and
real session middleware.

The step item and its drafting task are made as a PRD request makes them
(``library/prd_requests.py``). The review task is the one Core creates when
the drafting task stops (REQ-04, ``workitems/prd_review.py``). One test per
row of REQ-06's table finds that the refusal writes nothing.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.test import Client
from django.utils import timezone

from artifacts.definition_steps import DRAFTS_LINK_TYPE, PRD_STEP_IRI, PRD_STEP_NAME_PREFIX, REVIEWS_LINK_TYPE
from artifacts.models import SOURCE_GIT, Artifact
from library.prd_reviews import send_back_comment
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, import_folder, issue, lib
from tests.test_library_decision_put import SECOND_PROJECT, manager, pm_agents, two_projects  # noqa: F401
from tests.test_library_work_item import PROJECT, new_item, person, read_item
from tests.test_library_work_item_comment import WAIT_S, finish, in_thread
from tests.test_v82_audit_story_support import DRAFTING
from workitems import project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents', 'two_projects']

REQUESTER = 'ada'
TITLE = 'Billing'
DRAFT_PATH = 'vertair/strategy/prds/billing.md'
STOPS = ['done', 'needs-clarification', 'failed', 'cancelled']


# ------------------------------------------------------------------ helpers

def request_prd(*, title=TITLE) -> tuple[str, str]:
    """The step item and its drafting task, as a PRD request makes them, the
    task moved to ``in-progress``. Returns (step id, task id)."""
    step_id, task_id = str(uuid.uuid4()), str(uuid.uuid4())
    write = {'actor': REQUESTER, 'origin': write_gate.Origins.ADMIN_UI}
    store.create_work_item({'id': step_id, 'project': PROJECT, 'type': PRD_STEP_IRI, 'status': 'proposed',
                            'displayName': PRD_STEP_NAME_PREFIX + title}, **write)
    store.create_work_item({'id': task_id, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'parentId': step_id, 'displayName': f'Draft Major-version PRD: {title}',
                            'assigneeAgentId': DRAFTING, 'description': 'Produced type: Major-version PRD'},
                           **write)
    store.create_link(task_id, step_id, DRAFTS_LINK_TYPE, **write)
    move(task_id, 'in-progress')
    return step_id, task_id


def move(item_id, *statuses, actor='scrummaster'):
    for status in statuses:
        store.transition_status(item_id, status, actor=actor)


def reviews(task_id) -> list[WorkItem]:
    ids = WorkItemLink.objects.filter(to_work_item_id=task_id, link_type=REVIEWS_LINK_TYPE) \
        .values_list('from_work_item_id', flat=True)
    return list(WorkItem.all_objects.filter(id__in=ids).order_by('created_at', 'id'))


def draft(stop='done', *, document=True) -> tuple[str, str, str, Artifact | None]:
    """A PRD request whose drafting task stopped at ``stop``, with its review
    task. With ``document``, the agent linked the draft to the step item.
    Returns (step id, drafting task id, review task id, document)."""
    step_id, task_id = request_prd()
    artifact = None
    if document:
        artifact = Artifact.objects.create(file=f'git/{DRAFT_PATH}', original_filename='', uploaded_by='agent',
                                           source=SOURCE_GIT, status='Draft')
        store.add_artifact_link(step_id, artifact.id, actor=DRAFTING)
    move(task_id, stop)
    (review,) = reviews(task_id)
    return step_id, task_id, str(review.id), artifact


def status_of(item_id) -> str:
    return WorkItem.all_objects.get(id=item_id).status


def post_review(client: Client, item_id, body, *, token: str | None = None):
    data = body if isinstance(body, (str, bytes)) else json.dumps(body)
    return client.post(f'/api/work-items/{item_id}/review', data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def snapshot() -> tuple:
    """What a review can write: comments, history rows and outbox events."""
    return (WorkItemComment.objects.count(), WorkItemHistory.objects.count(), OutboxEvent.objects.count())


def refused(response, before: tuple, status: int, error: str | None = None) -> dict:
    """The refusal's body, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert snapshot() == before
    body = response.json() if response['Content-Type'].startswith('application/json') else {}
    if error is not None:
        assert body['error'] == error
        assert body['message']
    return body


SEND_BACK = {'action': 'send-back', 'text': 'Cover refunds too.\n  Keep the rest. '}
FINISH = {'action': 'finish'}


# ------------------------------------------- Shared Library REQ-07: owner

def test_req07_a_request_whose_first_project_is_the_second_registered_gives_its_tasks_to_that_project(
        lib, two_projects):
    """Through the real route: the library ``library`` has a name of its
    own, so both registered projects are connected to it."""
    import_folder(lib, {'README.md': b'# Strategy\n'})
    session = manager()
    body = {'id': str(uuid.uuid4()), 'projects': [SECOND_PROJECT, PROJECT], 'title': TITLE,
            'folder': 'library/strategy/billing', 'brief': 'Customers pay by card.\n'}
    response = session.post('/api/prd-requests', data=json.dumps(body), content_type='application/json',
                            headers={'X-CSRFToken': csrf(session)})
    assert response.status_code == 201, response.content
    task_id = response.json()['draftingTask']
    step = WorkItem.objects.get(pk=body['id'])
    task = WorkItem.objects.get(pk=task_id)
    assert (step.project, task.project) == (SECOND_PROJECT, SECOND_PROJECT)
    assert f'\nProjects: {SECOND_PROJECT}, {PROJECT}\n' in task.description
    move(task_id, 'in-progress', 'done')
    (review,) = reviews(task_id)
    assert review.project == SECOND_PROJECT


# ------------------------------------------------------------ REQ-05: read

def test_req05_a_review_task_carries_its_drafting_task_last_comment_documents_and_may_act(lib, pm_agents):
    ada = person(REQUESTER)
    _, task_id, review_id, artifact = draft('done')

    response = read_item(ada, review_id)

    assert response.status_code == 200, response.content
    assert response.json()['prdReview'] == {
        'draftingTask': {'id': task_id, 'name': 'Draft Major-version PRD: Billing', 'status': 'done'},
        'lastComment': None,
        'documents': [{'id': str(artifact.id), 'title': 'billing.md', 'path': DRAFT_PATH, 'status': 'Draft'}],
        'mayAct': True,
        'reshape': None,
    }


def test_req05_any_other_item_and_the_drafting_task_itself_carry_null(lib, pm_agents):
    ada = person(REQUESTER)
    step_id, task_id, _, _ = draft('done')
    for item_id in (new_item(), task_id, step_id):
        assert read_item(ada, item_id).json()['prdReview'] is None


def test_req05_a_reviews_link_to_a_deleted_drafting_task_is_no_review_task(lib, pm_agents):
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('done')
    WorkItem.objects.filter(id=task_id).update(deleted_at=timezone.now())
    assert read_item(ada, review_id).json()['prdReview'] is None


def test_req05_a_custom_status_is_given_as_its_baseline(lib, pm_agents):
    ada = person(REQUESTER)
    project_config.declare_custom_status(PROJECT, 'waiting-on-ada', 'needs-clarification')
    _, task_id, review_id, _ = draft('waiting-on-ada')
    assert status_of(task_id) == 'waiting-on-ada'
    assert read_item(ada, review_id).json()['prdReview']['draftingTask']['status'] == 'needs-clarification'


def test_req05_a_question_posted_after_the_review_task_shows_on_the_next_read(lib, pm_agents):
    """The gateway changes the status first and comments second."""
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('needs-clarification', document=False)
    assert read_item(ada, review_id).json()['prdReview']['lastComment'] is None
    store.append_comment(task_id, DRAFTING, 'An earlier note.')
    store.append_comment(task_id, DRAFTING, 'Which currency?')

    body = read_item(ada, review_id).json()['prdReview']

    assert (body['lastComment']['author'], body['lastComment']['body']) == (DRAFTING, 'Which currency?')
    assert body['lastComment']['createdAt']
    assert body['documents'] == []


@pytest.mark.parametrize('case', ['another reader', 'closed review', 'running draft'])
def test_req05_may_act_only_for_the_assignee_of_an_open_review_of_a_stopped_draft(lib, pm_agents, case):
    ada = person(REQUESTER)
    reader = person('bob') if case == 'another reader' else ada
    _, task_id, review_id, _ = draft('done')
    if case == 'closed review':
        move(review_id, 'done')
    if case == 'running draft':
        move(task_id, 'in-progress')
    assert read_item(reader, review_id).json()['prdReview']['mayAct'] is False


# ---------------------------------------------------- REQ-06: the writes

@pytest.mark.parametrize('stop', STOPS)
def test_req06_finish_closes_the_review_task_and_changes_neither_the_draft_nor_its_document(lib, pm_agents, stop):
    ada = person(REQUESTER)
    _, task_id, review_id, artifact = draft(stop)
    comments = WorkItemComment.objects.count()

    response = post_review(ada, review_id, FINISH)

    assert response.status_code == 200, response.content
    body = response.json()
    assert (body['id'], body['status'], body['prdReview']['mayAct']) == (review_id, 'done', False)
    assert status_of(review_id) == 'done' and status_of(task_id) == stop
    assert WorkItemComment.objects.count() == comments
    stored = Artifact.objects.get(id=artifact.id)
    assert (stored.status, stored.path, stored.updated_at) == (artifact.status, artifact.path, artifact.updated_at)
    assert WorkItemHistory.objects.filter(work_item_id=review_id, new_value='done').get().actor == REQUESTER


def test_req06_finish_on_a_finished_draft_then_closes_the_step_item(lib, pm_agents):
    ada = person(REQUESTER)
    step_id, _, review_id, _ = draft('done')
    assert status_of(step_id) != 'done'
    assert post_review(ada, review_id, FINISH).status_code == 200
    assert status_of(step_id) == 'done'


def test_req06_send_back_leaves_one_comment_a_ready_draft_and_a_closed_review(lib, pm_agents):
    ada = person(REQUESTER)
    step_id, task_id, review_id, artifact = draft('done')
    before = WorkItemComment.objects.filter(work_item_id=task_id).count()

    response = post_review(ada, review_id, SEND_BACK)

    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'done'
    assert (status_of(task_id), status_of(review_id)) == ('ready', 'done')
    comments = list(WorkItemComment.objects.filter(work_item_id=task_id).order_by('created_at', 'id'))
    assert len(comments) == before + 1
    assert comments[-1].author == REQUESTER
    assert comments[-1].body == (f'Sent back by {REQUESTER}.\n{DRAFT_PATH} ({artifact.id})\n'
                                 'Cover refunds too.\n  Keep the rest. ')
    assert WorkItemHistory.objects.filter(work_item_id=task_id, new_value='ready').order_by('occurred_at')\
        .last().actor == REQUESTER
    assert not WorkItemHistory.objects.filter(work_item_id=step_id, field='status', new_value='done').exists(), \
        'the step item never closes in between'
    status_events = OutboxEvent.objects.filter(event_type='work_item.status_changed').order_by('created_at')
    moved = [(event.payload['id'], event.payload['status'], event.payload['origin']) for event in status_events
             if event.payload['id'] in (task_id, review_id)]
    assert moved[-2:] == [(task_id, 'ready', write_gate.Origins.ADMIN_UI),
                          (review_id, 'done', write_gate.Origins.ADMIN_UI)], 'the draft reopens first'


def test_req06_after_a_send_back_the_next_completion_creates_one_new_review_task(lib, pm_agents):
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('done')
    assert post_review(ada, review_id, SEND_BACK).status_code == 200

    move(task_id, 'in-progress', 'done')

    first, second = reviews(task_id)
    assert (str(first.id), first.status, second.status) == (review_id, 'done', 'ready')


def test_req06_send_back_after_an_agents_question_without_a_document(lib, pm_agents):
    ada = person(REQUESTER)
    step_id, task_id, review_id, _ = draft('needs-clarification', document=False)
    store.append_comment(task_id, DRAFTING, 'Which currency?')

    response = post_review(ada, review_id, {'action': 'send-back', 'text': 'Euros.'})

    assert response.status_code == 200, response.content
    assert (status_of(task_id), status_of(review_id)) == ('ready', 'done')
    last = WorkItemComment.objects.filter(work_item_id=task_id).order_by('created_at', 'id').last()
    assert last.body == f'Sent back by {REQUESTER}.\nEuros.'
    assert not WorkItemHistory.objects.filter(work_item_id=step_id, field='status', new_value='done').exists()


def test_req06_the_comment_lists_each_document_by_its_path_and_id():
    documents = [{'id': 'a', 'path': 'x/one.md'}, {'id': 'b', 'path': 'x/two.md'}]
    assert send_back_comment('ada', documents, 'Text') == 'Sent back by ada.\nx/one.md (a)\nx/two.md (b)\nText'


# --------------------------------------------- REQ-06: the table's refusals

@pytest.mark.parametrize('body', [
    '', '[]', 'not json', {}, {'action': 'accept'}, {'action': 1}, {'action': 'finish', 'text': 'x'},
    {'action': 'send-back'}, {'action': 'send-back', 'text': '  \n'}, {'action': 'send-back', 'text': 3},
    {'action': 'send-back', 'text': 'a\u0000b'}, {'action': 'send-back', 'text': 'x', 'extra': 1},
])
def test_req06_a_malformed_body_is_400(lib, pm_agents, body):
    ada = person(REQUESTER)
    _, _, review_id, _ = draft('done')
    before = snapshot()
    refused(post_review(ada, review_id, body), before, 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('case', ['missing', 'malformed id', 'not a review task', 'deleted review task',
                                  'deleted drafting task'])
def test_req06_an_item_that_is_no_review_task_is_404(lib, pm_agents, case):
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('done')
    target = {'missing': str(uuid.uuid4()), 'malformed id': 'not-an-id',
              'not a review task': new_item(assigneeUser=REQUESTER)}.get(case, review_id)
    if case == 'deleted review task':
        WorkItem.objects.filter(id=review_id).update(deleted_at=timezone.now())
    if case == 'deleted drafting task':
        WorkItem.objects.filter(id=task_id).update(deleted_at=timezone.now())
    before = snapshot()
    refused(post_review(ada, target, FINISH), before, 404, 'NOT_A_REVIEW_TASK')


def test_req06_without_a_session_the_answer_is_401_naming_the_login(lib, pm_agents):
    person(REQUESTER)
    _, _, review_id, _ = draft('done')
    before = snapshot()
    response = Client().post(f'/api/work-items/{review_id}/review', data=json.dumps(FINISH),
                             content_type='application/json')
    assert refused(response, before, 401)['login'] == '/accounts/login/'


def test_req06_an_agent_token_is_refused_403(lib, pm_agents):
    person(REQUESTER)
    _, _, review_id, _ = draft('done')
    before = snapshot()
    response = Client().post(f'/api/work-items/{review_id}/review', data=json.dumps(FINISH),
                             content_type='application/json', headers=bearer(issue(AGENT).token))
    refused(response, before, 403)


@pytest.mark.parametrize('action', [FINISH, SEND_BACK])
def test_req06_a_person_who_is_not_the_assignee_is_refused_403(lib, pm_agents, action):
    person(REQUESTER)
    bob = person('bob')
    _, _, review_id, _ = draft('done')
    before = snapshot()
    refused(post_review(bob, review_id, action), before, 403, 'NOT_THE_ASSIGNEE')


def test_req06_finish_on_a_closed_review_task_is_200_and_writes_nothing(lib, pm_agents):
    ada = person(REQUESTER)
    _, _, review_id, _ = draft('done')
    move(review_id, 'done')
    before = snapshot()
    response = post_review(ada, review_id, FINISH)
    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'done'
    assert snapshot() == before


def test_req06_send_back_on_a_closed_review_task_is_409_review_closed(lib, pm_agents):
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('done')
    move(review_id, 'cancelled')
    before = snapshot()
    refused(post_review(ada, review_id, SEND_BACK), before, 409, 'REVIEW_CLOSED')
    assert status_of(task_id) == 'done'


@pytest.mark.parametrize('action', [FINISH, SEND_BACK])
@pytest.mark.parametrize('running', ['in-progress', 'ready', 'proposed'])
def test_req06_a_draft_that_is_running_again_is_409_draft_running(lib, pm_agents, action, running):
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('needs-clarification')
    # A person moves it: Vertair itself moves no draft back to `proposed`.
    store.transition_status(task_id, running, actor=REQUESTER, origin=write_gate.Origins.ADMIN_UI)
    before = snapshot()
    refused(post_review(ada, review_id, action), before, 409, 'DRAFT_RUNNING')
    assert status_of(review_id) == 'ready'


@pytest.mark.parametrize('action', [FINISH, SEND_BACK])
def test_req06_the_write_gate_refuses_in_jira_mode_with_409(lib, pm_agents, permissive_jira, action):
    ada = person(REQUESTER)
    _, _, review_id, _ = draft('done')
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot()
    body = refused(post_review(ada, review_id, action), before, 409)
    assert body['message']
    assert permissive_jira.received == []
    assert status_of(review_id) == 'ready'


def test_req06_a_rule_of_the_status_change_refuses_with_409_and_nothing_is_written(lib, pm_agents):
    """The dependency gate keeps the drafting task from ``ready`` while a
    blocker is not done. The comment written before it is rolled back."""
    ada = person(REQUESTER)
    _, task_id, review_id, _ = draft('failed')
    store.create_link(new_item(), task_id, 'blocks', actor='tester')
    before = snapshot()
    refused(post_review(ada, review_id, SEND_BACK), before, 409, store.DependencyGateError.code)
    assert (status_of(task_id), status_of(review_id)) == ('failed', 'ready')


# ------------------------------------------------------ two requests at once

@pytest.mark.parametrize('second', [SEND_BACK, FINISH])
def test_req06_two_requests_at_once_give_one_result(committed_lib, pm_agents, second):
    """Two real connections, released together by a barrier. The one that
    waits finds the review task closed and answers as the table says."""
    ada = person(REQUESTER)
    token = csrf(ada)
    _, task_id, review_id, _ = draft('done')
    comments = WorkItemComment.objects.filter(work_item_id=task_id).count()
    barrier = threading.Barrier(2)

    def send(body):
        barrier.wait(WAIT_S)
        response = post_review(ada, review_id, body, token=token)
        return response.status_code, response.json().get('error')

    running = [in_thread(lambda: send(SEND_BACK)), in_thread(lambda: send(second))]
    results = sorted(finish(*one) for one in running)

    if second is SEND_BACK:
        assert results == [(200, None), (409, 'REVIEW_CLOSED')]
    else:
        assert results[0] == (200, None)
        assert results[1] in ((200, None), (409, 'REVIEW_CLOSED'))
    assert WorkItemHistory.objects.filter(work_item_id=review_id, field='status', new_value='done').count() == 1
    sent_back = WorkItemComment.objects.filter(work_item_id=task_id).count() - comments
    assert (sent_back, status_of(task_id)) in ((1, 'ready'), (0, 'done'))

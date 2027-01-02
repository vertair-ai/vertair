"""
Write a Story REQ-01, REQ-02, REQ-03 and Core's test of REQ-06, and the
Core half of Complete and File a Work Item REQ-08 (a bug):
``GET`` and ``POST /api/work-items/new`` through Core's real HTTP routes,
session middleware and CSRF check, against the real store, assignment check
and write gate, and, for the request that arrives twice at once, two real
database connections.

Every refusal is checked to leave no row in any table that the create
writes: the item, its story detail, its history and its events.

Features View REQ-03, Core's part: a story created with a ``feature`` has the
link, through ``store.set_story_feature``, and a refused feature leaves no
story.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.test import Client
from django.utils import timezone

from artifacts.models import PRD_TYPE, Artifact
from library.new_work_item import CREATE_PERMISSION, TYPES
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_app_support import person as unassignable_person
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT, person, read_item
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_story_feature import document, feature_rows, linked, recorded_events, replaced
from workitems import audit_story, project_config, registry, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemSpecificationLink, WorkItemStoryDetail

__all__ = ['lib', 'committed_lib', 'permissive_jira']

URL = '/api/work-items/new'
SECOND_PROJECT = 'second-project'
AGENT_ID = 'backend-agent'
CREATED = 'work_item.created'
STORY = {
    'behavior': 'It does one thing.',
    'acceptanceCriteria': 'The thing is done.',
    'constraints': 'No new table.',
    'edgeCases': 'An empty list.',
    'outOfScope': 'Everything else.',
}


# ------------------------------------------------------------------ helpers

@pytest.fixture
def projects(settings, tmp_path):
    """Two projects with their own agents."""
    path = tmp_path / 'projects-new-work-item.json'
    path.write_text(json.dumps({'projects': [
        {'name': PROJECT, 'jiraProjectKey': 'TP', 'agents': ['refinement-agent', AGENT_ID]},
        {'name': SECOND_PROJECT, 'jiraProjectKey': 'SP', 'agents': [AGENT_ID]},
    ]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


@pytest.fixture
def libraries(lib, projects):
    """The two projects and the one library of the install, which has the
    name of the first, so that a document of ``document()`` belongs to that
    project by its answer (Shared Library REQ-02) and a story of the project
    may take it (REQ-11)."""
    import_into(lib, PROJECT, {'README.md': b'# Library\n'})
    return lib


def creator(username: str = 'alice', **options) -> Client:
    """A person who may create a work item and be its User Assignee."""
    client = person(username, **options)
    app_label, codename = CREATE_PERMISSION.split('.')
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename=codename, content_type__app_label=app_label))
    return client


def story_body(**changes) -> dict:
    """A ready story with its five fields; a key given ``...`` is left out."""
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'story', 'status': 'ready',
            'name': 'Export a report', 'description': 'The export.', 'story': dict(STORY), **changes}
    return {key: value for key, value in body.items() if value is not ...}


def task_body(**changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'task', 'status': 'proposed',
            'name': 'Tidy the logs', **changes}
    return {key: value for key, value in body.items() if value is not ...}


def create(client: Client, body, *, token: str | None = None):
    data = body if isinstance(body, (str, bytes)) else json.dumps(body)
    return client.post(URL, data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def counts() -> tuple:
    """What a create can write."""
    return (WorkItem.all_objects.count(), WorkItemStoryDetail.objects.count(), WorkItemHistory.objects.count(),
            OutboxEvent.objects.count())


def refused(response, before: tuple, status: int, error: str | None = None) -> dict:
    """The refusal's body, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert counts() == before
    body = response.json() if response['Content-Type'].startswith('application/json') else {}
    if error is not None:
        assert body['error'] == error
        assert body['message']
    return body


def offer(client: Client) -> dict:
    response = client.get(URL)
    assert response.status_code == 200, response.content
    return response.json()


def entry(answer: dict, project: str) -> dict:
    [found] = [row for row in answer['projects'] if row['project'] == project]
    return found


def events(item_id: str) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(work_item_id=item_id, event_type=CREATED))


# ---------------------------------------------------------------- REQ-01

def test_req01_the_read_lists_the_three_types_and_each_project_with_its_own_lists(lib, projects):
    alice = creator()
    person('bob')
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'being-tried', 'in-progress')
    project_config.declare_custom_status(SECOND_PROJECT, 'in-qa', 'in-review')

    answer = offer(alice)

    assert answer['types'] == ['story', 'task', 'bug', 'improvement'] == list(TYPES)
    assert [row['project'] for row in answer['projects']] == sorted([PROJECT, SECOND_PROJECT])
    for row in answer['projects']:
        assert set(row) == {'project', 'statuses', 'agents', 'people', 'reason'}
        assert 'done' not in row['statuses']
        assert 'shipped' not in row['statuses']
        assert row['reason'] is None
        assert {'alice', 'bob'} <= set(row['people'])
        assert row['people'] == sorted(row['people'])
    first, second = entry(answer, PROJECT), entry(answer, SECOND_PROJECT)
    assert first['agents'] == ['refinement-agent', AGENT_ID]
    assert second['agents'] == [AGENT_ID]
    assert 'being-tried' in first['statuses'] and 'being-tried' not in second['statuses']
    assert 'in-qa' in second['statuses'] and 'in-qa' not in first['statuses']
    assert first['statuses'][:2] == ['proposed', 'ready']


def test_req01_a_project_whose_status_core_does_not_record_has_a_reason(lib, projects, permissive_jira):
    alice = creator()
    project_config.set_mode(PROJECT, 'jira')

    answer = offer(alice)

    reason = entry(answer, PROJECT)['reason']
    assert reason['error'] == write_gate.WriteGateRejectedError.code
    assert 'Jira mode' in reason['message']
    assert entry(answer, SECOND_PROJECT)['reason'] is None
    assert permissive_jira.received == []


def test_req01_a_person_without_the_permission_gets_403_may_not_create(lib, projects):
    response = person('bob').get(URL)
    assert response.status_code == 403, response.content
    assert response.json()['error'] == 'MAY_NOT_CREATE'


def test_req01_no_session_gets_401_and_an_agent_token_403(lib, projects):
    response = Client().get(URL)
    assert response.status_code == 401, response.content
    assert Client().get(URL, headers=bearer(issue(AGENT).token)).status_code == 403


# ---------------------------------------------------------------- REQ-02

def test_req02_one_request_creates_a_ready_story_with_everything_it_names(lib, projects):
    alice = creator()
    person('bob')
    body = story_body(assigneeAgentId=AGENT_ID, assigneeUser='bob', priority=2,
                      writesFiles=['services/core/library/'], writesServices=['core'])
    before = counts()

    response = create(alice, body)

    assert response.status_code == 201, response.content
    answer = response.json()
    assert answer == read_item(alice, body['id']).json()
    assert (answer['id'], answer['status'], answer['assignee_agent_id'], answer['assignee_user']) == (
        body['id'], 'ready', AGENT_ID, 'bob')
    stored = WorkItem.objects.get(id=body['id'])
    assert (stored.project, stored.type, stored.display_name, stored.description, stored.priority) == (
        PROJECT, 'story', 'Export a report', 'The export.', 2)
    assert (stored.writes_files, stored.writes_services) == (['services/core/library/'], ['core'])
    detail = WorkItemStoryDetail.objects.get(work_item_id=body['id'])
    assert (detail.behavior, detail.acceptance_criteria, detail.constraints, detail.edge_cases,
            detail.out_of_scope) == tuple(STORY.values())
    rows = WorkItemHistory.objects.filter(work_item_id=body['id']).order_by('occurred_at', 'id')
    assert [(r.field, r.new_value, r.actor) for r in rows] == [
        ('status', 'ready', 'alice'), ('assignee_agent_id', AGENT_ID, 'alice'), ('assignee_user', 'bob', 'alice')]
    # The creation event names the item and its status, and no person
    # (point 10): ScrumMaster starts work on these values and the stored agent.
    [event] = events(body['id'])
    assert (event.payload['id'], event.payload['status'], event.payload['project']) == (body['id'], 'ready', PROJECT)
    assert 'alice' not in json.dumps(event.payload)
    assert counts()[0] == before[0] + 1


def test_req02_a_task_without_a_story_is_created_with_the_defaults(lib, projects):
    alice = creator()
    body = task_body()

    response = create(alice, body)

    assert response.status_code == 201, response.content
    stored = WorkItem.objects.get(id=body['id'])
    assert (stored.type, stored.status, stored.priority, stored.description) == ('task', 'proposed', 0, None)
    assert (stored.assignee_agent_id, stored.assignee_user_id, stored.writes_files) == (None, None, None)
    assert not WorkItemStoryDetail.objects.filter(work_item_id=body['id']).exists()
    assert response.json()['storyDetail'] is None


def test_req02_null_assignees_mean_nobody(lib, projects):
    alice = creator()
    body = task_body(assigneeAgentId=None, assigneeUser=None)
    assert create(alice, body).status_code == 201
    stored = WorkItem.objects.get(id=body['id'])
    assert (stored.assignee_agent_id, stored.assignee_user_id) == (None, None)


def test_req02_a_proposed_story_with_an_empty_field_is_accepted_as_the_store_accepts_it(lib, projects):
    alice = creator()
    body = story_body(status='proposed', story={**STORY, 'edgeCases': ''})
    assert create(alice, body).status_code == 201
    assert WorkItemStoryDetail.objects.get(work_item_id=body['id']).edge_cases == ''


@pytest.mark.parametrize('blank', ['', ' \n '])
def test_req02_a_ready_story_with_a_blank_field_is_refused_with_the_stores_text(lib, projects, blank):
    alice = creator()
    body = story_body(assigneeAgentId=AGENT_ID, story={**STORY, 'constraints': blank})
    before = counts()

    answer = refused(create(alice, body), before, 409, store.ValidationError.code)

    assert 'constraints' in answer['message']
    assert not WorkItem.all_objects.filter(id=body['id']).exists()


@pytest.mark.parametrize('changes, error', [
    ({'status': 'no-such-status'}, store.ValidationError.code),
    ({'assigneeAgentId': 'no-such-agent'}, store.AssignmentRejectedError.code),
    ({'assigneeUser': 'nobody'}, store.AssignmentRejectedError.code),
])
def test_req02_an_unknown_status_agent_or_person_is_refused_by_the_store(lib, projects, changes, error):
    alice = creator()
    before = counts()
    refused(create(alice, story_body(**changes)), before, 409, error)


def test_req02_a_person_outside_the_assignable_group_is_refused_by_the_store(lib, projects):
    alice = creator()
    unassignable_person('carol')
    before = counts()
    refused(create(alice, task_body(assigneeUser='carol')), before, 409, store.AssignmentRejectedError.code)


def test_req02_an_agent_of_another_project_is_refused_by_the_store(lib, projects):
    alice = creator()
    before = counts()
    refused(create(alice, story_body(project=SECOND_PROJECT, assigneeAgentId='refinement-agent')), before, 409,
            store.AssignmentRejectedError.code)


def test_req02_an_unknown_project_answers_400_unknown_project(lib, projects):
    alice = creator()
    before = counts()
    refused(create(alice, story_body(project='no-such-project')), before, 400, 'UNKNOWN_PROJECT')


@pytest.mark.parametrize('item_type', ['release', 'Story'])
def test_req02_a_type_outside_types_answers_400_unknown_type(lib, projects, item_type):
    alice = creator()
    before = counts()
    refused(create(alice, task_body(type=item_type)), before, 400, 'UNKNOWN_TYPE')


@pytest.mark.parametrize('status', ['done', 'shipped'])
@pytest.mark.parametrize('body', [story_body, task_body])
def test_req02_a_status_that_stands_for_done_answers_409_status_not_offered(lib, projects, status, body):
    alice = creator()
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    before = counts()
    refused(create(alice, body(status=status)), before, 409, 'STATUS_NOT_OFFERED')


def test_req02_where_core_does_not_record_the_status_the_write_gate_refuses(lib, projects, permissive_jira):
    alice = creator()
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    answer = refused(create(alice, story_body()), before, 409, write_gate.WriteGateRejectedError.code)
    assert 'Jira mode' in answer['message']
    assert permissive_jira.received == []


def test_req02_no_session_answers_401(lib, projects):
    before = counts()
    assert refused(create(Client(), story_body(), token=''), before, 401)['login'] == '/accounts/login/'


def test_req02_an_agent_token_no_library_permission_and_no_csrf_token_are_refused_403(lib, projects):
    before = counts()
    refused(Client().post(URL, data=json.dumps(story_body()), content_type='application/json',
                          headers=bearer(issue(AGENT).token)), before, 403)
    # The library permission is checked before the CSRF token, so any token serves.
    body = refused(create(creator('bob', permitted=False), story_body(), token='any'), before, 403)
    assert 'artifacts.change_artifact' in body['error']
    refused(creator().post(URL, data=json.dumps(story_body()), content_type='application/json'), before, 403)


def test_req02_a_person_without_the_permission_answers_403_may_not_create(lib, projects):
    before = counts()
    refused(create(person('bob'), story_body()), before, 403, 'MAY_NOT_CREATE')


def test_req02_the_permission_is_checked_before_the_body(lib, projects):
    before = counts()
    refused(create(person('bob'), '[]'), before, 403, 'MAY_NOT_CREATE')


@pytest.mark.parametrize('data', [
    b'', b'not json', b'[]', b'null', b'"a text"', b'\xff',
    story_body(actor='alice'), story_body(parentId=str(uuid.uuid4())), story_body(externalKey='TP-1'),
    story_body(id=...), story_body(id='malformed'), story_body(id=7), story_body(id=uuid.uuid4().hex),
    *(story_body(**{key: value}) for key in ('project', 'type', 'status', 'name')
      for value in (..., None, '', ' \n', 7, 'a\0b', '\ud800')),
    story_body(name='Export\nand more'), story_body(name='Export\r'), story_body(name='Export\u2028x'),
    story_body(description=None), story_body(description=7), story_body(description='a\0b'),
    story_body(story=...), story_body(story=None), story_body(story='text'), story_body(story=[]),
    story_body(story={key: value for key, value in STORY.items() if key != 'outOfScope'}),
    story_body(story={**STORY, 'valueHypothesis': 'More.'}),
    story_body(story={**STORY, 'behavior': None}), story_body(story={**STORY, 'behavior': 3}),
    story_body(story={**STORY, 'behavior': 'a\0b'}),
    task_body(story=dict(STORY)), task_body(story=None),
    story_body(assigneeAgentId=''), story_body(assigneeAgentId=True), story_body(assigneeAgentId='a\0b'),
    story_body(assigneeUser=''), story_body(assigneeUser=['bob']),
    story_body(priority=-1), story_body(priority=5), story_body(priority=1.0), story_body(priority='1'),
    story_body(priority=True), story_body(priority=None),
    story_body(writesFiles='a/b'), story_body(writesFiles=[3]), story_body(writesFiles=['']),
    story_body(writesFiles=['a\0b']), story_body(writesFiles=None), story_body(writesServices={'core': 1}),
    story_body(writesServices=[' ']),
])
def test_req02_a_body_of_the_wrong_form_answers_400_invalid_request(lib, projects, data):
    alice = creator()
    before = counts()
    refused(create(alice, data), before, 400, 'INVALID_REQUEST')


def test_req02_the_body_is_checked_before_the_project_and_the_type(lib, projects):
    alice = creator()
    before = counts()
    refused(create(alice, task_body(project='no-such-project', type='release', priority=9)), before, 400,
            'INVALID_REQUEST')


def test_req02_a_failure_in_the_store_leaves_nothing(lib, projects, monkeypatch):
    alice = creator()
    before = counts()

    def fail(item):
        assert WorkItem.objects.count() == before[0] + 1
        raise RuntimeError('injected')

    monkeypatch.setattr(audit_story, 'create_scope_task', fail)
    alice.raise_request_exception = False
    assert create(alice, story_body()).status_code == 500
    assert counts() == before


# ---------------------------------------------------------------- REQ-03

def test_req03_the_same_request_twice_gives_201_then_200_with_one_item(lib, projects):
    alice = creator()
    body = story_body(assigneeAgentId=AGENT_ID)

    first = create(alice, body)
    after_first = counts()
    second = create(alice, body)

    assert (first.status_code, second.status_code) == (201, 200)
    assert first.json() == second.json()
    assert counts() == after_first


def test_req03_a_repeat_after_the_item_moved_and_was_reassigned_still_answers_200(lib, projects):
    alice = creator()
    person('bob')
    body = story_body(assigneeAgentId=AGENT_ID, priority=1, writesFiles=['a/'])
    assert create(alice, body).status_code == 201
    store.transition_status(body['id'], 'in-progress', actor='tester')
    store.assign_work_item(body['id'], user='bob', actor='tester')
    before = counts()

    response = create(alice, body)

    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'in-progress'
    assert counts() == before


def test_req03_the_status_assignees_priority_and_lists_are_not_compared(lib, projects):
    alice = creator()
    person('bob')
    body = story_body(assigneeAgentId=AGENT_ID)
    assert create(alice, body).status_code == 201
    before = counts()

    response = create(alice, {**body, 'status': 'proposed', 'assigneeAgentId': None, 'assigneeUser': 'bob',
                              'priority': 4, 'writesFiles': ['x/'], 'writesServices': ['core']})

    assert response.status_code == 200, response.content
    assert counts() == before


def test_req03_a_repeat_answers_200_when_its_status_is_no_longer_offered(lib, projects):
    alice = creator()
    project_config.declare_custom_status(PROJECT, 'being-tried', 'in-progress')
    body = story_body(status='being-tried')
    assert create(alice, body).status_code == 201
    project_config.declare_custom_status(PROJECT, 'being-tried', 'done')
    before = counts()
    assert create(alice, body).status_code == 200
    assert counts() == before


def test_req03_a_repeat_answers_200_when_its_project_is_no_longer_configured(lib, projects, settings, tmp_path):
    alice = creator()
    body = story_body(project=SECOND_PROJECT)
    assert create(alice, body).status_code == 201
    path = tmp_path / 'projects-one.json'
    path.write_text(json.dumps({'projects': [{'name': PROJECT, 'jiraProjectKey': 'TP', 'agents': [AGENT_ID]}]}))
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    before = counts()
    assert create(alice, body).status_code == 200
    assert counts() == before


@pytest.mark.parametrize('changes', [
    {'name': 'Another name'}, {'description': 'Another description.'}, {'description': ...},
    {'project': SECOND_PROJECT}, {'story': {**STORY, 'outOfScope': 'Less.'}},
])
def test_req03_the_same_id_with_other_values_answers_409_id_in_use(lib, projects, changes):
    alice = creator()
    body = story_body()
    assert create(alice, body).status_code == 201
    before = counts()
    changed = {key: value for key, value in {**body, **changes}.items() if value is not ...}
    refused(create(alice, changed), before, 409, 'ID_IN_USE')


def test_req03_the_same_id_as_another_type_answers_409_id_in_use(lib, projects):
    alice = creator()
    body = task_body()
    assert create(alice, body).status_code == 201
    before = counts()
    refused(create(alice, story_body(id=body['id'], name=body['name'], description=..., status='proposed')),
            before, 409, 'ID_IN_USE')


def test_req03_the_same_request_from_another_person_answers_409_id_in_use(lib, projects):
    body = story_body()
    assert create(creator(), body).status_code == 201
    before = counts()
    refused(create(creator('bob'), body), before, 409, 'ID_IN_USE')


def test_req03_the_id_of_a_deleted_item_answers_409_id_in_use(lib, projects):
    alice = creator()
    body = story_body()
    assert create(alice, body).status_code == 201
    WorkItem.objects.filter(id=body['id']).update(deleted_at=timezone.now())
    before = counts()
    assert 'deleted' in refused(create(alice, body), before, 409, 'ID_IN_USE')['message']


def test_req03_the_id_of_an_item_created_elsewhere_answers_409_id_in_use(lib, projects):
    alice = creator()
    body = task_body()
    store.create_work_item({'id': body['id'], 'project': PROJECT, 'type': 'task', 'status': 'proposed',
                            'displayName': body['name']}, actor='tester')
    before = counts()
    refused(create(alice, body), before, 409, 'ID_IN_USE')


def test_req03_the_id_is_compared_in_any_letter_case(lib, projects):
    alice = creator()
    body = story_body()
    assert create(alice, body).status_code == 201
    before = counts()
    assert create(alice, {**body, 'id': body['id'].upper()}).status_code == 200
    assert counts() == before


def test_req03_two_equal_requests_at_once_create_one_item(committed_lib, projects, monkeypatch):
    """Two real connections. The first request holds its uncommitted item at
    the end of the store's create until PostgreSQL reports the second one
    waiting on the item's primary key, so both have found the id free."""
    session = creator()
    token = csrf(session)
    body = story_body(assigneeAgentId=AGENT_ID)
    created, commit = threading.Event(), threading.Event()
    real = audit_story.create_scope_task

    def held(item):
        if not created.is_set():
            created.set()
            assert commit.wait(15)
        return real(item)

    monkeypatch.setattr(audit_story, 'create_scope_task', held)
    first = in_thread(lambda: create(session, body, token=token))
    assert created.wait(15)
    second = in_thread(lambda: create(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert WorkItem.all_objects.filter(id=body['id']).count() == 1
    assert len(events(body['id'])) == 1


# ---------------------------------------------------------------- REQ-06

def test_req06_a_proposed_story_with_five_fields_moves_to_ready_without_a_further_edit(lib, projects):
    alice = creator()
    body = story_body(status='proposed', assigneeAgentId=AGENT_ID)
    assert create(alice, body).status_code == 201

    store.transition_status(body['id'], 'ready', actor='alice')

    assert WorkItem.objects.get(id=body['id']).status == 'ready'


# ------------------------------------------------- Complete and File REQ-08

def bug_body(**changes) -> dict:
    return task_body(**{
        'type': 'bug', 'name': 'The export drops a row', 'description': 'Steps: export twice.', **changes})


@pytest.mark.parametrize('item_type', ['bug', 'improvement'])
def test_cfw_req08_a_person_files_a_bug_or_an_improvement_and_nothing_is_dispatched(lib, projects, item_type):
    """Each is created as a task is: at the status given, with nobody
    assigned, so no agent is offered it. Its one event is the creation."""
    alice = creator()
    body = bug_body(type=item_type, writesFiles=['services/core/'])

    response = create(alice, body)

    assert response.status_code == 201, response.content
    stored = WorkItem.objects.get(id=body['id'])
    assert (stored.type, stored.status, stored.display_name, stored.description) == (
        item_type, 'proposed', 'The export drops a row', 'Steps: export twice.')
    assert (stored.assignee_agent_id, stored.assignee_user_id, stored.writes_files) == (
        None, None, ['services/core/'])
    assert not WorkItemStoryDetail.objects.filter(work_item_id=body['id']).exists()
    assert [event.event_type for event in OutboxEvent.objects.filter(work_item_id=body['id'])] == [CREATED]
    assert response.json() == read_item(alice, body['id']).json()


def test_cfw_req08_the_same_bug_twice_gives_201_then_200_with_one_item(lib, projects):
    alice = creator()
    body = bug_body()

    first = create(alice, body)
    after_first = counts()
    second = create(alice, body)

    assert (first.status_code, second.status_code) == (201, 200)
    assert first.json() == second.json()
    assert counts() == after_first


def test_cfw_req08_story_fields_for_a_bug_are_refused_invalid_request(lib, projects):
    alice = creator()
    before = counts()
    body = refused(create(alice, bug_body(story=dict(STORY))), before, 400, 'INVALID_REQUEST')
    assert 'story' in body['message']


# ------------------------------------------------------ Features View REQ-03

def feature_counts() -> tuple:
    """What a create can write, and the feature links."""
    return counts(), WorkItemSpecificationLink.objects.count()


def feature_refused(response, before: tuple, status: int, error: str) -> dict:
    assert response.status_code == status, response.content
    assert feature_counts() == before
    body = response.json()
    assert body['error'] == error
    assert body['message']
    return body


def test_fv_req03_a_story_created_with_a_feature_has_the_link_and_the_list_names_it(libraries):
    alice = creator()
    spec = document()
    body = story_body(feature=str(spec.id).upper())

    response = create(alice, body)

    assert response.status_code == 201, response.content
    answer = response.json()
    assert linked(body['id']) == (str(spec.id), '')
    assert feature_rows(body['id']) == [(None, str(spec.id), 'alice')]
    assert recorded_events(body['id']) == []
    feature = {'id': str(spec.id), 'name': f'{PROJECT}/features/export.md'}
    assert answer['feature'] == feature
    # The answer is read after both writes, so its time is current.
    assert answer == read_item(alice, body['id']).json()
    listed = {item['id']: item for item in alice.get('/api/work-items', {'project': PROJECT}).json()}
    assert listed[body['id']]['feature'] == feature


def test_fv_req03_a_story_with_a_null_feature_or_without_the_key_has_no_link(lib, projects):
    alice = creator()
    for body in (story_body(feature=None), story_body()):
        response = create(alice, body)
        assert response.status_code == 201, response.content
        assert linked(body['id']) is None
        assert feature_rows(body['id']) == []
        assert response.json()['feature'] is None


@pytest.mark.parametrize('value', ['{id}', None])
@pytest.mark.parametrize('body', [
    task_body,
    lambda **changes: task_body(type='bug', **changes),
    lambda **changes: task_body(type='improvement', **changes),
])
def test_fv_req03_an_item_that_is_no_story_with_the_key_answers_400_invalid_request(lib, projects, value, body):
    alice = creator()
    value = str(document().id) if value == '{id}' else value
    before = feature_counts()
    feature_refused(create(alice, body(feature=value)), before, 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('value', ['', 'not-an-id', 3, True, ['a']])
def test_fv_req03_a_value_that_is_neither_null_nor_an_id_answers_400_invalid_request(lib, projects, value):
    alice = creator()
    before = feature_counts()
    feature_refused(create(alice, story_body(feature=value)), before, 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('reason', ['missing', 'prd', 'other project', 'replaced'])
def test_fv_req03_a_refused_feature_answers_409_feature_not_offered_and_leaves_no_story(libraries, reason):
    alice = creator()
    chosen = {
        'missing': lambda: str(uuid.uuid4()),
        'prd': lambda: str(document('PRD.md', PRD_TYPE).id),
        'other project': lambda: str(document(repository=SECOND_PROJECT).id),
        'replaced': lambda: str(replaced(document()).id),
    }[reason]()
    before = feature_counts()

    feature_refused(create(alice, story_body(feature=chosen)), before, 409, 'FEATURE_NOT_OFFERED')


def test_fv_req03_the_feature_is_checked_after_the_status_not_offered(lib, projects):
    alice = creator()
    before = feature_counts()
    feature_refused(create(alice, story_body(status='done', feature=str(uuid.uuid4()))), before, 409,
                    'STATUS_NOT_OFFERED')


def test_fv_req03_a_feature_of_the_other_project_is_offered_there(libraries):
    alice = creator()
    prd = document('other/PRD.md', PRD_TYPE)
    spec = document('other/features/one.md')
    Artifact.objects.filter(pk=prd.pk).update(projects=[SECOND_PROJECT])
    Artifact.objects.filter(pk=spec.pk).update(governing_prd=prd)
    body = story_body(project=SECOND_PROJECT, feature=str(spec.id))

    response = create(alice, body)

    assert response.status_code == 201, response.content
    assert linked(body['id']) == (str(spec.id), '')


def test_fv_req03_a_repeat_answers_with_the_existing_story_and_does_not_compare_the_feature(libraries):
    alice = creator()
    first, second = document('features/one.md'), document('features/two.md')
    body = story_body(feature=str(first.id))
    assert create(alice, body).status_code == 201
    after_first = feature_counts()

    for feature in (str(first.id), str(second.id), None, str(uuid.uuid4())):
        response = create(alice, {**body, 'feature': feature})
        assert response.status_code == 200, response.content

    assert feature_counts() == after_first
    assert linked(body['id']) == (str(first.id), '')


def test_fv_req03_a_refusal_of_the_feature_write_leaves_no_story_and_no_link(libraries, monkeypatch):
    alice = creator()
    spec = document()
    before = feature_counts()

    def fail(*args, **kwargs):
        raise store.ValidationError('injected')

    monkeypatch.setattr(store, 'set_story_feature', fail)
    feature_refused(create(alice, story_body(feature=str(spec.id))), before, 409, store.ValidationError.code)

"""
Decision Card REQ-09, Decision Affects REQ-01 and REQ-02, and the documents of
a decision in Documents by Status REQ-09:
``POST /api/decisions`` through Core's real HTTP routes,
session middleware and CSRF check, against the real assignment check and write
gate, and, for the put that arrives twice at once, two real database
connections.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.test import Client

from artifacts.models import SOURCE_GIT, Artifact
from library import gitrepo
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_approvals import SHELF, import_into, shelf_documents
from tests.test_library_decisions import listed, read_decision
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, status_of
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_v82_audit_story_support import ADJUDICATING, BARE_PROJECT, DRAFTING, configure_pm_agents
from workitems import project_config, registry, store, write_gate
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira']

BLOCK = '### Decision 1: Which store?\n\n| # | What happens |\n|---|---|\n| 1 | Keep it |\n'


@pytest.fixture
def pm_agents(settings, tmp_path):
    """A project that may assign the agent of a record task."""
    original = configure_pm_agents(settings, tmp_path)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


SECOND_PROJECT = 'second-project'


@pytest.fixture
def two_projects(settings, tmp_path):
    """Two projects that may each assign the agent of a record task."""
    path = tmp_path / 'projects-two.json'
    path.write_text(json.dumps({'projects': [
        {'name': name, 'jiraProjectKey': key, 'agents': ['refinement-agent', 'backend-agent', DRAFTING, ADJUDICATING]}
        for name, key in ((PROJECT, 'TP'), (SECOND_PROJECT, 'SP'))]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def manager(username: str = 'manager') -> Client:
    """The managing session's account: a person who may also add work items."""
    client = person(username)
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename='add_workitem', content_type__app_label='workitems'))
    return client


def put_body(**changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'assignee': 'alice', 'question': 'Which store?',
            'block': BLOCK, **changes}
    return {key: value for key, value in body.items() if value is not ...}


def put(client: Client, body, *, token: str | None = None):
    return client.post('/api/decisions', data=body if isinstance(body, bytes) else json.dumps(body),
                       content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def put_decision(client: Client, **changes) -> str:
    response = put(client, put_body(**changes))
    assert response.status_code == 201, response.content
    return response.json()['id']


def counts() -> tuple[int, int]:
    return WorkItem.objects.count(), WorkItemLink.objects.count()


def refused(response, status: int, error: str) -> str:
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    return response.json()['message']


# ----------------------------------------------------------------- created

def test_req09_a_put_creates_the_decision_its_record_task_and_one_link(lib, pm_agents):
    alice, session = person(), manager()
    body = put_body()

    response = put(session, body)

    assert response.status_code == 201, response.content
    assert counts() == (2, 1)
    decision = WorkItem.objects.get(pk=body['id'])
    assert (decision.type, decision.status, decision.display_name, decision.project, decision.parent_id,
            decision.assignee_agent_id, decision.assignee_user.username, decision.description) == (
        'decision', 'ready', 'Which store?', PROJECT, None, None, 'alice', f'Question key: {body["id"]}\n{BLOCK}')
    [link] = WorkItemLink.objects.all()
    task = link.from_work_item
    assert (link.link_type, link.to_work_item_id) == ('records', decision.id)
    assert (task.type, task.status, task.display_name, task.project, task.parent_id, task.assignee_agent_id,
            task.assignee_user_id, task.description) == (
        'task', 'proposed', 'Record the answer: Which store?', PROJECT, None, 'pm-adjudicating-agent', None,
        f'Question key: {body["id"]}\nPut by outside session: manager')
    assert set(WorkItemHistory.objects.values_list('actor', flat=True)) == {'manager'}

    assert response.json() == read_decision(alice, body['id'])
    [entry] = listed(alice, '?assignee=me')
    assert (entry['id'], entry['outcome']) == (body['id'], 'open')
    assert entry['recordTask']['id'] == str(task.id)


def test_req09_a_put_decision_and_an_agents_have_the_same_form(lib, pm_agents):
    alice = person()
    mine = read_decision(alice, put_decision(manager()))
    agents, _ = new_decision()
    other = read_decision(alice, agents)
    assert set(mine) == set(other)
    assert set(mine['recordTask']) == set(other['recordTask'])


def test_req09_a_put_with_re_presents_makes_the_earlier_decision_read_re_presented(lib, pm_agents):
    alice, session = person(), manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')

    later = put_decision(session, rePresents=earlier.upper())

    assert WorkItem.objects.get(pk=later).description == (
        f'Question key: {later}\nRe-presents: {earlier}\n{BLOCK}')
    body = read_decision(alice, earlier)
    assert (body['outcome'], body['rePresentedBy']) == ('re-presented', later)
    assert read_decision(alice, later)['outcome'] == 'open'


# ---------------------------------------------------------------- repeated

def test_req09_a_repeat_answers_200_with_the_same_decision_and_creates_nothing(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    body = put_body(rePresents=earlier)
    first = put(session, body)
    before = counts()

    again = put(session, body)

    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


def test_req09_a_repeat_after_the_answer_and_a_reassignment_is_still_a_repeat(lib, pm_agents):
    person(), person('bob')
    session = manager()
    body = put_body()
    put(session, body)
    store.append_comment(body['id'], 'alice', '1')
    store.assign_work_item(body['id'], user='bob', actor='admin')
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['outcome'] == 'answer-taken'


@pytest.mark.parametrize('change', [
    {'block': BLOCK + 'more'}, {'question': 'Which other store?'}, {'assignee': 'bob'}, {'project': BARE_PROJECT},
])
def test_req09_the_same_id_with_anything_different_answers_409(lib, pm_agents, change):
    person(), person('bob')
    session = manager()
    body = put_body()
    put(session, body)
    refused(put(session, {**body, **change}), 409, 'DECISION_EXISTS')
    assert counts() == (2, 1)
    assert WorkItem.objects.get(pk=body['id']).description.endswith(BLOCK)


def test_req09_the_same_id_with_another_earlier_decision_or_another_caller_answers_409(lib, pm_agents):
    person()
    session, second = manager(), manager('second')
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    body = put_body()
    put(session, body)
    refused(put(session, {**body, 'rePresents': earlier}), 409, 'DECISION_EXISTS')
    refused(put(second, body), 409, 'DECISION_EXISTS')
    assert counts() == (4, 2)


def test_req09_the_id_of_a_work_item_that_is_no_decision_answers_409(lib, pm_agents):
    person()
    story = new_item(type='story')
    refused(put(manager(), put_body(id=story)), 409, 'DECISION_EXISTS')
    assert counts() == (1, 0)


def test_req09_two_same_puts_at_once_leave_one_decision(committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first put holds its uncommitted rows until
    PostgreSQL reports the second one waiting on them, so both have found the
    id free."""
    person()
    session = manager()
    token = csrf(session)
    body = put_body()
    created, commit = threading.Event(), threading.Event()
    real = store.create_link

    def held_link(*args, **kwargs):
        if not created.is_set():
            created.set()
            assert commit.wait(15)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_link', held_link)
    first = in_thread(lambda: put(session, body, token=token))
    assert created.wait(15)
    second = in_thread(lambda: put(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert counts() == (2, 1)


# ----------------------------------------------------------------- refused

def test_req09_a_caller_without_the_permission_an_agent_and_a_missing_csrf_token_answer_403(lib, pm_agents):
    alice = person()
    person('bob')
    refused(put(alice, put_body(assignee='bob')), 403, 'MAY_NOT_PUT')
    token = issue(AGENT).token
    assert Client().post('/api/decisions', data=json.dumps(put_body()), content_type='application/json',
                         headers=bearer(token)).status_code == 403
    assert manager().post('/api/decisions', data=json.dumps(put_body()),
                          content_type='application/json').status_code == 403
    assert put(Client(), put_body(), token='').status_code == 401
    assert counts() == (0, 0)


@pytest.mark.parametrize('body', [
    b'', b'not json', b'[]', b'null', b'\xff',
    put_body(actor='alice'), put_body(author='alice'), put_body(status='done'),
    put_body(id=...), put_body(id='malformed'), put_body(id=7), put_body(id=uuid.uuid4().hex),
    put_body(rePresents=None), put_body(rePresents=''), put_body(rePresents='malformed'), put_body(rePresents=[]),
    *(put_body(**{key: value}) for key in ('project', 'assignee', 'question', 'block')
      for value in (..., None, '', ' \n', 7, 'a\0b', '\ud800')),
    put_body(block=f'Re-presents: {uuid.uuid4()}\n{BLOCK}'),
])
def test_req09_a_malformed_body_answers_400(lib, pm_agents, body):
    person()
    refused(put(manager(), body), 400, 'INVALID_REQUEST')
    assert counts() == (0, 0)


def test_req09_the_menus_form_is_not_checked(lib, pm_agents):
    person()
    assert put(manager(), put_body(block='no table at all')).status_code == 201


@pytest.mark.parametrize('change, code, named', [
    ({'assignee': 'nobody'}, 'UNKNOWN_USER', 'nobody'),
    ({'project': BARE_PROJECT}, 'AGENT_NOT_AVAILABLE', 'pm-adjudicating-agent'),
    ({'project': 'unheard-of'}, 'UNKNOWN_PROJECT', 'pm-adjudicating-agent'),
])
def test_req09_an_assignment_the_store_refuses_answers_400_with_its_reason(lib, pm_agents, change, code, named):
    person()
    message = refused(put(manager(), put_body(**change)), 400, code)
    assert named in message and code in message
    assert counts() == (0, 0)


def test_req09_an_assignee_who_is_the_caller_answers_400(lib, pm_agents):
    refused(put(manager(), put_body(assignee='manager')), 400, 'ASSIGNEE_IS_CALLER')
    assert counts() == (0, 0)


def test_req09_re_presents_must_name_a_decision_the_caller_put(lib, pm_agents):
    person()
    session, second = manager(), manager('second')
    others = put_decision(second)
    agents, _ = new_decision()
    story = new_item(type='story')
    for decision in (others, agents):
        store.append_comment(decision, 'alice', '3')
    before = counts()
    for earlier in (others, agents, story, str(uuid.uuid4())):
        refused(put(session, put_body(rePresents=earlier)), 403, 'NOT_YOUR_DECISION')
    assert counts() == before


def test_req09_re_presents_of_a_decision_with_no_answer_yet_answers_409(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'bob', '3')
    refused(put(session, put_body(rePresents=earlier)), 409, 'NOT_ANSWERED_YET')
    assert counts() == (2, 1)


def test_req09_a_project_whose_gate_does_not_record_answers_409_with_its_reason(lib, pm_agents, permissive_jira):
    person()
    project_config.set_mode(PROJECT, 'jira')
    assert 'Jira mode' in refused(put(manager(), put_body()), 409, 'WRITE_GATE_REJECTED')
    assert counts() == (0, 0)
    assert permissive_jira.received == []


def test_req09_a_failure_before_the_link_leaves_no_work_item(lib, pm_agents, monkeypatch):
    person()
    session = manager()

    def fail(*_args, **_kwargs):
        assert WorkItem.objects.count() == 2
        raise RuntimeError('injected')

    monkeypatch.setattr(store, 'create_link', fail)
    session.raise_request_exception = False
    assert put(session, put_body()).status_code == 500
    assert counts() == (0, 0)
    assert WorkItemHistory.objects.count() == 0


# ----------------------------------------------------------------- REQ-13

def decision_number(item_id: str):
    return WorkItem.objects.get(pk=item_id).decision_number


def test_req13_a_put_returns_the_next_number_and_an_agents_decision_the_one_after(lib, pm_agents):
    alice, session = person(), manager()
    earlier, _ = new_decision()
    response = put(session, put_body())
    assert response.status_code == 201, response.content
    number = response.json()['decisionNumber']
    assert number == decision_number(earlier) + 1
    # The agent's decision is linked as an agent links it: a createLink
    # command through the command consumer, not a call of the store.
    agents = new_item(status='ready', assigneeUser='alice')
    task = new_item(assigneeAgentId='backend-agent')
    handle_command(build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'createLink', 'actor': 'pm-agent',
        'fromWorkItemId': task, 'toWorkItemId': agents, 'linkType': store.RECORDS_LINK_TYPE}))
    assert WorkItemLink.objects.filter(from_work_item_id=task, to_work_item_id=agents,
                                       link_type=store.RECORDS_LINK_TYPE).exists()
    assert read_decision(alice, agents)['decisionNumber'] == number + 1


def test_req13_a_repeat_of_a_put_keeps_its_number(lib, pm_agents):
    person()
    session = manager()
    body = put_body()
    first = put(session, body)
    put_decision(session)
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['decisionNumber'] == first.json()['decisionNumber']


def test_req13_a_decision_that_re_presents_another_gets_a_number_of_its_own(lib, pm_agents):
    alice, session = person(), manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    later = put_decision(session, rePresents=earlier)
    assert read_decision(alice, later)['decisionNumber'] == read_decision(alice, earlier)['decisionNumber'] + 1


def advisory_lock_waiters() -> int:
    from django.db import connection
    with connection.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")
        return cursor.fetchone()[0]


def test_req13_two_puts_at_once_get_two_consecutive_numbers(committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first put holds the number lock, uncommitted,
    until PostgreSQL reports the second one waiting on it."""
    person()
    session = manager()
    token = csrf(session)
    numbered, commit = threading.Event(), threading.Event()
    real = store._number_decision

    def held_number(*args, **kwargs):
        real(*args, **kwargs)
        if not numbered.is_set():
            numbered.set()
            assert commit.wait(15)

    monkeypatch.setattr(store, '_number_decision', held_number)
    first = in_thread(lambda: put(session, put_body(), token=token))
    assert numbered.wait(15)
    second = in_thread(lambda: put(session, put_body(), token=token))
    wait_for_a_blocked_backend()
    assert advisory_lock_waiters() == 1
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 201)
    assert two.json()['decisionNumber'] == one.json()['decisionNumber'] + 1



# ------------------------------------------------- Decision Affects REQ-01

def item_in(project: str, **fields) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'an item',
                            'status': 'ready', **fields}, actor='tester')
    return item_id


def affects_links(decision_id: str) -> list[tuple[str, str]]:
    return [(str(to_id), link_type) for to_id, link_type in WorkItemLink.objects.filter(
        from_work_item_id=decision_id).exclude(link_type=store.RECORDS_LINK_TYPE)
        .order_by('created_at', 'id').values_list('to_work_item_id', 'link_type')]


def test_affects_req01_a_put_with_affects_creates_two_items_and_two_links(lib, pm_agents):
    alice, session = person(), manager()
    target = new_item(status='ready')
    body = put_body(affects={'id': target.upper()})

    response = put(session, body)

    assert response.status_code == 201, response.content
    assert counts() == (3, 2)
    assert affects_links(body['id']) == [(target, 'blocks')]
    link = WorkItemLink.objects.get(from_work_item_id=body['id'])
    assert WorkItemLink.objects.get(link_type=store.RECORDS_LINK_TYPE).created_at <= link.created_at
    assert WorkItemHistory.objects.get(work_item_id=target, field='work_item_link').actor == 'manager'
    assert WorkItem.objects.get(pk=body['id']).description == f'Question key: {body["id"]}\n{BLOCK}'
    assert response.json()['affects'] == [
        {'id': target, 'name': 'an item', 'type': 'task', 'status': 'ready', 'link': 'blocks'}]
    assert response.json() == read_decision(alice, body['id'])


def test_affects_req01_the_link_may_be_relates_to(lib, pm_agents):
    person()
    target = new_item()
    decision = put_decision(manager(), affects={'id': target, 'link': 'relates-to'})
    assert affects_links(decision) == [(target, 'relates-to')]


def test_affects_req01_a_put_without_affects_writes_no_link_to_an_item(lib, pm_agents):
    person()
    new_item()
    decision = put_decision(manager())
    assert affects_links(decision) == []
    assert counts() == (3, 1)


def test_affects_req01_a_repeat_answers_200_and_adds_no_link(lib, pm_agents):
    person()
    session = manager()
    body = put_body(affects={'id': new_item()})
    first = put(session, body)
    before = counts()
    again = put(session, body)
    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


def test_affects_req01_a_repeat_answers_200_after_the_item_was_deleted(lib, pm_agents):
    person()
    session = manager()
    target = new_item()
    body = put_body(affects={'id': target})
    put(session, body)
    store.mark_work_item_deleted(target, actor='tester')
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['affects'] == []


@pytest.mark.parametrize('change', ['other item', 'other link', 'no affects'])
def test_affects_req01_the_same_id_with_another_affected_item_answers_409(lib, pm_agents, change):
    person()
    session = manager()
    target, other = new_item(), new_item()
    body = put_body(affects={'id': target})
    put(session, body)
    before = counts()
    again = {'other item': {**body, 'affects': {'id': other}},
             'other link': {**body, 'affects': {'id': target, 'link': 'relates-to'}},
             'no affects': {key: value for key, value in body.items() if key != 'affects'}}[change]
    refused(put(session, again), 409, 'DECISION_EXISTS')
    assert counts() == before


def test_affects_req01_a_repeat_naming_an_item_of_a_decision_put_without_one_answers_409(lib, pm_agents):
    person()
    session = manager()
    target = new_item()
    body = put_body()
    put(session, body)
    refused(put(session, {**body, 'affects': {'id': target}}), 409, 'DECISION_EXISTS')
    assert counts() == (3, 1)


@pytest.mark.parametrize('affects', [
    None, [], 'x', 7, {}, {'link': 'blocks'}, {'id': None}, {'id': 'malformed'}, {'id': uuid.uuid4().hex},
    {'id': str(uuid.uuid4()), 'link': 'duplicates'}, {'id': str(uuid.uuid4()), 'link': None},
    {'id': str(uuid.uuid4()), 'link': 'is_blocked_by'}, {'id': str(uuid.uuid4()), 'type': 'blocks'},
])
def test_affects_req01_a_malformed_affects_answers_400(lib, pm_agents, affects):
    person()
    refused(put(manager(), put_body(affects=affects)), 400, 'INVALID_REQUEST')
    assert counts() == (0, 0)


def test_affects_req01_a_missing_or_deleted_item_answers_400(lib, pm_agents):
    person()
    session = manager()
    gone = new_item()
    store.mark_work_item_deleted(gone, actor='tester')
    for target in (gone, str(uuid.uuid4())):
        refused(put(session, put_body(affects={'id': target})), 400, 'UNKNOWN_AFFECTED_ITEM')
    assert counts() == (0, 0)
    assert WorkItem.all_objects.count() == 1


def test_affects_req01_an_item_of_another_project_answers_400(lib, pm_agents):
    person()
    target = item_in(BARE_PROJECT)
    refused(put(manager(), put_body(affects={'id': target})), 400, 'AFFECTED_ITEM_IN_ANOTHER_PROJECT')
    assert counts() == (1, 0)


def test_affects_req01_a_decision_or_a_record_task_answers_400(lib, pm_agents):
    person()
    session = manager()
    agents, [task] = new_decision()
    mine = put_decision(session)
    [my_task] = [str(link.from_work_item_id) for link in WorkItemLink.objects.filter(to_work_item_id=mine)]
    before = counts()
    for target in (agents, task, mine, my_task):
        refused(put(session, put_body(affects={'id': target})), 400, 'AFFECTED_ITEM_IS_A_DECISION')
    assert counts() == before


def test_affects_req01_an_item_deleted_after_the_check_answers_400_and_leaves_no_work_item(lib, pm_agents,
                                                                                            monkeypatch):
    person()
    session = manager()
    target = new_item()
    body = put_body(affects={'id': target})
    real = store.create_link

    def deleted_first(from_id, to_id, link_type, **kwargs):
        if link_type == 'blocks':
            store.mark_work_item_deleted(to_id, actor='someone-else')
        return real(from_id, to_id, link_type, **kwargs)

    monkeypatch.setattr(store, 'create_link', deleted_first)
    refused(put(session, body), 400, 'UNKNOWN_AFFECTED_ITEM')
    assert not WorkItem.all_objects.filter(pk=body['id']).exists()
    assert WorkItem.all_objects.count() == 1
    assert WorkItemLink.objects.count() == 0


def test_affects_req01_a_failure_at_the_second_link_leaves_no_work_item(lib, pm_agents, monkeypatch):
    person()
    session = manager()
    target = new_item()
    real = store.create_link

    def fail_second(from_id, to_id, link_type, **kwargs):
        if link_type == 'blocks':
            assert WorkItemLink.objects.count() == 1
            raise RuntimeError('injected')
        return real(from_id, to_id, link_type, **kwargs)

    monkeypatch.setattr(store, 'create_link', fail_second)
    session.raise_request_exception = False
    assert put(session, put_body(affects={'id': target})).status_code == 500
    assert counts() == (1, 0)
    assert set(WorkItemHistory.objects.values_list('work_item_id', flat=True)) <= {uuid.UUID(target)}


# ------------------------------------------------- Decision Affects REQ-02

def test_affects_req02_a_decision_put_again_hands_the_blocking_of_the_item_to_the_new_one(lib, pm_agents):
    """decision-status.md REQ-06: the earlier decision is cancelled and its
    ``blocks`` link moves to the new one, whose close frees the item."""
    person()
    session = manager()
    target = new_item(status='waiting-on-dependency')
    earlier = put_decision(session, affects={'id': target})
    store.append_comment(earlier, 'alice', '2. Need more info')
    body = put_body(rePresents=earlier)

    first = put(session, body)

    assert first.status_code == 201, first.content
    assert affects_links(body['id']) == [(target, 'blocks')]
    assert affects_links(earlier) == []
    assert status_of(earlier) == 'cancelled'
    assert [entry['id'] for entry in first.json()['affects']] == [target]
    before = counts()
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert counts() == before

    with pytest.raises(store.ValidationError):
        store.transition_status(earlier, 'done', actor='tester')
    assert status_of(earlier) == 'cancelled'
    assert status_of(target) == 'waiting-on-dependency'
    store.transition_status(body['id'], 'done', actor='tester', origin=write_gate.Origins.ADMIN_UI)
    assert status_of(target) == 'ready'


MORE_INFO_BLOCK = ('### Decision 1: Which store?\n\n| # | What happens |\n|---|---|\n| 1 | Keep it |\n'
                   '| 2 | Need more info |\n')


def route(client: Client, decision_id: str, action: str, body: dict):
    """``POST /api/decisions/<id>/<action>``, as test_library_decision_answer
    and test_library_decision_done send it. Those modules import this one, so
    their helpers cannot be imported here."""
    return client.post(f'/api/decisions/{decision_id}/{action}', data=json.dumps(body),
                       content_type='application/json', headers={'X-CSRFToken': csrf(client)})


def full_read(item_id: str) -> dict:
    response = Client().get(f'/work-items/{item_id}', {'full': 'true'})
    assert response.status_code == 200, response.content
    return response.json()


def open_blockers(item_id: str) -> list[str]:
    """The item's blockers that are not ``done``, read as ScrumMaster reads
    them (``readBlockers`` and ``holdForBlockers`` in admission.js): the
    inward ``blocks`` links of the item's full read, then each blocker's own
    full read."""
    ids = sorted({link['from_work_item_id'] for link in full_read(item_id)['links']
                  if link['link_type'] == 'blocks' and link['to_work_item_id'] == item_id})
    return [blocker for blocker in ids if full_read(blocker)['status'] != 'done']


def test_affects_req02_the_close_of_the_earlier_decision_is_refused_and_the_new_ones_frees_the_item(
        lib, pm_agents):
    alice, session = person(), manager()
    target = new_item(status='ready')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, affects={'id': target})
    assert open_blockers(target) == [earlier]

    first_answer = route(alice, earlier, 'answer', {'option': 2, 'reason': 'Need more info'})
    assert first_answer.status_code == 200, first_answer.content
    assert first_answer.json()['answer']['body'] == '2. Need more info'
    assert first_answer.json()['status'] == 'in-progress'

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)
    assert affects_links(later) == [(target, 'blocks')]
    assert affects_links(earlier) == []
    assert status_of(earlier) == 'cancelled'
    assert open_blockers(target) == [later]

    second_answer = route(alice, later, 'answer', {'option': 1})
    assert second_answer.status_code == 200, second_answer.content
    assert second_answer.json()['answer']['body'] == '1'

    # decision-status.md REQ-06: the earlier decision is closed, so its close
    # writes nothing and it stays cancelled.
    first_close = route(alice, earlier, 'done', {})
    assert first_close.status_code == 200, first_close.content
    assert first_close.json()['id'] == earlier
    assert first_close.json()['status'] == 'cancelled'
    assert first_close.json()['answer']['body'] == '2. Need more info'
    assert first_close.json() == read_decision(alice, earlier)
    with pytest.raises(store.ValidationError):
        store.transition_status(earlier, 'done', actor='tester')
    assert status_of(earlier) == 'cancelled'
    assert open_blockers(target) == [later]
    assert status_of(target) == 'ready'

    second_close = route(alice, later, 'done', {})
    assert second_close.status_code == 200, second_close.content
    assert second_close.json()['id'] == later
    assert second_close.json()['status'] == 'done'
    assert second_close.json()['answer']['body'] == '1'
    assert second_close.json() == read_decision(alice, later)
    assert open_blockers(target) == []
    assert status_of(target) == 'ready'


def test_affects_req02_every_live_link_is_copied_with_its_type_and_a_deleted_one_is_not(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    blocked, related, gone = new_item(), new_item(), new_item()
    for target, link_type in ((blocked, 'blocks'), (related, 'relates-to'), (gone, 'blocks')):
        store.create_link(earlier, target, link_type, actor='an-admin')
    store.mark_work_item_deleted(gone, actor='tester')
    store.append_comment(earlier, 'alice', '1')

    later = put_decision(session, rePresents=earlier)

    assert affects_links(later) == [(blocked, 'blocks'), (related, 'relates-to')]


def test_affects_req02_a_put_that_names_affects_creates_that_link_and_takes_over_the_blocks_link(lib, pm_agents):
    """decision-status.md REQ-06: the earlier decision's ``blocks`` link
    moves also beside ``affects``."""
    person()
    session = manager()
    old, new, neither = new_item(), new_item(), new_item()
    earlier = put_decision(session, affects={'id': old})
    store.append_comment(earlier, 'alice', '1')
    body = put_body(rePresents=earlier, affects={'id': new, 'link': 'relates-to'})
    assert put(session, body).status_code == 201
    assert sorted(affects_links(body['id'])) == sorted([(old, 'blocks'), (new, 'relates-to')])
    assert affects_links(earlier) == []
    refused(put(session, {**body, 'affects': {'id': neither}}), 409, 'DECISION_EXISTS')


def test_affects_req02_a_repeat_with_re_presents_and_no_affects_answers_200_whatever_the_links(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session, affects={'id': new_item()})
    store.append_comment(earlier, 'alice', '1')
    body = put_body(rePresents=earlier)
    put(session, body)
    store.create_link(body['id'], new_item(), 'relates-to', actor='an-admin')
    assert put(session, body).status_code == 200


def test_affects_req02_a_put_again_for_another_project_answers_400_also_when_it_names_its_own_item(
        lib, two_projects):
    """decision-status.md REQ-06: the earlier decision would never be
    cancelled, and nobody could close it."""
    person()
    session = manager()
    earlier = put_decision(session, affects={'id': new_item()})
    store.append_comment(earlier, 'alice', '1')
    before = counts()

    refused(put(session, put_body(rePresents=earlier, project=SECOND_PROJECT)), 400,
            'AFFECTED_ITEMS_IN_ANOTHER_PROJECT')
    assert counts() == before

    own = item_in(SECOND_PROJECT)
    before = counts()
    body = put_body(rePresents=earlier, project=SECOND_PROJECT, affects={'id': own})
    message = refused(put(session, body), 400, 'AFFECTED_ITEMS_IN_ANOTHER_PROJECT')
    assert 'another project' in message or PROJECT in message
    assert counts() == before
    assert not WorkItem.all_objects.filter(id=body['id']).exists()


def test_affects_req02_a_put_again_for_another_project_of_a_decision_with_no_links_answers_400(lib, two_projects):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '1')
    before = counts()
    body = put_body(rePresents=earlier, project=SECOND_PROJECT)
    refused(put(session, body), 400, 'AFFECTED_ITEMS_IN_ANOTHER_PROJECT')
    assert counts() == before
    assert not WorkItem.all_objects.filter(id=body['id']).exists()
    assert status_of(earlier) == 'in-progress'


# ------------------------------------------------- Documents by Status REQ-09

def library_documents(env, count: int = 3) -> list[str]:
    """Documents in the library repository of the project, by id."""
    docs = import_into(env, {f'd{number}.md': f'# D{number}\n'.encode() for number in range(count)})
    return [str(docs[f'strategy/d{number}.md'].id) for number in range(count)]


def document_links(decision_id: str) -> list[str]:
    return [str(one) for one in WorkItemArtifactLink.objects.filter(work_item_id=decision_id)
            .order_by('position', 'id').values_list('artifact_id', flat=True)]


def all_counts() -> tuple[int, int, int]:
    return WorkItem.all_objects.count(), WorkItemLink.objects.count(), WorkItemArtifactLink.objects.count()


def test_documents_req09_a_put_with_two_documents_links_them_in_the_order_given(lib, pm_agents):
    alice, session = person(), manager()
    first, second, _ = library_documents(lib)
    body = put_body(documents=[second, first.upper()])

    response = put(session, body)

    assert response.status_code == 201, response.content
    assert all_counts() == (2, 1, 2)
    assert document_links(body['id']) == [second, first]
    assert [one['id'] for one in response.json()['documents']] == [second, first]
    assert [one['name'] for one in read_decision(alice, body['id'])['documents']] == ['d1.md', 'd0.md']


def test_documents_req09_a_put_can_have_both_affects_and_documents(lib, pm_agents):
    person()
    session = manager()
    [document] = library_documents(lib, 1)
    affected = new_item()
    decision = put_decision(session, affects={'id': affected}, documents=[document])
    assert document_links(decision) == [document]
    assert WorkItemLink.objects.filter(from_work_item_id=decision, to_work_item_id=affected).exists()


def test_documents_req09_a_put_without_the_key_and_without_re_presents_behaves_as_before(lib, pm_agents):
    alice, session = person(), manager()
    library_documents(lib, 1)
    decision = put_decision(session)
    assert all_counts() == (2, 1, 0)
    assert read_decision(alice, decision)['documents'] == []


@pytest.mark.parametrize('documents', [
    None, 'x', {}, [], [7], ['malformed'], [uuid.uuid4().hex], [None],
    [str(uuid.uuid4()) for _ in range(21)],
])
def test_documents_req09_a_malformed_documents_key_answers_400(lib, pm_agents, documents):
    person()
    refused(put(manager(), put_body(documents=documents)), 400, 'INVALID_REQUEST')
    assert all_counts() == (0, 0, 0)


def test_documents_req09_a_document_named_twice_answers_400(lib, pm_agents):
    person()
    [document] = library_documents(lib, 1)
    before = all_counts()
    refused(put(manager(), put_body(documents=[document, document.upper()])), 400, 'INVALID_REQUEST')
    assert all_counts() == before


def test_documents_req09_twenty_documents_are_accepted(lib, pm_agents):
    person()
    documents = library_documents(lib, 20)
    decision = put_decision(manager(), documents=documents)
    assert document_links(decision) == documents


def test_documents_req09_a_document_not_in_a_library_repository_answers_400(lib, pm_agents):
    person()
    session = manager()
    [known] = library_documents(lib, 1)
    uploaded = Artifact.objects.create(file='uploads/plain.md', original_filename='plain.md', uploaded_by='x')
    outside = Artifact.objects.create(file='elsewhere/x.md', original_filename='', uploaded_by='x',
                                      source=SOURCE_GIT)
    no_repo = Artifact.objects.create(file='git/no-such-repo/strategy/x.md', original_filename='', uploaded_by='x',
                                      source=SOURCE_GIT)
    before = all_counts()
    for document in (str(uuid.uuid4()), str(uploaded.id), str(outside.id), str(no_repo.id)):
        message = refused(put(session, put_body(documents=[known, document])), 400, 'UNKNOWN_DOCUMENT')
        assert message == f'The document {document} is not in the library.'
    assert all_counts() == before


def test_documents_req09_a_document_in_another_projects_repository_answers_400(lib, pm_agents):
    person()
    [known] = library_documents(lib, 1)
    gitrepo.Repo('library').create()
    other = str(import_into(lib, {'x.md': b'# X\n'}, repo='library')['strategy/x.md'].id)
    before = all_counts()
    message = refused(put(manager(), put_body(documents=[known, other])), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {other} belongs to the project library, not to {PROJECT}.'
    assert all_counts() == before


def test_documents_req09_a_repeat_compares_the_documents_as_a_set(lib, pm_agents):
    person()
    session = manager()
    first, second, third = library_documents(lib)
    body = put_body(documents=[first, second])
    created = put(session, body)
    before = all_counts()

    again = put(session, body)
    reordered = put(session, {**body, 'documents': [second, first]})

    assert (created.status_code, again.status_code, reordered.status_code) == (201, 200, 200)
    assert again.json() == created.json() == reordered.json()
    assert all_counts() == before
    for documents in ([first], [first, second, third], [first, third], ...):
        refused(put(session, put_body(**{**body, 'documents': documents})), 409, 'DECISION_EXISTS')
    assert all_counts() == before
    assert document_links(body['id']) == [first, second]


def test_documents_req09_a_repeat_without_documents_of_a_decision_with_none_is_a_repeat(lib, pm_agents):
    person()
    session = manager()
    [document] = library_documents(lib, 1)
    body = put_body()
    put(session, body)
    assert put(session, body).status_code == 200
    refused(put(session, {**body, 'documents': [document]}), 409, 'DECISION_EXISTS')


def test_documents_req09_a_put_again_without_documents_copies_the_earlier_links(lib, pm_agents):
    alice, session = person(), manager()
    first, second, _ = library_documents(lib)
    earlier = put_decision(session, documents=[second, first])
    store.append_comment(earlier, 'alice', '1')

    later = put_decision(session, rePresents=earlier)

    assert document_links(later) == [second, first]
    assert [one['id'] for one in read_decision(alice, later)['documents']] == [second, first]


def test_documents_req09_a_put_again_with_documents_gets_only_those(lib, pm_agents):
    person()
    session = manager()
    first, second, third = library_documents(lib)
    earlier = put_decision(session, documents=[first, second])
    store.append_comment(earlier, 'alice', '1')
    later = put_decision(session, rePresents=earlier, documents=[third])
    assert document_links(later) == [third]


def test_documents_req09_copied_links_are_not_held_to_the_limit_of_twenty(lib, pm_agents):
    person()
    session = manager()
    documents = library_documents(lib, 21)
    earlier = put_decision(session)
    for document in documents:
        store.add_artifact_link(earlier, document, actor='an-admin')
    store.append_comment(earlier, 'alice', '1')
    later = put_decision(session, rePresents=earlier)
    assert document_links(later) == documents


def test_documents_req09_a_repeat_with_re_presents_and_no_documents_answers_200_whatever_the_links(lib, pm_agents):
    person()
    session = manager()
    first, second, _ = library_documents(lib)
    earlier = put_decision(session, documents=[first])
    store.append_comment(earlier, 'alice', '1')
    body = put_body(rePresents=earlier)
    put(session, body)
    store.add_artifact_link(body['id'], second, actor='an-admin')
    assert put(session, body).status_code == 200


def test_documents_req09_a_put_again_whose_earlier_document_is_not_in_the_library_answers_400(lib, pm_agents):
    person()
    session = manager()
    [document] = library_documents(lib, 1)
    uploaded = Artifact.objects.create(file='uploads/plain.md', original_filename='plain.md', uploaded_by='x')
    earlier = put_decision(session)
    store.add_artifact_link(earlier, str(uploaded.id), actor='an-admin')
    store.append_comment(earlier, 'alice', '1')
    before = all_counts()

    message = refused(put(session, put_body(rePresents=earlier)), 400, 'UNKNOWN_DOCUMENT')

    assert message == f'The document {uploaded.id} is not in the library.'
    assert all_counts() == before
    later = put_decision(session, rePresents=earlier, documents=[document])
    assert document_links(later) == [document]


def test_documents_req09_a_put_again_whose_earlier_document_is_in_another_project_answers_400(lib, pm_agents):
    person()
    session = manager()
    # An older install with two libraries: each project has the one of its own name (Shared Library REQ-01).
    gitrepo.Repo(PROJECT).create()
    gitrepo.Repo('library').create()
    other = str(import_into(lib, {'x.md': b'# X\n'}, repo='library')['strategy/x.md'].id)
    earlier = put_decision(session)
    store.add_artifact_link(earlier, other, actor='an-admin')
    store.append_comment(earlier, 'alice', '1')
    before = all_counts()
    refused(put(session, put_body(rePresents=earlier)), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert all_counts() == before


def test_documents_req09_a_failure_at_the_second_artifact_link_leaves_no_work_item(lib, pm_agents, monkeypatch):
    person()
    session = manager()
    documents = library_documents(lib, 2)
    real, calls = store._add_artifact_link, []

    def failing(*args, **kwargs):
        calls.append(args)
        if len(calls) == 2:
            raise RuntimeError('injected')
        return real(*args, **kwargs)

    monkeypatch.setattr(store, '_add_artifact_link', failing)
    body = put_body(documents=documents)
    session.raise_request_exception = False
    assert put(session, body).status_code == 500
    assert len(calls) == 2
    assert all_counts() == (0, 0, 0)
    assert not WorkItem.all_objects.filter(pk=body['id']).exists()


# ------------------------------------------------- Decision Status REQ-01

def test_status_req01_a_put_stores_the_marks_on_the_decision_and_not_on_its_record_task(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session, settlesNothing=[4, 3])

    item = WorkItem.objects.get(pk=decision)
    [task] = WorkItem.objects.exclude(pk=decision)
    assert (item.settles_nothing, task.settles_nothing) == ([4, 3], None)
    assert read_decision(alice, decision)['settlesNothing'] == [4, 3]
    [entry] = listed(alice)
    assert entry['settlesNothing'] == [4, 3]


def test_status_req01_a_put_without_the_key_leaves_the_column_empty(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)
    assert WorkItem.objects.get(pk=decision).settles_nothing is None
    assert read_decision(alice, decision)['settlesNothing'] is None


def test_status_req01_twenty_marks_and_a_very_large_number_are_stored(lib, pm_agents):
    person()
    session = manager()
    twenty = list(range(1, 21))
    assert WorkItem.objects.get(pk=put_decision(session, settlesNothing=twenty)).settles_nothing == twenty
    large = [10 ** 30]
    assert WorkItem.objects.get(pk=put_decision(session, settlesNothing=large)).settles_nothing == large


REFUSED_MARKS = [
    pytest.param([], id='empty'),
    pytest.param(list(range(1, 22)), id='21 numbers'),
    pytest.param([0], id='zero'),
    pytest.param([2, -1], id='below zero'),
    pytest.param([True], id='true'),
    pytest.param([3, 3], id='twice'),
]


@pytest.mark.parametrize('marks', [
    *REFUSED_MARKS,
    pytest.param(None, id='null'),
    pytest.param(3, id='a number'),
    pytest.param('3,4', id='text'),
    pytest.param([1.5], id='a fraction'),
    pytest.param(['3'], id='a number as text'),
])
def test_status_req01_a_refused_list_answers_400_and_writes_nothing(lib, pm_agents, marks):
    person()
    session = manager()
    body = put_body(settlesNothing=marks)
    refused(put(session, body), 400, 'INVALID_REQUEST')
    assert counts() == (0, 0)


@pytest.mark.parametrize('marks', REFUSED_MARKS)
def test_status_req01_the_store_refuses_the_same_lists_before_any_row_is_written(lib, marks):
    with pytest.raises(store.ValidationError):
        store.check_settles_nothing(marks)
    with pytest.raises(store.ValidationError):
        new_item(settlesNothing=marks)
    assert WorkItem.all_objects.count() == 0


def test_status_req01_the_command_create_stores_the_marks_and_a_missing_key_none(lib):
    assert store.check_settles_nothing([3, 4]) == [3, 4]
    marked, unmarked = new_item(settlesNothing=[3, 4]), new_item()
    assert WorkItem.objects.get(pk=marked).settles_nothing == [3, 4]
    assert WorkItem.objects.get(pk=unmarked).settles_nothing is None


def test_status_req01_a_repeat_compares_the_marks_as_a_set(lib, pm_agents):
    person()
    session = manager()
    body = put_body(settlesNothing=[3, 4])
    first = put(session, body)
    before = counts()

    again = put(session, {**body, 'settlesNothing': [4, 3]})

    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


@pytest.mark.parametrize('first, second', [
    pytest.param([3, 4], [3], id='other marks'),
    pytest.param([3, 4], ..., id='no marks after marks'),
    pytest.param(..., [3], id='marks after no marks'),
])
def test_status_req01_the_same_id_with_other_marks_answers_409(lib, pm_agents, first, second):
    person()
    session = manager()
    body = put_body(settlesNothing=first)
    assert put(session, body).status_code == 201
    before = counts()
    refused(put(session, put_body(id=body['id'], settlesNothing=second)), 409, 'DECISION_EXISTS')
    assert counts() == before


def test_status_req01_a_repeat_without_marks_of_a_put_without_marks_answers_200(lib, pm_agents):
    person()
    session = manager()
    body = put_body()
    assert put(session, body).status_code == 201
    assert put(session, body).status_code == 200


@pytest.mark.parametrize('later_marks', [pytest.param(..., id='none'), pytest.param([1], id='its own')])
def test_status_req01_a_put_again_has_only_its_own_marks(lib, pm_agents, later_marks):
    alice, session = person(), manager()
    earlier = put_decision(session, settlesNothing=[3, 4])
    # decision-status.md REQ-06: '2' would settle it, and a put again of a
    # settled decision is refused, so the answer names a marked option.
    store.append_comment(earlier, 'alice', '3')

    later = put_decision(session, rePresents=earlier, settlesNothing=later_marks)

    expected = None if later_marks is ... else later_marks
    assert WorkItem.objects.get(pk=later).settles_nothing == expected
    assert read_decision(alice, later)['settlesNothing'] == expected
    assert WorkItem.objects.get(pk=earlier).settles_nothing == [3, 4]


# --------------------------------------------- decision-status.md REQ-06

ANSWER_SETTLED_TEXT = 'This answer settled the decision. Put a new decision without rePresents.'


@pytest.mark.parametrize('marks, answer', [
    pytest.param([2], '1', id='an option without a mark'),
    pytest.param([2], 'Own answer: keep both', id='an own answer with marks'),
    pytest.param(..., 'Own answer: 2 stores at most', id='an own answer without marks'),
])
def test_status_req06_a_put_again_of_a_settled_decision_answers_409_and_creates_nothing(
        lib, pm_agents, marks, answer):
    person()
    session = manager()
    target = new_item(status='ready')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, settlesNothing=marks, affects={'id': target})
    store.append_comment(earlier, 'alice', answer)
    before = counts()

    message = refused(put(session, put_body(block=MORE_INFO_BLOCK, rePresents=earlier)), 409, 'ANSWER_SETTLED')

    assert message == ANSWER_SETTLED_TEXT
    assert counts() == before
    assert status_of(earlier) == 'in-progress'
    assert affects_links(earlier) == [(target, 'blocks')]


@pytest.mark.parametrize('marks, answer', [
    pytest.param([2], '2. Need more info', id='a marked option, which sends it back'),
    pytest.param(..., '2. Need more info', id='an option without marks, the older form'),
    pytest.param([2], 'Which one is cheaper?', id='a text that names no option'),
])
def test_status_req06_a_put_again_of_a_decision_that_is_not_settled_is_created(lib, pm_agents, marks, answer):
    person()
    session = manager()
    earlier = put_decision(session, block=MORE_INFO_BLOCK, settlesNothing=marks)
    store.append_comment(earlier, 'alice', answer)
    response = put(session, put_body(block=MORE_INFO_BLOCK, rePresents=earlier))
    assert response.status_code == 201, response.content


def test_status_req06_a_put_again_of_a_closed_settled_decision_is_created_and_moves_nothing(lib, pm_agents):
    alice = person()
    session = manager()
    target = new_item(status='ready')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, affects={'id': target})
    store.append_comment(earlier, 'alice', 'Own answer: keep both')
    assert route(alice, earlier, 'done', {}).status_code == 200

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    assert status_of(earlier) == 'done'
    assert affects_links(earlier) == [(target, 'blocks')]
    assert affects_links(later) == [(target, 'blocks')]


def test_status_req06_the_refusals_come_in_their_order(lib, two_projects):
    """Someone else's decision is 403 before the project; another project is
    400 before the missing answer."""
    person()
    session, second = manager(), manager('second')
    others = put_decision(second)
    refused(put(session, put_body(rePresents=others, project=SECOND_PROJECT)), 403, 'NOT_YOUR_DECISION')
    unanswered = put_decision(session)
    before = counts()
    message = refused(put(session, put_body(rePresents=unanswered, project=SECOND_PROJECT)), 400,
                      'AFFECTED_ITEMS_IN_ANOTHER_PROJECT')
    assert PROJECT in message and SECOND_PROJECT in message
    refused(put(session, put_body(rePresents=unanswered)), 409, 'NOT_ANSWERED_YET')
    assert counts() == before


def test_status_req06_a_deleted_earlier_decision_answers_403(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '1')
    store.mark_work_item_deleted(earlier, actor='tester')
    before = counts()
    refused(put(session, put_body(rePresents=earlier)), 403, 'NOT_YOUR_DECISION')
    assert counts() == before


def test_status_req06_the_same_put_again_sent_twice_at_once_gives_one_decision_and_two_successes(
        committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first put holds the lock of the decision
    numbers until PostgreSQL reports the second waiting on it; the second
    then finds the first's decision and answers it as a repeat."""
    person()
    session = manager()
    token = csrf(session)
    target = new_item(status='ready')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, settlesNothing=[2], affects={'id': target})
    store.append_comment(earlier, 'alice', '2. Need more info')
    body = put_body(block=MORE_INFO_BLOCK, rePresents=earlier)
    held, release = threading.Event(), threading.Event()
    real = store.create_link

    def held_link(*args, **kwargs):
        result = real(*args, **kwargs)
        if not held.is_set():
            held.set()
            assert release.wait(15)
        return result

    monkeypatch.setattr(store, 'create_link', held_link)
    first = in_thread(lambda: put(session, body, token=token))
    assert held.wait(15)
    second = in_thread(lambda: put(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    release.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert WorkItem.objects.filter(description__contains=f'Re-presents: {earlier}').count() == 1
    assert status_of(earlier) == 'cancelled'
    assert affects_links(body['id']) == [(target, 'blocks')]


# ------------------------------------ Shared Library REQ-10: any connected project

def test_shared_req10_a_decision_of_the_second_project_links_a_prd_and_a_brief_of_the_library(lib, two_projects):
    person()
    session = manager()
    docs = shelf_documents(lib)
    documents = [str(docs['strategy/prd.md'].id), str(docs['strategy/brief.md'].id)]
    decision = put_decision(session, project=SECOND_PROJECT, documents=documents)
    assert WorkItem.objects.get(pk=decision).project == SECOND_PROJECT
    assert document_links(decision) == documents


def test_shared_req10_a_put_again_of_the_second_project_copies_the_library_documents(lib, two_projects):
    person()
    session = manager()
    docs = shelf_documents(lib)
    documents = [str(docs['strategy/brief.md'].id), str(docs['strategy/prd.md'].id)]
    earlier = put_decision(session, project=SECOND_PROJECT, documents=documents)
    store.append_comment(earlier, 'alice', '1')
    later = put_decision(session, project=SECOND_PROJECT, rePresents=earlier)
    assert document_links(later) == documents


def test_shared_req10_a_decision_of_an_unregistered_project_is_refused_with_the_present_sentence(
        lib, two_projects):
    person()
    session = manager()
    prd = str(shelf_documents(lib)['strategy/prd.md'].id)
    before = all_counts()
    message = refused(put(session, put_body(project='unregistered-app', documents=[prd])), 400,
                      'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {prd} belongs to the project {SHELF}, not to unregistered-app.'
    assert all_counts() == before


def test_shared_req10_with_two_library_repositories_a_decision_keeps_the_refusal(lib, two_projects):
    """Each project then has only the repository of its name (REQ-01). The
    second project has none, so it is connected to neither."""
    person()
    session = manager()
    [own] = library_documents(lib, 1)
    gitrepo.Repo(SHELF).create()  # the import creates only the first repository
    shelf = str(shelf_documents(lib)['strategy/prd.md'].id)
    before = all_counts()
    message = refused(put(session, put_body(documents=[own, shelf])), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {shelf} belongs to the project {SHELF}, not to {PROJECT}.'
    message = refused(put(session, put_body(project=SECOND_PROJECT, documents=[own])), 400,
                      'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {own} belongs to the project {PROJECT}, not to {SECOND_PROJECT}.'
    assert all_counts() == before
    assert document_links(put_decision(session, documents=[own])) == [own]

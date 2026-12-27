"""
Act on a Work Item REQ-06 and REQ-07: ``POST /api/work-items/<id>/links``
adds a link between two work items, and
``DELETE /api/work-items/<id>/links/<link id>`` removes one, as the session's
person, through Core's real HTTP routes and real session middleware.

One test per row of each requirement's table finds that the refusal writes
nothing. The lock of both ends is found by watching the route's one lock
call and the statement it sends, and the link that is gone under the lock by
removing it between the route's first read and its lock.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from library import work_item_changes
from library.work_item_changes import ADD_LINK_PERMISSION, CHANGE_PERMISSION, REMOVE_LINK_PERMISSION
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, csrf, issue, lib
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item
from workitems import project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'permissive_jira']

LINK_CREATED = 'work_item.link_created'
RECORD_DELETED = 'work_item.record_deleted'
OTHER_PROJECT = 'other-project'


# ------------------------------------------------------------------ helpers

def _grant(username: str, *permissions: str) -> None:
    user = get_user_model().objects.get(username=username)
    for permission in permissions:
        app_label, codename = permission.split('.')
        user.user_permissions.add(Permission.objects.get(codename=codename, content_type__app_label=app_label))


def linker(username: str = 'alice', *permissions: str) -> Client:
    """A person who may add and remove links, with any further permission."""
    client = person(username)
    _grant(username, ADD_LINK_PERMISSION, REMOVE_LINK_PERMISSION, *permissions)
    return client


def post_link(client: Client, item_id, body, *, token: str | None = None):
    data = body if isinstance(body, (str, bytes)) else json.dumps(body)
    return client.post(f'/api/work-items/{item_id}/links', data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def add(client: Client, item_id, other_id, link_type: str = 'blocks', direction: str = 'from'):
    return post_link(client, item_id, {'linkType': link_type, 'direction': direction, 'item': str(other_id)})


def delete_link(client: Client, item_id, link_id, *, token: str | None = None):
    return client.delete(f'/api/work-items/{item_id}/links/{link_id}',
                         headers={'X-CSRFToken': token if token is not None else csrf(client)})


def link_between(from_id, to_id, link_type: str = 'blocks') -> str:
    return store.create_link(from_id, to_id, link_type, actor='tester')['id']


def links() -> set[tuple]:
    return set(WorkItemLink.objects.values_list('id', 'from_work_item_id', 'to_work_item_id', 'link_type'))


def rows(*item_ids) -> list[tuple]:
    return [tuple(WorkItem.all_objects.filter(id=item_id).values_list('status', 'updated_at').get())
            for item_id in item_ids]


def snapshot(*item_ids) -> tuple:
    """What a link route can write: the links, the items' rows, the history
    rows and the events."""
    return links(), rows(*item_ids), WorkItemHistory.objects.count(), OutboxEvent.objects.count()


def refused(response, before: tuple, item_ids: tuple, status: int, error: str | None = None) -> dict:
    """The refusal's body, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert snapshot(*item_ids) == before
    body = response.json() if response['Content-Type'].startswith('application/json') else {}
    if error is not None:
        assert body['error'] == error
        assert body['message']
    return body


def not_found(response, before: tuple, item_ids: tuple) -> None:
    refused(response, before, item_ids, 404)
    assert response.json() == {'error': 'no such work item'}


def history_since(item_id, count: int) -> list[WorkItemHistory]:
    return list(WorkItemHistory.objects.filter(work_item_id=item_id).order_by('occurred_at', 'id'))[count:]


def history_count(item_id) -> int:
    return WorkItemHistory.objects.filter(work_item_id=item_id).count()


def events(event_type: str) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(event_type=event_type))


def spy_lock(monkeypatch, before_lock=None) -> list[tuple]:
    """Records each call of the routes' lock of both ends; ``before_lock``
    runs just before the lock is taken."""
    calls = []
    lock = work_item_changes._lock_ends

    def spied(*ids):
        calls.append(ids)
        if before_lock is not None:
            before_lock()
        return lock(*ids)

    monkeypatch.setattr(work_item_changes, '_lock_ends', spied)
    return calls


def spy_store(monkeypatch, name: str, calls: list) -> list[int]:
    """Records, at each call of the store's ``name``, how many locks of both
    ends the route had taken by then."""
    seen = []
    write = getattr(store, name)

    def spied(*args, **kwargs):
        seen.append(len(calls))
        return write(*args, **kwargs)

    monkeypatch.setattr(store, name, spied)
    return seen


def lock_of_both(queries, first, second) -> str:
    """The one statement that locks rows of ``work_item`` and names both ids."""
    def names(sql, item_id):
        return str(item_id) in sql or uuid.UUID(str(item_id)).hex in sql

    [sql] = [q['sql'] for q in queries.captured_queries
             if 'FOR UPDATE' in q['sql'] and names(q['sql'], first) and names(q['sql'], second)]
    return sql


# ---------------------------------------------------------------- REQ-06

@pytest.mark.parametrize('direction', ['from', 'to'])
def test_req06_a_blocks_link_in_each_direction_has_the_right_ends_one_row_and_one_event(lib, direction):
    alice = linker()
    item, other = new_item(), new_item()
    waiting = other if direction == 'from' else item
    rows_before = history_count(waiting)
    OutboxEvent.objects.all().delete()

    response = add(alice, item, other, 'blocks', direction)

    assert response.status_code == 200, response.content
    ends = (item, other) if direction == 'from' else (other, item)
    [link] = WorkItemLink.objects.all()
    assert (str(link.from_work_item_id), str(link.to_work_item_id), link.link_type) == (*ends, 'blocks')
    [written] = history_since(waiting, rows_before)
    assert (written.field, written.old_value, written.new_value, written.actor) == (
        'work_item_link', None, f'blocks:{ends[0]}', 'alice')
    assert len(events(LINK_CREATED)) == 1
    body = response.json()
    assert body == read_item(alice, item).json()
    assert [(entry['id'], entry['linkType'], entry['direction'], entry['item']['id'])
            for entry in body['links']] == [(str(link.id), 'blocks', direction, other)]


def test_req06_the_same_request_again_answers_200_and_changes_nothing(lib):
    alice = linker()
    item, other = new_item(), new_item()
    assert add(alice, item, other, 'relates-to').status_code == 200
    before = snapshot(item, other)

    response = add(alice, item, other, 'relates-to')

    assert response.status_code == 200, response.content
    assert snapshot(item, other) == before


def test_req06_a_new_link_changes_neither_items_status(lib):
    alice = linker()
    item, other = new_item(status='ready'), new_item(status='in-progress')
    assert add(alice, item, other, 'blocks', 'to').status_code == 200
    assert [status for status, _ in rows(item, other)] == ['ready', 'in-progress']


@pytest.mark.parametrize('spelling', [str, str.upper])
def test_req06_a_link_from_the_item_to_itself_is_refused_invalid_request(lib, spelling):
    """The two are compared as ids, so the id in capital letters is the same id."""
    alice = linker()
    item = new_item()
    before = snapshot(item)
    refused(add(alice, item, spelling(item)), before, (item,), 400, 'INVALID_REQUEST')


def test_req06_a_link_to_an_item_of_another_project_is_refused_with_the_stores_text(lib):
    alice = linker()
    item, elsewhere = new_item(), new_item(project=OTHER_PROJECT)
    before = snapshot(item, elsewhere)
    body = refused(add(alice, item, elsewhere), before, (item, elsewhere), 409, store.ValidationError.code)
    assert 'same project' in body['message']


@pytest.mark.parametrize('other', ['missing', 'deleted'])
def test_req06_another_item_that_does_not_exist_is_refused_with_the_stores_code(lib, other):
    alice = linker()
    item = new_item()
    if other == 'missing':
        other_id = str(uuid.uuid4())
    else:
        other_id = new_item()
        WorkItem.objects.filter(id=other_id).update(deleted_at=timezone.now())
    before = snapshot(item)
    refused(add(alice, item, other_id), before, (item,), 409, store.ValidationError.code)


def test_req06_the_other_item_may_be_an_open_decision(lib):
    alice = linker()
    decision, _ = new_decision()
    item = new_item()
    assert add(alice, item, decision, 'blocks', 'to').status_code == 200


def test_req06_where_core_does_not_record_the_status_the_write_gate_refuses(lib, permissive_jira):
    alice = linker()
    item, other = new_item(externalKey='TP-1'), new_item(externalKey='TP-2')
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot(item, other)

    body = refused(add(alice, item, other), before, (item, other), 409, write_gate.WriteGateRejectedError.code)

    assert 'Jira mode' in body['message']
    assert permissive_jira.received == []


def test_req06_both_items_are_locked_in_one_statement_in_order_of_id_before_the_store(lib, monkeypatch):
    alice = linker()
    item, other = new_item(), new_item()
    calls = spy_lock(monkeypatch)
    seen = spy_store(monkeypatch, 'create_link', calls)

    with CaptureQueriesContext(connection) as queries:
        assert add(alice, item, other).status_code == 200

    assert [set(map(str, ids)) for ids in calls] == [{item, other}]
    assert seen == [1]
    assert 'ORDER BY "work_item"."id" ASC' in lock_of_both(queries, item, other)


# ------------------------------------------------- REQ-06: the table's rows

def test_req06_without_a_session_the_answer_is_401(lib):
    item, other = new_item(), new_item()
    before = snapshot(item, other)
    response = post_link(Client(), item, {'linkType': 'blocks', 'direction': 'from', 'item': other}, token='')
    assert refused(response, before, (item, other), 401)['login'] == '/accounts/login/'


def test_req06_an_agent_token_no_library_permission_and_no_csrf_token_are_refused_403(lib):
    item, other = new_item(), new_item()
    before = snapshot(item, other)
    data = json.dumps({'linkType': 'blocks', 'direction': 'from', 'item': other})
    refused(Client().post(f'/api/work-items/{item}/links', data=data, content_type='application/json',
                          headers=bearer(issue(AGENT).token)), before, (item, other), 403)
    refused(post_link(person('carol', permitted=False), item, data, token='any'), before, (item, other), 403)
    alice = linker()
    refused(alice.post(f'/api/work-items/{item}/links', data=data, content_type='application/json'),
            before, (item, other), 403)


def test_req06_a_person_without_the_add_permission_is_refused_may_not_change(lib):
    bob = person('bob')
    _grant('bob', CHANGE_PERMISSION, REMOVE_LINK_PERMISSION)
    item, other = new_item(), new_item()
    before = snapshot(item, other)
    refused(add(bob, item, other), before, (item, other), 403, 'MAY_NOT_CHANGE')


def test_req06_the_permission_is_checked_before_the_body(lib):
    bob = person('bob')
    item = new_item()
    before = snapshot(item)
    refused(post_link(bob, item, '[]'), before, (item,), 403, 'MAY_NOT_CHANGE')


OTHER = '{other}'


@pytest.mark.parametrize('data', [
    'not json',
    '[]',
    '"a text"',
    {},
    {'direction': 'from', 'item': OTHER},
    {'linkType': 'blocks', 'item': OTHER},
    {'linkType': 'blocks', 'direction': 'from'},
    {'linkType': 'blocks', 'direction': 'from', 'item': OTHER, 'actor': 'mallory'},
    {'linkType': 'records', 'direction': 'from', 'item': OTHER},
    {'linkType': 'drafts', 'direction': 'from', 'item': OTHER},
    {'linkType': 'Blocks', 'direction': 'from', 'item': OTHER},
    {'linkType': '', 'direction': 'from', 'item': OTHER},
    {'linkType': None, 'direction': 'from', 'item': OTHER},
    {'linkType': 'blocks', 'direction': 'both', 'item': OTHER},
    {'linkType': 'blocks', 'direction': 'From', 'item': OTHER},
    {'linkType': 'blocks', 'direction': True, 'item': OTHER},
    {'linkType': 'blocks', 'direction': 'from', 'item': 'not an id'},
    {'linkType': 'blocks', 'direction': 'from', 'item': 7},
    {'linkType': 'blocks', 'direction': 'from', 'item': [OTHER]},
    {'linkType': 'blocks', 'direction': 'from', 'item': OTHER + '\u0000'},
    {'linkType': 'blocks\ud800', 'direction': 'from', 'item': OTHER},
])
def test_req06_a_malformed_body_is_refused_invalid_request(lib, data):
    alice = linker()
    item, other = new_item(), new_item()

    def fill(value):
        if isinstance(value, str):
            return value.replace(OTHER, other)
        if isinstance(value, list):
            return [fill(entry) for entry in value]
        return value

    if isinstance(data, dict):
        data = {key: fill(value) for key, value in data.items()}
    before = snapshot(item, other)
    refused(post_link(alice, item, data), before, (item, other), 400, 'INVALID_REQUEST')


def test_req06_the_body_is_checked_before_the_item(lib):
    alice = linker()
    response = post_link(alice, str(uuid.uuid4()), {'linkType': 'blocks'})
    assert response.status_code == 400
    assert response.json()['error'] == 'INVALID_REQUEST'


@pytest.mark.parametrize('item_id', ['malformed', None, 'deleted'])
def test_req06_no_such_item_or_a_deleted_one_answers_404_as_the_read_does(lib, item_id):
    alice = linker()
    other = new_item()
    if item_id is None:
        item_id = str(uuid.uuid4())
    elif item_id == 'deleted':
        item_id = new_item()
        WorkItem.objects.filter(id=item_id).update(deleted_at=timezone.now())
    before = snapshot(other)
    not_found(add(alice, item_id, other), before, (other,))


def test_req06_an_open_decision_is_refused_open_decision(lib):
    alice = linker()
    decision, _ = new_decision()
    other = new_item()
    before = snapshot(decision, other)
    refused(add(alice, decision, other), before, (decision, other), 409, 'OPEN_DECISION')


def test_req06_a_closed_decision_may_be_linked(lib):
    alice = linker()
    decision, _ = new_decision(status='done', task_statuses=('done',))
    assert add(alice, decision, new_item(), 'relates-to').status_code == 200


# ---------------------------------------------------------------- REQ-07

@pytest.mark.parametrize('end', ['from', 'to'])
def test_req07_a_removal_writes_one_row_one_event_and_leaves_no_link_in_a_fresh_read(lib, end):
    alice = linker()
    blocker, waiting = new_item(status='in-progress'), new_item(status='waiting-on-dependency')
    link = link_between(blocker, waiting)
    item = blocker if end == 'from' else waiting
    rows_before = history_count(waiting)
    OutboxEvent.objects.all().delete()

    response = delete_link(alice, item, link)

    assert response.status_code == 200, response.content
    assert not WorkItemLink.objects.filter(id=link).exists()
    [written] = history_since(waiting, rows_before)
    assert (written.field, written.old_value, written.new_value, written.actor) == (
        'work_item_link', f'blocks:{blocker}', None, 'alice')
    assert len(events(RECORD_DELETED)) == 1
    assert response.json() == read_item(alice, item).json()
    assert response.json()['links'] == []
    assert [status for status, _ in rows(blocker, waiting)] == ['in-progress', 'waiting-on-dependency']


def test_req07_a_second_removal_answers_404_and_writes_nothing(lib):
    alice = linker()
    item, other = new_item(), new_item()
    link = link_between(item, other, 'relates-to')
    assert delete_link(alice, item, link).status_code == 200
    before = snapshot(item, other)
    not_found(delete_link(alice, item, link), before, (item, other))


@pytest.mark.parametrize('link_type', ['records', 'drafts'])
def test_req07_a_link_that_vertair_writes_is_refused_link_not_removable(lib, link_type):
    alice = linker()
    task, item = new_item(), new_item()
    link = link_between(task, item, link_type)
    before = snapshot(task, item)
    refused(delete_link(alice, item, link), before, (task, item), 409, 'LINK_NOT_REMOVABLE')


def test_req07_after_the_last_open_blockers_link_is_removed_the_item_may_become_ready(lib):
    alice = linker('alice', CHANGE_PERMISSION)
    blocker, item = new_item(), new_item()
    link = link_between(blocker, item)
    assert delete_link(alice, item, link).status_code == 200

    response = alice.post(f'/api/work-items/{item}/change',
                          data=json.dumps({'updatedAt': read_item(alice, item).json()['updated_at'],
                                           'assigneeAgentId': 'backend-agent', 'status': 'ready'}),
                          content_type='application/json', headers={'X-CSRFToken': csrf(alice)})

    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'ready'


def test_req07_where_core_does_not_record_the_status_the_write_gate_refuses(lib, permissive_jira):
    alice = linker()
    item, other = new_item(externalKey='TP-1'), new_item(externalKey='TP-2')
    link = link_between(item, other)
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot(item, other)

    body = refused(delete_link(alice, item, link), before, (item, other), 409,
                   write_gate.WriteGateRejectedError.code)

    assert 'Jira mode' in body['message']
    assert permissive_jira.received == []


def test_req07_both_ends_are_locked_in_one_statement_in_order_of_id_before_the_store(lib, monkeypatch):
    alice = linker()
    item, other = new_item(), new_item()
    link = link_between(other, item)
    calls = spy_lock(monkeypatch)
    seen = spy_store(monkeypatch, 'remove_link', calls)

    with CaptureQueriesContext(connection) as queries:
        assert delete_link(alice, item, link).status_code == 200

    assert [set(map(str, ids)) for ids in calls] == [{item, other}]
    assert seen == [1]
    assert 'ORDER BY "work_item"."id" ASC' in lock_of_both(queries, item, other)


def test_req07_a_link_removed_between_the_first_read_and_the_lock_answers_404_not_the_stores_error(
        lib, monkeypatch):
    alice = linker()
    item, other = new_item(), new_item()
    link = link_between(item, other)
    spy_lock(monkeypatch, before_lock=lambda: store.remove_link(link, actor='bob',
                                                                origin=write_gate.Origins.ADMIN_UI))
    counts = (WorkItemHistory.objects.count(), OutboxEvent.objects.count())

    response = delete_link(alice, item, link)

    assert response.status_code == 404, response.content
    assert response.json() == {'error': 'no such work item'}
    # Only the other request's removal is written: one history row and one event.
    assert (WorkItemHistory.objects.count(), OutboxEvent.objects.count()) == (counts[0] + 1, counts[1] + 1)
    assert history_since(other, history_count(other) - 1)[0].actor == 'bob'


# ------------------------------------------------- REQ-07: the table's rows

def test_req07_without_a_session_the_answer_is_401(lib):
    item, other = new_item(), new_item()
    link = link_between(item, other)
    before = snapshot(item, other)
    body = refused(delete_link(Client(), item, link, token=''), before, (item, other), 401)
    assert body['login'] == '/accounts/login/'


def test_req07_an_agent_token_no_library_permission_and_no_csrf_token_are_refused_403(lib):
    item, other = new_item(), new_item()
    link = link_between(item, other)
    before = snapshot(item, other)
    refused(Client().delete(f'/api/work-items/{item}/links/{link}', headers=bearer(issue(AGENT).token)),
            before, (item, other), 403)
    refused(delete_link(person('carol', permitted=False), item, link, token='any'), before, (item, other), 403)
    alice = linker()
    refused(alice.delete(f'/api/work-items/{item}/links/{link}'), before, (item, other), 403)


def test_req07_a_person_without_the_delete_permission_is_refused_may_not_change(lib):
    bob = person('bob')
    _grant('bob', CHANGE_PERMISSION, ADD_LINK_PERMISSION)
    item, other = new_item(), new_item()
    link = link_between(item, other)
    before = snapshot(item, other)
    refused(delete_link(bob, item, link), before, (item, other), 403, 'MAY_NOT_CHANGE')


@pytest.mark.parametrize('case', [
    'malformed item', 'malformed link', 'no such item', 'no such link', 'deleted item', 'link at another item',
    'other end deleted',
])
def test_req07_no_such_item_or_link_at_it_answers_404_as_the_read_does(lib, case):
    alice = linker()
    item, other, third = new_item(), new_item(), new_item()
    link = link_between(item, other)
    address, link_id = item, link
    if case == 'malformed item':
        address = 'malformed'
    elif case == 'malformed link':
        link_id = 'malformed'
    elif case == 'no such item':
        address = str(uuid.uuid4())
    elif case == 'no such link':
        link_id = str(uuid.uuid4())
    elif case == 'deleted item':
        WorkItem.objects.filter(id=item).update(deleted_at=timezone.now())
    elif case == 'link at another item':
        address = third
    elif case == 'other end deleted':
        WorkItem.objects.filter(id=other).update(deleted_at=timezone.now())
    before = snapshot(item, other, third)
    not_found(delete_link(alice, address, link_id), before, (item, other, third))


def test_req07_an_open_decision_is_refused_open_decision(lib):
    alice = linker()
    decision, _ = new_decision()
    other = new_item()
    link = link_between(other, decision, 'relates-to')
    before = snapshot(decision, other)
    refused(delete_link(alice, decision, link), before, (decision, other), 409, 'OPEN_DECISION')


@pytest.mark.parametrize('link_type', ['records', 'drafts'])
def test_req07_on_an_open_decision_a_link_that_vertair_writes_is_refused_open_decision(lib, link_type):
    """REQ-07's table: the open decision comes before the removable link
    types, so a link that fails both answers ``OPEN_DECISION``."""
    alice = linker()
    decision, [task] = new_decision()
    if link_type == 'records':
        other = task
        link = str(WorkItemLink.objects.get(from_work_item_id=task, to_work_item_id=decision,
                                            link_type='records').id)
    else:
        other = new_item()
        link = link_between(other, decision, link_type)
    before = snapshot(decision, other)
    refused(delete_link(alice, decision, link), before, (decision, other), 409, 'OPEN_DECISION')


def test_req07_a_link_of_a_closed_decision_may_be_removed(lib):
    alice = linker()
    decision, _ = new_decision(status='done', task_statuses=('done',))
    link = link_between(new_item(), decision, 'relates-to')
    assert delete_link(alice, decision, link).status_code == 200

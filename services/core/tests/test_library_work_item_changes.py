"""
Act on a Work Item REQ-03 and REQ-04: ``POST /api/work-items/<id>/change``
changes an item's status and its two assignees as the session's person,
through Core's real HTTP routes and real session middleware.

One test per row of REQ-03's table finds that the refusal writes nothing,
and one test finds that a refused status takes the assignees back, with
their history rows and their event. One test makes two real database
connections meet, to find that ``updatedAt`` is compared under the item's
lock.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.db import transaction
from django.test import Client
from django.utils import timezone

from library.work_item_changes import CHANGE_PERMISSION
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item, set_status
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_library_work_item_record import STORY_FIELDS
from workitems import project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory

__all__ = ['lib', 'committed_lib', 'permissive_jira']

AGENT_ID = 'backend-agent'
ASSIGNED = 'work_item.assigned'
STATUS_CHANGED = 'work_item.status_changed'


# ------------------------------------------------------------------ helpers

def changer(username: str = 'alice', **options) -> Client:
    """A person who may change a work item and be its User Assignee."""
    client = person(username, **options)
    app_label, codename = CHANGE_PERMISSION.split('.')
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename=codename, content_type__app_label=app_label))
    return client


def updated_at(client: Client, item_id: str) -> str:
    """The item's ``updated_at`` as the read gives it."""
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    return response.json()['updated_at']


def post_change(client: Client, item_id, body, *, token: str | None = None):
    data = body if isinstance(body, (str, bytes)) else json.dumps(body)
    return client.post(f'/api/work-items/{item_id}/change', data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def change(client: Client, item_id: str, **fields):
    """A change that carries the ``updatedAt`` the read gives now."""
    return post_change(client, item_id, {'updatedAt': updated_at(client, item_id), **fields})


def row(item_id: str) -> tuple:
    item = WorkItem.all_objects.get(id=item_id)
    return item.status, item.assignee_agent_id, item.assignee_user_id, item.updated_at


def snapshot(item_id: str) -> tuple:
    """What a change can write: the item's row, history rows and events."""
    return row(item_id), WorkItemHistory.objects.count(), OutboxEvent.objects.count()


def refused(response, before: tuple, item_id: str, status: int, error: str | None = None) -> dict:
    """The refusal's body, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert snapshot(item_id) == before
    body = response.json() if response['Content-Type'].startswith('application/json') else {}
    if error is not None:
        assert body['error'] == error
        assert body['message']
    return body


def history_since(item_id: str, count: int) -> list[WorkItemHistory]:
    """The item's history rows after its first ``count``, oldest first."""
    return list(WorkItemHistory.objects.filter(work_item_id=item_id).order_by('occurred_at', 'id'))[count:]


def events(item_id: str, event_type: str) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(work_item_id=item_id, event_type=event_type))


# ---------------------------------------------------------------- REQ-03

def test_req03_an_agent_a_person_and_ready_write_three_rows_one_assignment_and_one_status_event(lib):
    alice = changer()
    person('bob')
    item = new_item()
    rows_before = WorkItemHistory.objects.filter(work_item_id=item).count()
    OutboxEvent.objects.all().delete()

    response = change(alice, item, assigneeAgentId=AGENT_ID, assigneeUser='bob', status='ready')

    assert response.status_code == 200, response.content
    body = response.json()
    assert (body['status'], body['assignee_agent_id'], body['assignee_user']) == ('ready', AGENT_ID, 'bob')
    assert body == read_item(alice, item).json()
    written = history_since(item, rows_before)
    assert [(r.field, r.new_value) for r in written] == [
        ('assignee_agent_id', AGENT_ID), ('assignee_user', 'bob'), ('status', 'ready')]
    assert {r.actor for r in written} == {'alice'}
    assert len(events(item, ASSIGNED)) == 1
    assert len(events(item, STATUS_CHANGED)) == 1


def test_req03_a_request_that_names_only_the_status_leaves_both_assignees(lib):
    alice = changer()
    person('bob')
    item = new_item(assigneeAgentId=AGENT_ID, assigneeUser='bob')
    OutboxEvent.objects.all().delete()

    response = change(alice, item, status='ready')

    assert response.status_code == 200, response.content
    stored = WorkItem.objects.get(id=item)
    assert (stored.status, stored.assignee_agent_id, stored.assignee_user.username) == ('ready', AGENT_ID, 'bob')
    assert events(item, ASSIGNED) == []


def test_req03_the_present_agent_person_and_status_answer_200_and_write_nothing(lib):
    alice = changer()
    person('bob')
    item = new_item(assigneeAgentId=AGENT_ID, assigneeUser='bob')
    before = snapshot(item)

    response = change(alice, item, assigneeAgentId=AGENT_ID, assigneeUser='bob', status='proposed')

    assert response.status_code == 200, response.content
    assert snapshot(item) == before


def test_req03_the_present_agent_and_a_new_status_write_the_status_only(lib):
    alice = changer()
    item = new_item(assigneeAgentId=AGENT_ID)
    rows_before = WorkItemHistory.objects.filter(work_item_id=item).count()
    OutboxEvent.objects.all().delete()

    response = change(alice, item, assigneeAgentId=AGENT_ID, status='ready')

    assert response.status_code == 200, response.content
    assert [r.field for r in history_since(item, rows_before)] == ['status']
    assert events(item, ASSIGNED) == []
    assert len(events(item, STATUS_CHANGED)) == 1


def test_req03_null_clears_each_assignee_and_an_absent_key_leaves_it(lib):
    alice = changer()
    person('bob')
    item = new_item(assigneeAgentId=AGENT_ID, assigneeUser='bob')

    response = change(alice, item, assigneeAgentId=None)
    assert response.status_code == 200, response.content
    assert (response.json()['assignee_agent_id'], response.json()['assignee_user']) == (None, 'bob')

    response = change(alice, item, assigneeUser=None)
    assert response.status_code == 200, response.content
    assert (response.json()['assignee_agent_id'], response.json()['assignee_user']) == (None, None)


def test_req03_a_null_for_an_assignee_that_is_already_empty_writes_nothing(lib):
    alice = changer()
    item = new_item()
    before = snapshot(item)

    response = change(alice, item, assigneeAgentId=None, assigneeUser=None)

    assert response.status_code == 200, response.content
    assert snapshot(item) == before


def test_req03_a_story_with_an_empty_field_is_refused_at_ready_and_its_agent_is_taken_back(lib):
    """The assignment is written before the status. The store's refusal of
    the status takes it back, with its history row and its event."""
    alice = changer()
    story = new_item(type='story')
    before = snapshot(story)

    body = refused(change(alice, story, status='ready'), before, story, 409, store.ValidationError.code)
    assert 'missing required fields' in body['message']

    body = refused(change(alice, story, assigneeAgentId=AGENT_ID, status='ready'), before, story, 409,
                   store.ValidationError.code)
    assert 'missing required fields' in body['message']
    assert WorkItem.objects.get(id=story).assignee_agent_id is None
    assert events(story, ASSIGNED) == []


def test_req03_a_story_with_all_its_fields_moves_to_ready(lib):
    alice = changer()
    story = new_item(type='story', storyDetail=STORY_FIELDS)
    assert change(alice, story, status='ready').json()['status'] == 'ready'


def test_req03_an_item_whose_blocker_is_not_done_is_refused_at_ready(lib):
    alice = changer()
    blocker, item = new_item(), new_item()
    store.create_link(blocker, item, 'blocks', actor='tester')
    before = snapshot(item)

    refused(change(alice, item, assigneeAgentId=AGENT_ID, status='ready'), before, item, 409,
            store.DependencyGateError.code)


def test_req03_an_agent_the_project_does_not_install_is_refused_with_the_stores_code(lib):
    alice = changer()
    item = new_item()
    before = snapshot(item)
    refused(change(alice, item, assigneeAgentId='no-module-offers-this-agent'), before, item, 409,
            store.AssignmentRejectedError.code)


def test_req03_a_person_outside_the_assignable_group_is_refused_with_the_stores_code(lib):
    alice = changer()
    get_user_model().objects.create_user('nobody', password='unused-password')
    item = new_item()
    before = snapshot(item)
    refused(change(alice, item, assigneeUser='nobody'), before, item, 409, store.AssignmentRejectedError.code)


@pytest.mark.parametrize('fields', [
    {'status': 'ready'}, {'assigneeAgentId': AGENT_ID}, {'assigneeUser': 'alice'}, {'assigneeAgentId': None},
])
def test_req03_where_core_does_not_record_the_status_every_change_is_refused_by_the_write_gate(
        lib, permissive_jira, fields):
    alice = changer()
    # The clear needs an agent to clear; every other change names a new value.
    held = {'assigneeAgentId': AGENT_ID} if fields == {'assigneeAgentId': None} else {}
    item = new_item(externalKey='TP-1', **held)
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot(item)

    body = refused(change(alice, item, **fields), before, item, 409, write_gate.WriteGateRejectedError.code)

    assert 'Jira mode' in body['message']
    assert permissive_jira.received == []


# ------------------------------------------------- REQ-03: the table's rows

def test_req03_without_a_session_the_answer_is_401(lib):
    item = new_item()
    before = snapshot(item)
    response = post_change(Client(), item, {'updatedAt': 'x', 'status': 'ready'}, token='')
    assert refused(response, before, item, 401)['login'] == '/accounts/login/'


def test_req03_an_agent_token_no_library_permission_and_no_csrf_token_are_refused_403(lib):
    item = new_item()
    before = snapshot(item)
    data = json.dumps({'updatedAt': 'x', 'status': 'ready'})
    token = issue(AGENT).token
    refused(Client().post(f'/api/work-items/{item}/change', data=data, content_type='application/json',
                          headers=bearer(token)), before, item, 403)
    refused(post_change(person('carol', permitted=False), item, data, token='any'), before, item, 403)
    alice = changer()
    refused(alice.post(f'/api/work-items/{item}/change', data=data, content_type='application/json'),
            before, item, 403)


def test_req03_a_person_without_the_change_permission_is_refused_may_not_change(lib):
    bob = person('bob')
    item = new_item()
    before = snapshot(item)
    refused(change(bob, item, status='ready'), before, item, 403, 'MAY_NOT_CHANGE')


def test_req03_the_permission_is_checked_before_the_body(lib):
    bob = person('bob')
    item = new_item()
    before = snapshot(item)
    refused(post_change(bob, item, '[]'), before, item, 403, 'MAY_NOT_CHANGE')


@pytest.mark.parametrize('data', [
    'not json',
    '[]',
    '"a text"',
    {'status': 'ready'},
    {'updatedAt': '{now}'},
    {'updatedAt': '{now}', 'status': 'ready', 'actor': 'mallory'},
    {'updatedAt': '{now}', 'status': ''},
    {'updatedAt': '{now}', 'status': None},
    {'updatedAt': '{now}', 'status': 3},
    {'updatedAt': '{now}', 'assigneeAgentId': ''},
    {'updatedAt': '{now}', 'assigneeAgentId': True},
    {'updatedAt': '{now}', 'assigneeUser': ''},
    {'updatedAt': '{now}', 'assigneeUser': ['bob']},
    {'updatedAt': None, 'status': 'ready'},
    {'updatedAt': '', 'status': 'ready'},
    {'updatedAt': '{now}', 'status': 'ready\u0000'},
    {'updatedAt': '{now}', 'assigneeUser': 'bob\ud800'},
])
def test_req03_a_malformed_body_is_refused_invalid_request(lib, data):
    alice = changer()
    item = new_item()
    if isinstance(data, dict):
        now = updated_at(alice, item)
        data = {key: (now if value == '{now}' else value) for key, value in data.items()}
    before = snapshot(item)
    refused(post_change(alice, item, data), before, item, 400, 'INVALID_REQUEST')


def test_req03_the_body_is_checked_before_the_item(lib):
    alice = changer()
    response = post_change(alice, str(uuid.uuid4()), {'updatedAt': 'x'})
    assert response.status_code == 400
    assert response.json()['error'] == 'INVALID_REQUEST'


@pytest.mark.parametrize('item_id', ['malformed', None, 'deleted'])
def test_req03_no_such_item_or_a_deleted_one_answers_404_as_the_read_does(lib, item_id):
    alice = changer()
    if item_id is None:
        item_id = str(uuid.uuid4())
    elif item_id == 'deleted':
        item_id = new_item()
        WorkItem.objects.filter(id=item_id).update(deleted_at=timezone.now())
    counts = (WorkItemHistory.objects.count(), OutboxEvent.objects.count())

    response = post_change(alice, item_id, {'updatedAt': 'x', 'status': 'ready'})

    assert response.status_code == 404
    assert response.json() == {'error': 'no such work item'}
    assert (WorkItemHistory.objects.count(), OutboxEvent.objects.count()) == counts


def test_req03_an_open_decision_is_refused_open_decision(lib):
    alice = changer()
    decision, _ = new_decision()
    before = snapshot(decision)
    refused(post_change(alice, decision, {'updatedAt': 'not the present value', 'status': 'in-progress'}),
            before, decision, 409, 'OPEN_DECISION')


def test_req03_a_closed_decision_may_be_changed(lib):
    alice = changer()
    decision, _ = new_decision(status='done', task_statuses=('done',))
    assert change(alice, decision, assigneeAgentId=AGENT_ID).status_code == 200


@pytest.mark.parametrize('item_type, status', [
    ('story', 'done'), ('release', 'ready'), ('task', 'no-such-status'),
])
def test_req03_a_status_that_choices_leaves_out_is_refused_status_not_offered(lib, item_type, status):
    alice = changer()
    item = new_item(type=item_type)
    before = snapshot(item)
    refused(change(alice, item, status=status, assigneeAgentId=AGENT_ID), before, item, 409,
            'STATUS_NOT_OFFERED')


def test_req03_a_status_left_out_by_choices_but_equal_to_the_present_one_is_not_refused(lib):
    alice = changer()
    release = new_item(type='release')
    before = snapshot(release)
    response = change(alice, release, status='proposed')
    assert response.status_code == 200, response.content
    assert snapshot(release) == before


def test_req03_an_old_updated_at_is_refused_item_changed_before_a_status_that_is_not_offered(lib):
    """REQ-03's table: the ``updatedAt`` comparison comes before the offered
    statuses, so a request that fails both answers ``ITEM_CHANGED``."""
    alice = changer()
    person('bob')
    item = new_item()
    read = updated_at(alice, item)
    assert change(alice, item, assigneeUser='bob').status_code == 200
    before = snapshot(item)

    refused(post_change(alice, item, {'updatedAt': read, 'status': 'no-such-status'}), before, item, 409,
            'ITEM_CHANGED')


# ---------------------------------------------------------------- REQ-04

def test_req04_of_two_requests_with_the_same_updated_at_the_second_is_refused_item_changed(lib):
    alice = changer()
    person('bob')
    item = new_item()
    read = updated_at(alice, item)

    first = post_change(alice, item, {'updatedAt': read, 'assigneeUser': 'bob'})
    assert first.status_code == 200, first.content
    before = snapshot(item)
    refused(post_change(alice, item, {'updatedAt': read, 'status': 'ready'}), before, item, 409, 'ITEM_CHANGED')
    stored = WorkItem.objects.get(id=item)
    assert (stored.status, stored.assignee_user.username) == ('proposed', 'bob')


def test_req04_the_text_the_read_gives_is_accepted_and_any_other_text_is_a_difference(lib):
    alice = changer()
    item = new_item()
    read = updated_at(alice, item)
    assert read.endswith('+00:00')
    before = snapshot(item)
    for other in (read.replace('+00:00', 'Z'), read[:-6], read + ' '):
        refused(post_change(alice, item, {'updatedAt': other, 'status': 'ready'}), before, item, 409,
                'ITEM_CHANGED')
    assert post_change(alice, item, {'updatedAt': read, 'status': 'ready'}).status_code == 200


def test_req04_a_comment_or_a_link_added_after_the_read_does_not_cause_the_refusal(lib):
    alice = changer()
    item = new_item()
    read = updated_at(alice, item)
    store.append_comment(item, 'bob', 'a comment', origin=write_gate.Origins.ADMIN_UI)
    store.create_link(item, new_item(), 'relates-to', actor='tester')

    response = post_change(alice, item, {'updatedAt': read, 'status': 'ready'})

    assert response.status_code == 200, response.content


def test_req04_updated_at_is_compared_under_the_items_lock_so_a_change_committed_while_waiting_refuses(
        committed_lib):
    """Two real connections. This test's transaction changes the item and
    holds its row; the request, sent with the ``updatedAt`` read before that
    change, must wait for the row and then compare against the committed
    change. A route that compares before it locks, or that takes no lock,
    sees the old ``updated_at``, writes the assignee and answers 200."""
    alice = changer()
    person('bob')
    token = csrf(alice)
    item = new_item()
    read = updated_at(alice, item)

    with transaction.atomic():
        set_status(item, 'ready')
        thread, outcome = in_thread(
            lambda: post_change(alice, item, {'updatedAt': read, 'assigneeUser': 'bob'}, token=token))
        wait_for_a_blocked_backend()
        assert outcome == {}
    before = snapshot(item)

    refused(finish(thread, outcome), before, item, 409, 'ITEM_CHANGED')
    stored = WorkItem.objects.get(id=item)
    assert (stored.status, stored.assignee_user_id) == ('ready', None)

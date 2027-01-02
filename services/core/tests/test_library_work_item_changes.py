"""
Act on a Work Item REQ-03 and REQ-04: ``POST /api/work-items/<id>/change``
changes an item's status and its two assignees as the session's person,
through Core's real HTTP routes and real session middleware.

Complete and File a Work Item REQ-01 to REQ-04 and the Core half of REQ-05:
the same route writes a story's fields and the declared lists, through
``store.edit_work_item_fields``.

Features View REQ-01: the same route sets, changes and removes a story's
feature, through ``store.set_story_feature``, and refuses a document that
may not be chosen with ``FEATURE_NOT_OFFERED``.

One test per row of REQ-03's table finds that the refusal writes nothing,
and one test finds that a refused status takes the assignees back, with
their history rows and their event. One test makes two real database
connections meet, to find that ``updatedAt`` is compared under the item's
lock.
"""

from __future__ import annotations

import dataclasses
import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.db import transaction
from django.test import Client
from django.utils import timezone

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SOURCE_UPLOAD, Artifact
from library.work_item_changes import CHANGE_PERMISSION
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item, set_status
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_library_work_item_record import STORY_FIELDS
from tests.test_story_feature import document, feature_rows, linked, recorded_events, replaced
from workitems import moves, project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemStoryDetail

__all__ = ['lib', 'committed_lib', 'permissive_jira']

AGENT_ID = 'backend-agent'
ASSIGNED = 'work_item.assigned'
STATUS_CHANGED = 'work_item.status_changed'
UPDATED = 'work_item.updated'
# The five editable story fields, filled, in the request's keys.
FILLED = {key: STORY_FIELDS[key] for key in ('behavior', 'acceptanceCriteria', 'constraints', 'edgeCases',
                                             'outOfScope')}


# ------------------------------------------------------------------ helpers

@pytest.fixture
def own_library(lib):
    """The library repository named after the test project, the one project
    of the registry, so that a document of ``document()`` belongs to the
    project by its answer (Shared Library REQ-02) and a story of the project
    may take it (REQ-11)."""
    import_into(lib, PROJECT, {'README.md': b'# The test project\n'})
    return lib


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
    person('bob')
    response = change(alice, decision, assigneeUser='bob')
    assert response.status_code == 200, response.content
    assert row(decision)[2] is not None


def test_a_closed_decision_takes_no_agent(lib):
    """Decision and approval types, REQ-10: a decision is a person's work."""
    alice = changer()
    decision, _ = new_decision(status='done', task_statuses=('done',))
    before = snapshot(decision)
    body = refused(change(alice, decision, assigneeAgentId=AGENT_ID), before, decision, 409)
    assert 'takes no agent' in body['message']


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


def test_req03_a_status_no_row_of_a_person_leads_to_is_refused_status_not_offered(lib, monkeypatch):
    """Work-item paths REQ-09: the route checks the same list the window
    gives. With ``hand-task`` narrowed to ``ready``, a task at ``failed`` may
    go to ``ready`` only, so ``assigned`` is refused."""
    monkeypatch.setattr(moves, 'MOVES', tuple(dataclasses.replace(move, to='ready') if move.id == 'hand-task'
                                              else move for move in moves.MOVES))
    alice = changer()
    item = new_item()
    WorkItem.all_objects.filter(id=item).update(status='failed')
    before = snapshot(item)
    refused(change(alice, item, status='assigned'), before, item, 409, 'STATUS_NOT_OFFERED')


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


# ------------------------------------------- Complete and File: the helpers

def stored_fields(item_id: str) -> tuple:
    """What an edit can write: the declared lists and the story detail."""
    item = WorkItem.all_objects.get(id=item_id)
    detail = WorkItemStoryDetail.objects.filter(work_item_id=item_id).first()
    columns = None if detail is None else (detail.behavior, detail.acceptance_criteria, detail.constraints,
                                           detail.edge_cases, detail.out_of_scope)
    return item.writes_files, item.writes_services, columns


def edit_snapshot(item_id: str) -> tuple:
    return snapshot(item_id), stored_fields(item_id)


def edit_refused(response, before: tuple, item_id: str, status: int, error: str) -> dict:
    assert response.status_code == status, response.content
    assert edit_snapshot(item_id) == before
    body = response.json()
    assert body['error'] == error
    assert body['message']
    return body


# ---------------------------------------------------- Complete and File REQ-01

def test_cfw_req01_one_story_field_is_written_and_the_others_stay(lib):
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'constraints': ''})

    response = change(alice, story, story={'constraints': 'No new table.'})

    assert response.status_code == 200, response.content
    assert stored_fields(story)[2] == tuple(FILLED.values())
    assert response.json() == read_item(alice, story).json()


def test_cfw_req01_the_files_only_are_written(lib):
    alice = changer()
    item = new_item(writesFiles=['a/one.py'], writesServices=['core'])

    response = change(alice, item, writesFiles=['a/two.py', 'b/'])

    assert response.status_code == 200, response.content
    assert stored_fields(item) == (['a/two.py', 'b/'], ['core'], None)


def test_cfw_req01_an_empty_list_clears_the_field(lib):
    alice = changer()
    item = new_item(writesFiles=['a/one.py'])
    assert change(alice, item, writesFiles=[]).status_code == 200
    assert stored_fields(item)[0] is None


def test_cfw_req01_the_last_blanks_and_ready_are_written_together(lib):
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'edgeCases': '', 'outOfScope': ''})

    response = change(alice, story, story={'edgeCases': 'An empty list.', 'outOfScope': 'Everything else.'},
                      status='ready')

    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'ready'
    assert stored_fields(story)[2] == tuple(FILLED.values())


def test_cfw_req01_one_blank_left_refuses_ready_and_writes_nothing(lib):
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'edgeCases': '', 'outOfScope': ''})
    before = edit_snapshot(story)

    body = edit_refused(change(alice, story, story={'edgeCases': 'An empty list.'}, status='ready'), before,
                        story, 409, store.ValidationError.code)

    assert 'outOfScope' in body['message']


@pytest.mark.parametrize('fields', [
    {'story': 'a text'},
    {'story': {}},
    {'story': {'behavior': 3}},
    {'story': {'behavior': None}},
    {'story': {'valueHypothesis': 'People save time.'}},
    {'story': {'behavior': 'x\u0000'}},
    {'writesFiles': 'a/one.py'},
    {'writesFiles': ['']},
    {'writesFiles': ['  ']},
    {'writesFiles': [3]},
    {'writesFiles': None},
    {'writesServices': ['core', None]},
    {'writesServices': ['core\ud800']},
])
def test_cfw_req01_each_malformed_value_is_refused_invalid_request(lib, fields):
    alice = changer()
    story = new_item(type='story', storyDetail=FILLED, writesFiles=['a/'])
    before = edit_snapshot(story)
    edit_refused(change(alice, story, **fields), before, story, 400, 'INVALID_REQUEST')


def test_cfw_req01_a_person_without_the_change_permission_is_refused(lib):
    bob = person('bob')
    story = new_item(type='story')
    before = edit_snapshot(story)
    edit_refused(change(bob, story, story={'behavior': 'It does one thing.'}, writesFiles=['a/']), before, story,
                 403, 'MAY_NOT_CHANGE')


def test_cfw_req01_story_fields_for_a_task_are_refused_after_item_changed(lib):
    """The type check needs the item, so it comes after ``ITEM_CHANGED`` and
    before ``STATUS_NOT_OFFERED``."""
    alice = changer()
    person('bob')
    task = new_item()
    read = updated_at(alice, task)
    assert change(alice, task, assigneeUser='bob').status_code == 200
    before = edit_snapshot(task)

    edit_refused(post_change(alice, task, {'updatedAt': read, 'story': {'behavior': 'x'}}), before, task, 409,
                 'ITEM_CHANGED')
    edit_refused(change(alice, task, story={'behavior': 'x'}, status='no-such-status'), before, task, 400,
                 'INVALID_REQUEST')


# ---------------------------------------------------- Complete and File REQ-02

def test_cfw_req02_three_changed_fields_write_three_rows_and_one_event(lib):
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'behavior': ''}, writesFiles=['a/'])
    rows_before = WorkItemHistory.objects.filter(work_item_id=story).count()
    OutboxEvent.objects.all().delete()

    response = change(alice, story, story={'behavior': 'It does one thing.', 'constraints': FILLED['constraints']},
                      writesFiles=['b/', 'c/one.py'], writesServices=['core'])

    assert response.status_code == 200, response.content
    written = history_since(story, rows_before)
    assert [(r.field, r.old_value, r.new_value) for r in written] == [
        ('behavior', '', 'It does one thing.'), ('writes_files', 'a/', 'b/\nc/one.py'),
        ('writes_services', None, 'core')]
    assert {r.actor for r in written} == {'alice'}
    [event] = events(story, UPDATED)
    assert event.payload == {'id': story, 'changed': ['behavior', 'writes_files', 'writes_services']}


def test_cfw_req02_equal_values_write_nothing_and_updated_at_stays(lib):
    alice = changer()
    story = new_item(type='story', storyDetail=FILLED, writesFiles=['a/'])
    task = new_item()
    for item, fields in ((story, {'story': {'behavior': FILLED['behavior']}, 'writesFiles': ['a/']}),
                         (task, {'writesFiles': [], 'writesServices': []})):
        before = edit_snapshot(item)
        response = change(alice, item, **fields)
        assert response.status_code == 200, response.content
        assert edit_snapshot(item) == before


def test_cfw_req02_empty_texts_for_a_story_without_detail_create_no_detail(lib):
    alice = changer()
    story = new_item(type='story')
    before = edit_snapshot(story)
    assert change(alice, story, story={'behavior': '', 'outOfScope': ''}).status_code == 200
    assert edit_snapshot(story) == before


def test_cfw_req02_a_story_without_detail_gets_one_with_the_other_fields_empty(lib):
    alice = changer()
    story = new_item(type='story')
    rows_before = WorkItemHistory.objects.filter(work_item_id=story).count()

    assert change(alice, story, story={'constraints': 'No new table.'}).status_code == 200

    assert stored_fields(story)[2] == ('', '', 'No new table.', '', '')
    assert [(r.field, r.old_value, r.new_value) for r in history_since(story, rows_before)] == [
        ('constraints', None, 'No new table.')]


def test_cfw_req02_a_cleared_list_is_null_in_the_history(lib):
    alice = changer()
    item = new_item(writesFiles=['a/', 'b/'])
    rows_before = WorkItemHistory.objects.filter(work_item_id=item).count()

    assert change(alice, item, writesFiles=[]).status_code == 200

    assert [(r.field, r.old_value, r.new_value) for r in history_since(item, rows_before)] == [
        ('writes_files', 'a/\nb/', None)]


def test_cfw_req02_a_project_kept_by_an_outside_tracker_is_refused_by_the_write_gate(lib, permissive_jira):
    alice = changer()
    story = new_item(type='story', externalKey='TP-1')
    project_config.set_mode(PROJECT, 'jira')
    before = edit_snapshot(story)

    edit_refused(change(alice, story, story={'behavior': 'x'}), before, story, 409,
                 write_gate.WriteGateRejectedError.code)
    edit_refused(change(alice, story, writesFiles=['a/']), before, story, 409, write_gate.WriteGateRejectedError.code)
    assert permissive_jira.received == []


# ---------------------------------------------------- Complete and File REQ-03

@pytest.mark.parametrize('status', ['done', 'cancelled', 'shipped', 'dropped'])
def test_cfw_req03_an_item_at_done_cancelled_or_a_custom_done_or_cancelled_status_is_refused(lib, status):
    alice = changer()
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'dropped', 'cancelled')
    task = new_item(status=status, writesFiles=['a/'])
    before = edit_snapshot(task)

    edit_refused(change(alice, task, writesFiles=['b/']), before, task, 409, store.ValidationError.code)
    # The refusal comes first: equal values are refused too.
    edit_refused(change(alice, task, writesFiles=['a/']), before, task, 409, store.ValidationError.code)


def test_cfw_req03_blanking_constraints_is_refused_at_in_progress_and_accepted_at_proposed(lib):
    alice = changer()
    started = new_item(type='story', status='in-progress', storyDetail=FILLED)
    before = edit_snapshot(started)
    body = edit_refused(change(alice, started, story={'constraints': ''}), before, started, 409,
                        store.ValidationError.code)
    assert 'constraints' in body['message']
    # Spaces alone are blank too, and refused in the same way.
    body = edit_refused(change(alice, started, story={'constraints': '  '}), before, started, 409,
                        store.ValidationError.code)
    assert 'constraints' in body['message']
    # The status is judged before the request: setting proposed with it does not help.
    edit_refused(change(alice, started, story={'constraints': ''}, status='proposed'), before, started, 409,
                 store.ValidationError.code)

    proposed = new_item(type='story', storyDetail=FILLED)
    assert change(alice, proposed, story={'constraints': ''}).status_code == 200
    assert stored_fields(proposed)[2][2] == ''


def test_cfw_req03_an_in_review_story_with_two_blanks_takes_one_fill(lib):
    """A story written before the store checked its fields can stand at
    ``in-review`` with blanks. Filling one of two is accepted, so a person
    can complete it field by field."""
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'edgeCases': '', 'outOfScope': ''})
    WorkItem.objects.filter(id=story).update(status='in-review')

    response = change(alice, story, story={'edgeCases': 'An empty list.'})

    assert response.status_code == 200, response.content
    assert stored_fields(story)[2] == (*tuple(FILLED.values())[:4], '')
    assert response.json()['status'] == 'in-review'


# ---------------------------------------------------- Complete and File REQ-04

def test_cfw_req04_the_second_of_two_edits_is_refused_then_succeeds_after_a_new_read(lib):
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'behavior': ''})
    read = updated_at(alice, story)

    first = post_change(alice, story, {'updatedAt': read, 'story': {'behavior': 'It does one thing.'}})
    assert first.status_code == 200, first.content
    assert first.json()['updated_at'] != read
    before = edit_snapshot(story)

    edit_refused(post_change(alice, story, {'updatedAt': read, 'writesFiles': ['a/']}), before, story, 409,
                 'ITEM_CHANGED')

    again = change(alice, story, writesFiles=['a/'])
    assert again.status_code == 200, again.content
    assert stored_fields(story)[0] == ['a/']


# ------------------------------------------- Complete and File REQ-05, Core

def test_cfw_req05_an_edit_leaves_the_status_and_both_assignees(lib):
    alice = changer()
    person('bob')
    story = new_item(type='story', status='in-progress', storyDetail=FILLED, assigneeAgentId=AGENT_ID,
                     assigneeUser='bob', writesFiles=['a/'])
    OutboxEvent.objects.all().delete()

    response = change(alice, story, story={'behavior': 'It does two things.'}, writesFiles=['b/'])

    assert response.status_code == 200, response.content
    stored = WorkItem.objects.get(id=story)
    assert (stored.status, stored.assignee_agent_id, stored.assignee_user.username) == (
        'in-progress', AGENT_ID, 'bob')
    assert events(story, ASSIGNED) == [] and events(story, STATUS_CHANGED) == []
    assert len(events(story, UPDATED)) == 1


# ------------------------------------------------------ Features View REQ-01

def feature_snapshot(item_id: str) -> tuple:
    """What a change can write, and the story's feature link."""
    return edit_snapshot(item_id), linked(item_id)


def feature_refused(response, before: tuple, item_id: str, status: int, error: str) -> dict:
    assert response.status_code == status, response.content
    assert feature_snapshot(item_id) == before
    body = response.json()
    assert body['error'] == error
    assert body['message']
    return body


def test_fv_req01_set_change_and_remove_each_write_the_link_one_row_and_one_event(own_library):
    alice = changer()
    story = new_item(type='story')
    first, second = document('features/one.md'), document('features/two.md')
    OutboxEvent.objects.all().delete()

    for value, old in ((str(first.id), None), (str(second.id), str(first.id)), (None, str(second.id))):
        rows, sent = len(feature_rows(story)), len(events(story, UPDATED))

        response = change(alice, story, feature=value)

        assert response.status_code == 200, response.content
        assert linked(story) == (None if value is None else (value, ''))
        assert feature_rows(story)[rows:] == [(old, value, 'alice')]
        [event] = events(story, UPDATED)[sent:]
        assert event.payload['changed'] == ['feature']
        assert response.json() == read_item(alice, story).json()
        assert response.json()['feature'] == (None if value is None else {
            'id': value, 'name': f'{PROJECT}/features/{"one" if value == str(first.id) else "two"}.md'})
    assert recorded_events(story) == []


@pytest.mark.parametrize('reason', ['missing', 'prd', 'untyped', 'other project', 'not in the library',
                                    'replaced'])
def test_fv_req01_each_reason_is_refused_feature_not_offered_and_nothing_is_written(own_library, reason):
    alice = changer()
    story = new_item(type='story')
    chosen = {
        'missing': lambda: str(uuid.uuid4()),
        'prd': lambda: str(document('PRD.md', PRD_TYPE).id),
        'untyped': lambda: str(document('notes.md', None).id),
        'other project': lambda: str(document(repository='other-project').id),
        'not in the library': lambda: str(Artifact.objects.create(
            file=f'{uuid.uuid4()}', original_filename='spec.md', uploaded_by='tester',
            document_type_id=FEATURE_TYPE, source=SOURCE_UPLOAD).id),
        'replaced': lambda: str(replaced(document()).id),
    }[reason]()
    before = feature_snapshot(story)

    feature_refused(change(alice, story, feature=chosen), before, story, 409, 'FEATURE_NOT_OFFERED')


def test_fv_req01_the_linked_document_is_never_refused_and_a_repeat_keeps_the_requirement(lib):
    """A replaced document the story already links, sent again with a
    status, writes the status only and keeps ``REQ-03``."""
    alice = changer()
    story = new_item(type='story', storyDetail=FILLED)
    spec = replaced(document())
    store.record_specification_link(story, spec.id, 'REQ-03', actor='tester')
    rows = WorkItemHistory.objects.filter(work_item_id=story).count()

    response = change(alice, story, feature=str(spec.id).upper(), status='ready')

    assert response.status_code == 200, response.content
    assert linked(story) == (str(spec.id), 'REQ-03')
    assert feature_rows(story) == []
    assert WorkItem.objects.get(id=story).status == 'ready'
    assert 'feature' not in {r.field for r in history_since(story, rows)}


def test_fv_req01_the_same_feature_alone_writes_nothing(lib):
    alice = changer()
    story = new_item(type='story')
    spec = document()
    store.record_specification_link(story, spec.id, 'REQ-03', actor='tester')
    before = feature_snapshot(story)

    response = change(alice, story, feature=str(spec.id))

    assert response.status_code == 200, response.content
    assert feature_snapshot(story) == before
    assert linked(story) == (str(spec.id), 'REQ-03')


def test_fv_req01_a_stale_updated_at_is_refused_item_changed(lib):
    alice = changer()
    person('bob')
    story = new_item(type='story')
    read = updated_at(alice, story)
    assert change(alice, story, assigneeUser='bob').status_code == 200
    before = feature_snapshot(story)

    feature_refused(post_change(alice, story, {'updatedAt': read, 'feature': str(document().id)}), before, story,
                    409, 'ITEM_CHANGED')


def test_fv_req01_a_person_without_the_change_permission_is_refused_403(lib):
    bob = person('bob')
    story = new_item(type='story')
    before = feature_snapshot(story)

    feature_refused(change(bob, story, feature=str(document().id)), before, story, 403, 'MAY_NOT_CHANGE')


def test_fv_req01_an_open_decision_is_refused_open_decision(lib):
    alice = changer()
    decision, _ = new_decision()
    before = feature_snapshot(decision)

    feature_refused(change(alice, decision, feature=str(document().id)), before, decision, 409, 'OPEN_DECISION')


def test_fv_req01_a_valid_status_with_a_refused_feature_writes_neither(own_library):
    alice = changer()
    story = new_item(type='story', storyDetail=FILLED)
    before = feature_snapshot(story)

    feature_refused(change(alice, story, status='ready', assigneeAgentId=AGENT_ID,
                           feature=str(document(repository='other-project').id)),
                    before, story, 409, 'FEATURE_NOT_OFFERED')
    assert WorkItem.objects.get(id=story).status == 'proposed'


def test_fv_req01_a_status_not_offered_is_refused_before_the_feature(lib):
    alice = changer()
    story = new_item(type='story')
    before = feature_snapshot(story)

    feature_refused(change(alice, story, status='done', feature=str(uuid.uuid4())), before, story, 409,
                    'STATUS_NOT_OFFERED')


def test_fv_req01_a_refusal_of_the_store_after_the_feature_takes_the_feature_back(own_library):
    """The parts are written in one transaction: the feature, then a move to
    ``ready`` that the store refuses for a blank field."""
    alice = changer()
    story = new_item(type='story', storyDetail={**FILLED, 'edgeCases': ''})
    before = feature_snapshot(story)

    feature_refused(change(alice, story, feature=str(document().id), status='ready'), before, story, 409,
                    store.ValidationError.code)


@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_fv_req01_a_finished_story_takes_a_feature_keeps_its_status_and_creates_no_item(own_library, status):
    alice = changer()
    story = new_item(type='story', status=status, storyDetail=FILLED)
    spec = document()
    items = WorkItem.all_objects.count()

    response = change(alice, story, feature=str(spec.id))

    assert response.status_code == 200, response.content
    assert linked(story) == (str(spec.id), '')
    assert WorkItem.objects.get(id=story).status == status
    assert WorkItem.all_objects.count() == items
    assert events(story, STATUS_CHANGED) == []


@pytest.mark.parametrize('value', ['', 'not-an-id', 3, True, ['a'], {'id': 'x'}])
def test_fv_req01_a_value_that_is_neither_null_nor_an_id_is_refused_invalid_request(lib, value):
    alice = changer()
    story = new_item(type='story')
    before = feature_snapshot(story)

    feature_refused(change(alice, story, feature=value), before, story, 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('value', ['{id}', None])
def test_fv_req01_a_feature_on_a_task_is_refused_invalid_request_after_item_changed(lib, value):
    alice = changer()
    person('bob')
    task = new_item()
    value = str(document().id) if value == '{id}' else value
    read = updated_at(alice, task)
    assert change(alice, task, assigneeUser='bob').status_code == 200
    before = feature_snapshot(task)

    feature_refused(post_change(alice, task, {'updatedAt': read, 'feature': value}), before, task, 409,
                    'ITEM_CHANGED')
    feature_refused(change(alice, task, feature=value), before, task, 400, 'INVALID_REQUEST')


def test_fv_req01_a_request_without_a_change_names_feature_among_the_fields(lib):
    alice = changer()
    story = new_item(type='story')
    before = feature_snapshot(story)

    body = feature_refused(post_change(alice, story, {'updatedAt': updated_at(alice, story)}), before, story, 400,
                           'INVALID_REQUEST')
    assert 'feature' in body['message']


def test_fv_req01_a_link_to_a_prd_is_replaced_by_a_feature_and_removed_by_null(own_library):
    alice = changer()
    first, second = new_item(type='story'), new_item(type='story')
    prd = document('PRD.md', PRD_TYPE)
    spec = document()
    for story in (first, second):
        store.record_specification_link(story, prd.id, 'REQ-01', actor='tester')
    assert read_item(alice, first).json()['feature'] is None

    assert change(alice, first, feature=str(spec.id)).status_code == 200
    assert change(alice, second, feature=None).status_code == 200

    assert linked(first) == (str(spec.id), '')
    assert feature_rows(first) == [(str(prd.id), str(spec.id), 'alice')]
    assert linked(second) is None
    assert feature_rows(second) == [(str(prd.id), None, 'alice')]


def test_fv_req01_a_project_kept_by_an_outside_tracker_is_refused_by_the_write_gate(own_library, permissive_jira):
    alice = changer()
    story = new_item(type='story', externalKey='TP-1')
    spec = document()
    project_config.set_mode(PROJECT, 'jira')
    before = feature_snapshot(story)

    feature_refused(change(alice, story, feature=str(spec.id)), before, story, 409,
                    write_gate.WriteGateRejectedError.code)
    assert permissive_jira.received == []

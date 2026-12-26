"""
Decision Affects REQ-06 (Core's half) and Core's rows of REQ-07:
``POST /api/decisions/<id>/done`` through Core's real HTTP routes, session
middleware and CSRF check, against the real write gate and, for the tests of
two closes at once, two real database connections.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.db import transaction
from django.test import Client

from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_decision_answer import answer
from tests.test_library_decisions import read_decision, record_answer
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, set_status, status_of
from tests.test_library_work_item_comment import WAIT_S, finish, in_thread, row_is_locked, wait_for_a_blocked_backend
from workitems import project_config, store
from workitems.models import DecisionWorkItem, OutboxEvent, WorkItem, WorkItemHistory

__all__ = ['lib', 'committed_lib', 'permissive_jira']


def close(client: Client, decision_id: str, body=None, *, token: str | None = None):
    body = {} if body is None else body
    return client.post(f'/api/decisions/{decision_id}/done',
                       data=body if isinstance(body, bytes) else json.dumps(body), content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def snapshot() -> tuple:
    """Every item's status, every history row and every event: what a
    refusal must leave as it found it."""
    return (sorted(WorkItem.all_objects.values_list('id', 'status', 'updated_at')),
            sorted(WorkItemHistory.objects.values_list('id', flat=True)),
            sorted(OutboxEvent.objects.values_list('id', flat=True)))


def refused(response, status: int, error: str, before: tuple) -> str:
    """The refusal's message, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    assert snapshot() == before
    return response.json()['message']


def done_rows(decision_id: str) -> list[tuple]:
    """The decision's status rows that move it to ``done``: the status it
    left, and who moved it."""
    return list(WorkItemHistory.objects.filter(work_item_id=decision_id, field='status', new_value='done')
                .values_list('old_value', 'actor'))


def answered(**options) -> tuple[Client, str, list[str]]:
    """Alice's client, and a decision she answered with option 2."""
    alice = person()
    decision, tasks = new_decision(**options)
    assert answer(alice, decision, {'option': 2}).status_code == 200
    return alice, decision, tasks


# ------------------------------------------------------------ REQ-06: rows

def test_req06_an_answered_decision_is_closed_by_its_assignee_with_one_status_row(lib):
    alice, decision, [task] = answered()

    response = close(alice, decision)

    assert response.status_code == 200, response.content
    assert status_of(decision) == 'done'
    assert done_rows(decision) == [('ready', 'alice')]
    body = response.json()
    assert body == read_decision(alice, decision)
    assert body['status'] == 'done'
    # The close comes before the record: the answer stays the card's.
    assert (body['outcome'], body['answer']['body'], body['record']) == ('answer-taken', '2', None)
    assert status_of(task) == 'ready'


@pytest.mark.parametrize('body', [
    b'', b'not json', b'[]', b'2', b'null', b'"x"', b'\xff',
    {'actor': 'alice'}, {'status': 'done'}, {'unknown': None},
])
def test_req06_a_body_that_holds_a_key_or_is_not_an_object_answers_400(lib, body):
    alice, decision, _ = answered()
    before = snapshot()
    refused(close(alice, decision, body), 400, 'INVALID_REQUEST', before)
    assert status_of(decision) == 'ready'


def test_req06_a_missing_item_a_story_and_an_item_without_a_record_task_answer_404(lib):
    alice = person()
    story = new_item(type='story', assigneeUser='alice')
    plain = new_item(status='ready', assigneeUser='alice')
    before = snapshot()
    for item_id in (str(uuid.uuid4()), story, plain):
        refused(close(alice, item_id), 404, 'NOT_A_DECISION', before)


def test_req06_another_person_answers_403(lib):
    _alice, decision, _ = answered()
    bob = person('bob')
    before = snapshot()
    assert 'alice' in refused(close(bob, decision), 403, 'NOT_THE_ASSIGNEE', before)
    assert status_of(decision) == 'ready'


@pytest.mark.parametrize('status', ['done', 'cancelled', 'failed', 'settled'])
def test_req06_a_closed_decision_answers_200_and_nothing_is_written(lib, status):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'settled', 'done')
    decision, _ = new_decision(status=status, task_statuses=('done',))
    before = snapshot()

    response = close(alice, decision)

    assert response.status_code == 200, response.content
    assert response.json() == read_decision(alice, decision)
    assert snapshot() == before
    assert status_of(decision) == status


def test_req06_a_closed_decision_answers_200_before_the_answer_and_gate_checks(lib, permissive_jira):
    alice = person()
    decision, _ = new_decision(status='cancelled')
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot()
    assert close(alice, decision).status_code == 200
    assert snapshot() == before
    assert permissive_jira.received == []


def test_req06_a_decision_with_no_answer_and_no_record_answers_409(lib):
    alice = person()
    decision, [task] = new_decision()
    before = snapshot()
    refused(close(alice, decision), 409, 'NOT_ANSWERED_YET', before)
    assert (status_of(decision), status_of(task)) == ('ready', 'proposed')


def test_req06_a_project_whose_gate_does_not_record_is_refused_with_its_reason(lib, permissive_jira):
    alice, decision, _ = answered()
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot()
    assert 'Jira mode' in refused(close(alice, decision), 409, 'WRITE_GATE_REJECTED', before)
    assert permissive_jira.received == []
    assert status_of(decision) == 'ready'


def test_req06_the_checks_are_made_in_the_order_of_the_table(lib, permissive_jira):
    """Each step repairs the refusal the step before it met, on a decision
    that fails every check at once."""
    alice, bob = person(), person('bob')
    story = new_item(type='story')
    decision, _ = new_decision()
    project_config.set_mode(PROJECT, 'jira')
    before = snapshot()
    refused(close(bob, story, {'x': 1}), 400, 'INVALID_REQUEST', before)
    refused(close(bob, story), 404, 'NOT_A_DECISION', before)
    refused(close(bob, decision), 403, 'NOT_THE_ASSIGNEE', before)
    refused(close(alice, decision), 409, 'NOT_ANSWERED_YET', before)
    record_answer(decision)
    before = snapshot()
    refused(close(alice, decision), 409, 'WRITE_GATE_REJECTED', before)
    project_config.set_mode(PROJECT, 'local')
    assert close(alice, decision).status_code == 200
    assert status_of(decision) == 'done'


def test_req06_no_session_no_csrf_token_and_an_agent_token_are_refused(lib):
    alice, decision, _ = answered()
    before = snapshot()
    url = f'/api/decisions/{decision}/done'
    assert close(Client(), decision, token='').status_code == 401
    assert alice.post(url, data='{}', content_type='application/json').status_code == 403
    assert Client().post(url, data='{}', content_type='application/json',
                         headers=bearer(issue(AGENT).token)).status_code == 403
    assert alice.get(url).status_code == 405
    assert snapshot() == before
    assert status_of(decision) == 'ready'


# ------------------------------------------- REQ-06: what counts as answered

def test_req06_a_recorded_decision_that_is_still_open_is_closed(lib):
    alice = person()
    decision, _ = new_decision()
    record_answer(decision)
    response = close(alice, decision)
    assert response.status_code == 200, response.content
    assert (response.json()['status'], response.json()['outcome']) == ('done', 'recorded')


@pytest.mark.parametrize('body', [
    {'option': 1}, {'own': 'Keep the rows'}, {'option': 9, 'reason': 'Need more info'},
])
def test_req06_core_closes_any_answer_and_never_reads_its_text(lib, body):
    """The menu and the answer's text are the interface's to judge; Core
    takes an answer, whatever it says."""
    alice = person()
    decision, _ = new_decision()
    assert answer(alice, decision, body).status_code == 200
    assert close(alice, decision).status_code == 200
    assert status_of(decision) == 'done'


def test_req06_a_record_task_that_ended_without_a_record_does_not_stop_the_close(lib):
    alice, decision, [task] = answered()
    set_status(task, 'failed')
    response = close(alice, decision)
    assert response.status_code == 200, response.content
    assert (response.json()['status'], response.json()['record']) == ('done', None)


# ------------------------------------------------ REQ-06: a second close

def test_req06_a_second_close_adds_no_second_row_and_no_second_event(lib):
    alice, decision, _ = answered()
    assert close(alice, decision).status_code == 200
    before = snapshot()

    response = close(alice, decision)

    assert response.status_code == 200
    assert response.json()['status'] == 'done'
    assert snapshot() == before
    assert done_rows(decision) == [('ready', 'alice')]


def test_req06_two_closes_at_the_same_moment_write_one_row_and_one_change(committed_lib):
    """Two real connections, released together by a barrier, five times.
    Each round's events are compared with a single close's."""
    alice = person()
    token = csrf(alice)
    single, _ = new_decision()
    assert answer(alice, single, {'option': 2}, token=token).status_code == 200
    events = OutboxEvent.objects.count()
    assert close(alice, single, token=token).status_code == 200
    one_close = OutboxEvent.objects.count() - events

    for _round in range(5):
        decision, _ = new_decision()
        assert answer(alice, decision, {'option': 2}, token=token).status_code == 200
        events = OutboxEvent.objects.count()
        barrier = threading.Barrier(2)

        def send(decision=decision):
            barrier.wait(WAIT_S)
            return close(alice, decision, token=token).status_code

        running = [in_thread(send) for _ in range(2)]
        assert [finish(*one) for one in running] == [200, 200]
        assert done_rows(decision) == [('ready', 'alice')]
        assert OutboxEvent.objects.count() - events == one_close


def test_req06_a_close_that_waits_for_the_first_finds_the_decision_closed(committed_lib, monkeypatch):
    """The worst interleaving forced: the first close has passed every check
    and not yet written."""
    alice = person()
    token = csrf(alice)
    decision, _ = new_decision()
    assert answer(alice, decision, {'option': 2}, token=token).status_code == 200
    checked, write = threading.Event(), threading.Event()
    real = store.transition_status

    def held(*args, **kwargs):
        checked.set()
        assert write.wait(WAIT_S)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'transition_status', held)
    first = in_thread(lambda: close(alice, decision, token=token))
    assert checked.wait(WAIT_S)
    second = in_thread(lambda: close(alice, decision, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    write.set()

    assert finish(*first).status_code == 200
    assert finish(*second).status_code == 200
    assert done_rows(decision) == [('ready', 'alice')]


def test_req06_the_locks_are_the_decisions_row_and_then_each_record_task_in_order_of_id(committed_lib):
    alice = person()
    token = csrf(alice)
    decision, tasks = new_decision(task_statuses=('proposed',) * 3)
    assert answer(alice, decision, {'option': 2}, token=token).status_code == 200
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(pk=tasks[1])
        thread, outcome = in_thread(lambda: close(alice, decision, token=token))
        wait_for_a_blocked_backend()
        assert [row_is_locked(row) for row in (decision, tasks[0], tasks[2])] == [True, True, False]
    assert finish(thread, outcome).status_code == 200
    assert status_of(decision) == 'done'


def test_req06_a_close_that_waits_for_a_reassignment_answers_403(committed_lib):
    alice = person()
    person('bob')
    token = csrf(alice)
    decision, _ = new_decision()
    assert answer(alice, decision, {'option': 2}, token=token).status_code == 200
    with transaction.atomic():
        store.assign_work_item(decision, user='bob', actor='admin')
        thread, outcome = in_thread(lambda: close(alice, decision, token=token))
        wait_for_a_blocked_backend()
        assert outcome == {}
    response = finish(thread, outcome)
    assert response.status_code == 403
    assert response.json()['error'] == 'NOT_THE_ASSIGNEE'
    assert status_of(decision) == 'ready'


# -------------------------------------------------- REQ-07: Core's rows

def blocked_by(decision_id: str, status: str, link: str = 'blocks') -> str:
    """An item of ``status`` that the decision links with ``link``."""
    item = new_item(status=status)
    store.create_link(decision_id, item, link, actor='tester')
    return item


def test_req07_a_waiting_item_moves_to_ready_when_the_close_leaves_no_blocker(lib):
    alice, decision, _ = answered()
    waiting = blocked_by(decision, 'waiting-on-dependency')
    assert status_of(waiting) == 'waiting-on-dependency'

    assert close(alice, decision).status_code == 200

    assert status_of(waiting) == 'ready'


def test_req07_a_waiting_item_with_another_open_blocker_keeps_waiting(lib):
    alice, decision, _ = answered()
    waiting = blocked_by(decision, 'waiting-on-dependency')
    other = new_item(status='ready')
    store.create_link(other, waiting, 'blocks', actor='tester')

    assert close(alice, decision).status_code == 200

    assert status_of(waiting) == 'waiting-on-dependency'


def test_req07_a_proposed_item_is_refused_ready_before_the_close_and_stays_proposed_after(lib):
    alice, decision, _ = answered()
    proposed = blocked_by(decision, 'proposed')
    with pytest.raises(store.DependencyGateError):
        set_status(proposed, 'ready')
    assert status_of(proposed) == 'proposed'

    assert close(alice, decision).status_code == 200

    assert status_of(proposed) == 'proposed'
    set_status(proposed, 'ready')  # Someone moves it, and nothing holds it now.
    assert status_of(proposed) == 'ready'


@pytest.mark.parametrize('status', ['in-progress', 'done'])
def test_req07_a_started_or_finished_item_is_not_changed_by_the_close(lib, status):
    alice, decision, _ = answered()
    item = blocked_by(decision, status)
    assert close(alice, decision).status_code == 200
    assert status_of(item) == status


def test_req07_a_relates_to_link_moves_nothing(lib):
    alice, decision, _ = answered()
    waiting = blocked_by(decision, 'waiting-on-dependency', 'relates-to')
    assert close(alice, decision).status_code == 200
    assert status_of(waiting) == 'waiting-on-dependency'


def test_req07_a_record_is_written_after_an_early_close_and_its_close_changes_nothing(lib):
    alice, decision, [task] = answered()
    assert close(alice, decision).status_code == 200

    record_id = record_answer(decision)
    set_status(decision, 'done')  # The record task's own close (PM Agents REQ-17).

    assert DecisionWorkItem.objects.filter(work_item_id=decision, record_id=record_id).exists()
    assert done_rows(decision) == [('ready', 'alice')]
    body = read_decision(alice, decision)
    assert (body['status'], body['outcome'], body['record']['id']) == ('done', 'recorded', record_id)
    assert body['answer']['body'] == '2'
    assert status_of(task) == 'ready'

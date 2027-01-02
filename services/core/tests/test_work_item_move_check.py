"""
work-item-paths.md, track T4: Core checks every move against the table of
moves (`workitems/moves.py`) and refuses one that the table does not have.

REQ-02  the check in `_apply_status_change` and the earlier look in
        `_transition_status_core`, in the order of the answers, and the one
        writer of a status;
REQ-03  the maker of a move comes from its origin, and the report of a
        release candidate moves as Vertair itself;
REQ-04  the reason, the form error, the answer 400, the one comment of a
        refused command, and the log line;
REQ-05  the store's side of an own status, the same standard status, a
        removed status and an invented type;
REQ-08  a refused follow-on move leaves the first move in place.

Each preparation sets its statuses in the database directly
(`work_item_scenarios.new_item`, or an `update`), so it does not pass the
check itself. A row is taken out of the table with `monkeypatch.setattr`,
because `moves.fitting_rows` reads `moves.MOVES` at each call.
"""

from __future__ import annotations

import html
import json
import logging
import re
import uuid
from pathlib import Path

import pytest
from django.db import transaction
from django.test import Client

from tests.test_admin import _admin_client, _work_item_form
from tests.test_library_app_support import lib  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_decision_answer import answer, with_marks
from tests.test_library_decision_put import pm_agents  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_work_item import PROJECT as LIBRARY_PROJECT
from tests.test_library_work_item import new_decision, person
from tests.test_decision_put_again import agent_decision, went_back_by_agent
from tests.test_story_gate import delivered_story, finish, gate, start_check  # noqa: F401 - gate is a fixture
from tests.test_subtask_completion import CANDIDATE, cut
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    DRAFTING, audit_env, audit_story, item, scope_task, started, verdict, write_iteration_row,
)
from tests.work_item_scenarios import last_move, new_item
from workitems import command_consumer, moves, project_config, store, story_gate, write_gate
from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent, PassRecord, WorkItem, WorkItemComment, WorkItemHistory, WorkItemLink

PROJECT = 'project-alpha'
TAIL = 'A person can set the status by hand.'
LOGGER = 'workitems.store'


# ------------------------------------------------------------------ helpers

def snapshot(item_id) -> tuple:
    """The item, its history, its comments and its events."""
    row = WorkItem.all_objects.get(pk=item_id)
    return (
        row.status, row.type, row.updated_at,
        list(WorkItemHistory.objects.filter(work_item_id=item_id).order_by('occurred_at')
             .values_list('field', 'old_value', 'new_value')),
        list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at')
             .values_list('body', flat=True)),
        OutboxEvent.objects.filter(work_item_id=item_id).count(),
    )


def status_of(item_id) -> str:
    return WorkItem.all_objects.get(pk=item_id).status


def bodies(item_id) -> list:
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at')
                .values_list('body', flat=True))


def refusals(item_id) -> list:
    return [body for body in bodies(item_id) if body.endswith(TAIL)]


def without_rows(monkeypatch, *row_ids) -> None:
    """The table without the named rows."""
    present = {move.id for move in moves.MOVES}
    missing = set(row_ids) - present
    assert not missing, f'the table has no rows {sorted(missing)}'
    monkeypatch.setattr(moves, 'MOVES', tuple(move for move in moves.MOVES if move.id not in row_ids))


def without_vertair_rows_for(monkeypatch, row_id, kind, old, new) -> None:
    """The table without `row_id` and without every other row that lets
    Vertair itself make the same move: otherwise a second row would still
    allow it, and nothing would be refused."""
    fitting = [move.id for move in moves.fitting_rows(kind, old, new, moves.VERTAIR)]
    assert row_id in fitting, f'the row "{row_id}" does not fit; the rows that fit are {fitting}'
    without_rows(monkeypatch, *fitting)
    assert not moves.may_move(kind, old, new, moves.VERTAIR)


def person_moves(item_id, status: str) -> None:
    store.transition_status(item_id, status, actor='a-person', origin=write_gate.Origins.EXTERNAL_API)


def command(payload, project=PROJECT, message_id=None) -> dict:
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, project, payload=payload)
    if message_id:
        envelope['messageId'] = message_id
    return envelope


def move_logs(caplog, level) -> list:
    return [record for record in caplog.records
            if record.name == LOGGER and record.levelno == level and 'move refused' in record.getMessage()]


# ---------------------------------------------------------------- REQ-02

def test_req02_an_approval_from_ready_to_failed_in_the_administration_form_is_refused(clean_db):
    client = _admin_client(clean_db)
    approval = new_item('approval', 'ready', project=PROJECT)
    before = snapshot(approval)

    response = client.post(f'/django-admin/workitems/workitem/{approval}/change/',
                           data=_work_item_form(approval, {'status': 'failed'}))

    assert response.status_code == 302, response.status_code
    followed = client.get(response.headers['Location'])
    reason = 'This move is not allowed: a person cannot move an approval from "ready" to "failed".'
    assert html.escape(reason) in followed.content.decode()
    assert snapshot(approval) == before


def test_req02_an_approval_from_ready_to_failed_through_the_outside_interface_answers_400(clean_db):
    approval = new_item('approval', 'ready', project=PROJECT)
    before = snapshot(approval)

    response = Client().post(f'/admin/work-items/{approval}/transition', data=json.dumps({'status': 'failed'}),
                             content_type='application/json')

    assert response.status_code == 400, response.content
    text = response.content.decode()
    assert 'VALIDATION_ERROR' in text
    assert 'This move is not allowed: a person cannot move an approval from \\"ready\\" to \\"failed\\".' in text \
        or 'This move is not allowed: a person cannot move an approval from "ready" to "failed".' in text
    assert snapshot(approval) == before


AGENT_REASON = 'This move is not allowed: Vertair itself cannot move a task from "ready" to "assigned".'


def test_req02_req04_an_agents_request_from_ready_to_assigned_is_refused_with_one_comment(clean_db):
    task = new_item('task', 'ready', project=PROJECT)
    envelope = command({'command': 'transitionStatus', 'actor': 'backend-agent',
                        'workItemId': str(task), 'status': 'assigned'}, message_id=f'message-{uuid.uuid4()}')
    before = snapshot(task)[:4]

    for _ in range(2):  # The same message, delivered twice.
        with pytest.raises(store.MoveNotAllowedError) as refused:
            command_consumer._handler(envelope)
        assert str(refused.value) == AGENT_REASON

    assert snapshot(task)[:4] == before
    comments = bodies(task)
    assert len(comments) == 1, comments
    assert AGENT_REASON in comments[0]


def test_req02_vertair_itself_cannot_move_a_task_from_ready_to_assigned(clean_db):
    task = new_item('task', 'ready', project=PROJECT)
    before = snapshot(task)

    with pytest.raises(store.MoveNotAllowedError) as refused:
        store.transition_status(task, 'assigned', actor='a-person')

    assert str(refused.value) == AGENT_REASON
    assert isinstance(refused.value, store.ValidationError)
    assert snapshot(task) == before


def test_req02_a_person_moves_the_same_task_from_ready_to_assigned(clean_db):
    task = new_item('task', 'ready', project=PROJECT)

    person_moves(task, 'assigned')

    assert status_of(task) == 'assigned'
    assert last_move(task)[:3] == ('ready', 'assigned', moves.PERSON)


@pytest.mark.parametrize('origin', [None, write_gate.Origins.EXTERNAL_API, write_gate.Origins.ROLLUP])
def test_req02_a_request_for_the_present_status_answers_as_today(clean_db, origin):
    task = new_item('task', 'ready', project=PROJECT)
    before = snapshot(task)

    kwargs = {'origin': origin} if origin else {}
    result = store.transition_status(task, 'ready', actor='anyone', **kwargs)

    assert result.status_changed is False
    assert snapshot(task) == before


def test_req02_the_present_status_is_not_refused_even_without_any_row(clean_db, monkeypatch):
    task = new_item('task', 'in-progress', project=PROJECT)
    monkeypatch.setattr(moves, 'MOVES', ())

    result = store.transition_status(task, 'in-progress', actor='anyone')

    assert result.status_changed is False


def test_req02_an_approval_that_vertair_asks_to_move_to_done_gets_the_present_text(clean_db):
    approval = new_item('approval', 'ready', project=PROJECT)
    before = snapshot(approval)

    with pytest.raises(store.ValidationError) as refused:
        store.transition_status(approval, 'done', actor='backend-agent')

    assert not isinstance(refused.value, store.MoveNotAllowedError)
    assert str(refused.value) == store.APPROVAL_STATUS_TEXT
    assert snapshot(approval) == before


def test_req02_a_move_that_nobody_may_make_is_refused_before_the_present_conditions(clean_db):
    # An approval from "ready" to "failed" has no row, so the table answers
    # before the approval's own guard.
    approval = new_item('approval', 'ready', project=PROJECT)

    with pytest.raises(store.MoveNotAllowedError) as refused:
        store.transition_status(approval, 'failed', actor='backend-agent')

    assert str(refused.value) == ('This move is not allowed: Vertair itself cannot move an approval '
                                  'from "ready" to "failed".')


def test_req02_the_present_conditions_answer_before_a_move_that_this_maker_may_not_make(clean_db):
    # Vertair itself has no row for a story from "proposed" to "in-review",
    # but a person has, so the story's missing fields answer first.
    story = new_item('story', 'proposed', project=PROJECT)

    with pytest.raises(store.ValidationError) as refused:
        store.transition_status(story, 'in-review', actor='backend-agent')

    assert not isinstance(refused.value, store.MoveNotAllowedError)


def test_req02_a_status_that_the_vocabulary_does_not_know_gets_the_vocabularys_message(clean_db):
    task = new_item('task', 'ready', project=PROJECT)

    with pytest.raises(store.ValidationError) as refused:
        store.transition_status(task, 'not-a-real-status', actor='a-person')

    assert not isinstance(refused.value, store.MoveNotAllowedError)
    assert 'is not one of the minimum canonical statuses' in str(refused.value)


def test_req02_a_push_to_the_outside_tool_is_never_refused_by_the_table(clean_db, monkeypatch):
    # In a project where an outside tool records the status, the request is
    # posted to that tool; it is not a move, so the table cannot refuse it.
    task = new_item('task', 'ready', project=PROJECT)
    project_config.set_mode(PROJECT, 'jira')
    pushed = []
    monkeypatch.setattr(store.jira_writer, 'push_status',
                        lambda item, status, completion_key=None: pushed.append((str(item.id), status)) or {})
    monkeypatch.setattr(moves, 'MOVES', ())

    store.transition_status(task, 'assigned', actor='backend-agent')

    assert pushed == [(str(task), 'assigned')]
    assert status_of(task) == 'ready'


def test_req02_the_source_search_finds_one_writer_of_a_status():
    root = Path(__file__).resolve().parent.parent
    pattern = re.compile(r'^\s+(item|parent|story|task|dependent|obj|work_item)\.status = ')
    found = []
    for scope in ('workitems', 'library', 'artifacts'):
        for path in sorted((root / scope).rglob('*.py')):
            for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
                if pattern.search(line):
                    found.append(f'{path.relative_to(root)}:{number}')
    assert found == [f'workitems/store.py:{_line_of_the_writer()}'], found


def _line_of_the_writer() -> int:
    source = (Path(store.__file__)).read_text(encoding='utf-8').splitlines()
    return next(number for number, line in enumerate(source, 1) if line.strip() == 'item.status = new_status')


# ---------------------------------------------------------------- REQ-03

@pytest.mark.parametrize('origin, maker', [
    (write_gate.Origins.ADMIN_UI, moves.PERSON),
    (write_gate.Origins.EXTERNAL_API, moves.PERSON),
    (write_gate.Origins.DIRECT, moves.VERTAIR),
    (write_gate.Origins.ROLLUP, moves.VERTAIR),
    (write_gate.Origins.JIRA_WEBHOOK, moves.OUTSIDE_TOOL),
])
def test_req03_each_origin_has_its_maker(origin, maker):
    assert moves.maker_of(origin) == maker


def _report_candidate(release) -> None:
    store.report_release_candidate(release, candidate_sha=CANDIDATE, build_identifier='build-9',
                                   actor='jenkins')


def _release_in_progress() -> str:
    client = Client()
    release = uuid.uuid4()
    response = client.post('/admin/work-items', data=json.dumps({
        'id': str(release), 'project': PROJECT, 'type': 'release', 'displayName': 'A release',
    }), content_type='application/json')
    assert response.status_code == 201, response.content
    response = client.post(f'/admin/work-items/{release}/transition', data=json.dumps({'status': 'in-progress'}),
                           content_type='application/json')
    assert response.status_code == 200, response.content
    assert cut(release, 9) == {'decision': 'cut', 'candidateSha': CANDIDATE}
    return str(release)


@pytest.mark.parametrize('taken_out', [(), ('hand-release',)])
def test_req03_the_report_of_a_release_candidate_moves_as_vertair_itself(clean_db, monkeypatch, taken_out):
    release = _release_in_progress()
    without_rows(monkeypatch, *taken_out)

    _report_candidate(release)

    assert status_of(release) == 'in-review'
    event = (OutboxEvent.objects.filter(work_item_id=release, event_type='work_item.status_changed')
             .order_by('-created_at').first())
    # The origin on its event stays as it is.
    assert event.payload['origin'] == write_gate.Origins.EXTERNAL_API
    assert [move.id for move in moves.fitting_rows('release', 'in-progress', 'in-review', moves.VERTAIR)] == \
        ['candidate-built']


@pytest.mark.parametrize('start', ['proposed', 'in-progress', 'failed', 'done'])
@pytest.mark.parametrize('target', ['done', 'proposed'])
def test_req03_a_script_with_the_outside_interface_origin_moves_a_bug_as_a_person(clean_db, start, target):
    if start == target:
        pytest.skip('the present status is no move')
    bug = new_item('task', start, project=PROJECT, type='bug')

    store.transition_status(bug, target, actor='any-name-at-all', origin=write_gate.Origins.EXTERNAL_API)

    assert last_move(bug)[:3] == (start, target, moves.PERSON)


def test_req03_the_same_call_without_an_origin_is_refused_from_ready_to_proposed(clean_db):
    bug = new_item('task', 'ready', project=PROJECT, type='bug')
    before = snapshot(bug)

    with pytest.raises(store.MoveNotAllowedError) as refused:
        store.transition_status(bug, 'proposed', actor='an-operator')

    assert str(refused.value) == 'This move is not allowed: Vertair itself cannot move a bug from "ready" to "proposed".'
    assert snapshot(bug) == before


# ---------------------------------------------------------------- REQ-04

def test_req04_a_refusal_writes_one_warning_with_its_facts(clean_db, caplog):
    task = new_item('task', 'ready', project=PROJECT)
    caplog.set_level(logging.WARNING, logger=LOGGER)

    with pytest.raises(store.MoveNotAllowedError):
        store.transition_status(task, 'assigned', actor='backend-agent')

    [record] = move_logs(caplog, logging.WARNING)
    message = record.getMessage()
    for fact in (str(task), 'kind=task', "'ready'", "'assigned'", 'maker=vertair', "'backend-agent'"):
        assert fact in message, message


# ---------------------------------------------------------------- REQ-05

def test_req05_an_own_status_is_compared_by_its_standard_status_and_shown_as_stored(clean_db):
    project_config.declare_custom_status(PROJECT, 'queued', 'ready')
    task = new_item('task', 'queued', project=PROJECT)

    with pytest.raises(store.MoveNotAllowedError) as refused:
        store.transition_status(task, 'assigned', actor='backend-agent')

    assert str(refused.value) == ('This move is not allowed: Vertair itself cannot move a task '
                                  'from "queued" to "assigned".')
    person_moves(task, 'assigned')
    assert last_move(task)[:3] == ('queued', 'assigned', moves.PERSON)


def test_req05_a_move_between_two_statuses_of_the_same_standard_status_needs_no_row(clean_db, monkeypatch):
    project_config.declare_custom_status(PROJECT, 'queued', 'ready')
    task = new_item('task', 'queued', project=PROJECT)
    monkeypatch.setattr(moves, 'MOVES', ())

    store.transition_status(task, 'ready', actor='backend-agent')

    assert status_of(task) == 'ready'


def test_req05_a_removed_status_fits_any_status(clean_db):
    project_config.declare_custom_status(PROJECT, 'parked-old', 'ready')
    task = new_item('task', 'parked-old', project=PROJECT)
    assert project_config.remove_custom_status(PROJECT, 'parked-old')

    # "work-stopped" leaves any status, so Vertair itself can cancel it.
    store.transition_status(task, 'cancelled', actor='backend-agent')

    assert last_move(task)[:3] == ('parked-old', 'cancelled', moves.VERTAIR)


def test_req05_an_invented_type_has_the_path_of_a_task(clean_db):
    item_id = new_item('task', 'ready', project=PROJECT, type='spike')

    with pytest.raises(store.MoveNotAllowedError) as refused:
        store.transition_status(item_id, 'assigned', actor='backend-agent')

    assert str(refused.value) == ('This move is not allowed: Vertair itself cannot move an item without a path '
                                  'of its own from "ready" to "assigned".')
    person_moves(item_id, 'assigned')
    assert status_of(item_id) == 'assigned'


# ---------------------------------------------------------------- REQ-08

def _assert_one_refusal(item_id, kind_words, old, new) -> None:
    expected = (f'This move is not allowed: Vertair itself cannot move {kind_words} '
                f'from "{old}" to "{new}". {TAIL}')
    assert refusals(item_id) == [expected], bodies(item_id)


def test_req08_parts_finished_the_last_part_is_done_and_the_parent_stays(clean_db, monkeypatch, caplog):
    caplog.set_level(logging.ERROR, logger=LOGGER)
    part = new_item('part', 'in-progress', project=PROJECT)
    child = new_item('task', 'in-progress', project=PROJECT, parentId=part)
    without_vertair_rows_for(monkeypatch, 'parts-finished', 'part', 'in-progress', 'done')

    person_moves(child, 'done')

    assert status_of(child) == 'done'
    assert status_of(part) == 'in-progress'
    _assert_one_refusal(part, 'a part of a story', 'in-progress', 'done')
    assert move_logs(caplog, logging.ERROR)

    # A repeat with the same two statuses adds no second comment.
    person_moves(child, 'in-progress')
    person_moves(child, 'done')
    assert status_of(part) == 'in-progress'
    _assert_one_refusal(part, 'a part of a story', 'in-progress', 'done')


def test_req08_blockers_finished_the_blocker_is_done_and_the_waiting_item_stays(clean_db, monkeypatch):
    waiting = new_item('task', 'waiting-on-dependency', project=PROJECT)
    blocker = new_item('task', 'in-progress', project=PROJECT)
    store.create_link(blocker, waiting, 'blocks', actor='tester')
    without_vertair_rows_for(monkeypatch, 'blockers-finished', 'task', 'waiting-on-dependency', 'ready')

    person_moves(blocker, 'done')

    assert status_of(blocker) == 'done'
    assert status_of(waiting) == 'waiting-on-dependency'
    _assert_one_refusal(waiting, 'a task', 'waiting-on-dependency', 'ready')

    person_moves(blocker, 'in-progress')
    person_moves(blocker, 'done')
    _assert_one_refusal(waiting, 'a task', 'waiting-on-dependency', 'ready')


def test_req08_decision_answer_recorded_the_answer_stays_and_the_record_task_keeps_proposed(lib, monkeypatch):
    person()
    decision = new_item('task', 'ready', project=LIBRARY_PROJECT, assigneeUser='alice')
    record_task = new_item('task', 'proposed', project=LIBRARY_PROJECT, assigneeAgentId='backend-agent')
    store.create_link(record_task, decision, store.RECORDS_LINK_TYPE, actor='tester')
    without_vertair_rows_for(monkeypatch, 'decision-answer-recorded', 'task', 'proposed', 'ready')

    store.append_comment(decision, 'alice', '2. fits the budget')

    assert '2. fits the budget' in bodies(decision)
    assert status_of(record_task) == 'proposed'
    _assert_one_refusal(record_task, 'a task', 'proposed', 'ready')

    store.append_comment(decision, 'alice', '2. fits the budget, again')
    _assert_one_refusal(record_task, 'a task', 'proposed', 'ready')


def test_req08_story_check_passed_the_check_is_done_and_the_story_stays(gate, monkeypatch):
    story, _ = delivered_story()
    check = start_check(story)
    old = status_of(story)
    without_vertair_rows_for(monkeypatch, 'story-check-passed', 'story', old, 'in-review')

    finish(check, 'pass')

    assert status_of(check) == 'done'
    assert status_of(story) == old
    _assert_one_refusal(story, 'a story', old, 'in-review')
    assert not [body for body in bodies(story) if 'passed. The story now waits' in body]

    with transaction.atomic():
        story_gate.after_done(WorkItem.objects.get(pk=check))
    _assert_one_refusal(story, 'a story', old, 'in-review')


def test_req08_decision_sent_back_the_answer_stays_and_the_decision_keeps_its_status(lib, monkeypatch):
    alice = person()
    decision, _ = new_decision()
    with_marks(decision, [3, 4])
    without_vertair_rows_for(monkeypatch, 'decision-sent-back', 'decision', 'ready', 'needs-clarification')

    response = answer(alice, decision, {'option': 3})

    assert response.status_code == 200, response.content
    assert status_of(decision) == 'ready'
    _assert_one_refusal(decision, 'a decision', 'ready', 'needs-clarification')

    answer(alice, decision, {'option': 3})
    _assert_one_refusal(decision, 'a decision', 'ready', 'needs-clarification')


def test_req08_decision_answered_the_answer_stays_and_the_decision_keeps_its_status(lib, monkeypatch):
    alice = person()
    decision, _ = new_decision()
    with_marks(decision, [3, 4])
    WorkItem.objects.filter(pk=decision).update(status='needs-clarification')
    without_vertair_rows_for(monkeypatch, 'decision-answered', 'decision', 'needs-clarification', 'in-progress')

    response = answer(alice, decision, {'option': 2})

    assert response.status_code == 200, response.content
    assert status_of(decision) == 'needs-clarification'
    _assert_one_refusal(decision, 'a decision', 'needs-clarification', 'in-progress')

    answer(alice, decision, {'option': 2})
    _assert_one_refusal(decision, 'a decision', 'needs-clarification', 'in-progress')


def test_req08_a_passing_pass_fails_as_one_act_when_vertair_cannot_end_a_task(audit_env, monkeypatch):
    story = audit_story(audit_env)
    WorkItem.objects.filter(pk=scope_task(story).id).update(status='done')
    task = new_item('task', 'ready', project=item(story).project,
                    displayName=f'audit-pass: {item(story).display_name}', parentId=str(story),
                    assigneeAgentId=DRAFTING)
    WorkItem.objects.filter(pk=task).update(status='in-progress')
    without_rows(monkeypatch, 'audit-passed', 'pass-recorded', 'parts-finished', 'draft-finished')
    story_before, task_before = status_of(story), status_of(task)
    pass_started = started(audit_env, task, 'p')
    write_iteration_row(audit_env, 'p', pass_started['runBy'], pass_started['commit'])
    [record] = PassRecord.objects.values()

    # `views.record_pass` answers only its own refusals, so the test client
    # passes the refusal on; its transaction is undone either way.
    with pytest.raises(store.MoveNotAllowedError):
        verdict(audit_env, task, 'p', 'Pass')

    assert (status_of(story), status_of(task)) == (story_before, task_before)
    assert record['outcome'] == PassRecord.OPEN
    assert list(PassRecord.objects.values()) == [record]
    assert not refusals(story) and not refusals(task)


def test_req08_a_decision_put_again_is_undone_as_one_act(lib, pm_agents, monkeypatch):
    person()
    earlier = went_back_by_agent()
    earlier_before = snapshot(earlier)
    without_rows(monkeypatch, 'decision-put-again')

    with pytest.raises(store.ValidationError):
        agent_decision(re_presents=earlier)

    assert snapshot(earlier) == earlier_before
    [again] = [row for row in WorkItem.objects.filter(project=LIBRARY_PROJECT)
               if f'Re-presents: {earlier}' in (row.description or '')]
    assert (again.status, again.type) == ('ready', 'task')
    assert not WorkItemLink.objects.filter(to_work_item_id=again.id, link_type=store.RECORDS_LINK_TYPE).exists()
    assert not refusals(earlier)

"""
Build Cost Telemetry REQ-05: a story gets one run report at each ending
(``workitems.run_report_check``), item 5 of the build brief's proof table.

The check runs in the transaction of a recorded status change and of a step's
end on a work item's thread. The report is the comment by ``system`` whose
source message id is ``run-report:<story id>:<history row id>``; its text is
``run_report.text``'s, which ``test_run_report_text.py`` covers.
"""

from __future__ import annotations

import logging
import threading

import pytest
from django.db import connection, transaction

from tests.test_run_report_text import sections
from tests.test_subtask_completion import PROJECT, command, make, make_story, move, status
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    PRD_PATH, agent_write, audit_env, audit_story, first_pass_task, open_pass_task_count, start, started,
)
from tests.test_v82_audit_story_support import move as audit_move
from workitems import project_config, run_report, run_report_check, store, token_totals
from workitems.command_consumer import _handler, handle_command
from workitems.models import WorkItem, WorkItemComment, WorkItemHistory

__all__ = ['audit_env']


def reports(story) -> list[WorkItemComment]:
    return list(WorkItemComment.objects.filter(work_item_id=story, source_message_id__startswith='run-report:')
                .order_by('created_at', 'id'))


def subtask(story, name='Subtask', status='in-progress'):
    return make(name, type_='subtask', parent=story, status=status)


def ending_of(item_id, new_status) -> WorkItemHistory:
    return WorkItemHistory.objects.filter(work_item_id=item_id, field='status',
                                          new_value=new_status).order_by('-occurred_at', '-id').first()


def status_command(item_id, new_status):
    return command({'command': 'transitionStatus', 'actor': 'a-person', 'workItemId': str(item_id),
                    'status': new_status})


def start_step(item_or_thread, session='session-1') -> str:
    body = {} if session is None else {'session': session}
    return store.start_thread_step(str(item_or_thread), PROJECT, body)['id']


def end_step(item_or_thread, step_id, tokens=None) -> None:
    store.end_thread_step(str(item_or_thread), step_id, PROJECT, {'outcome': 'completed', 'tokens': tokens})


def counts(input=0, output=0, cacheWrite=0, cacheRead=0, complete=True) -> dict:
    return {'input': input, 'output': output, 'cacheWrite': cacheWrite, 'cacheRead': cacheRead,
            'complete': complete}


# --------------------------------------------------------------- one report

def test_three_subtasks_give_one_report_at_the_last_end_and_a_redelivery_adds_none(clean_db):
    story = make_story()
    first, second, last = (subtask(story, name) for name in ('One', 'Two', 'Three'))
    move(first, 'done')
    move(second, 'cancelled')
    assert reports(story) == [], 'one subtask is open'

    envelope = status_command(last, 'done')
    handle_command(envelope)

    [report] = reports(story)
    assert report.author == 'system'
    assert report.source_message_id == run_report_check.source_message_id(story, ending_of(last, 'done').id)
    assert report.body.startswith('Run report for the story ')

    handle_command(envelope)
    _handler(envelope)  # the consumer's entry point, as a new Core process runs it
    assert reports(story) == [report]


def test_a_story_with_no_subtask_gets_no_report(clean_db):
    story = make_story()
    move(story, 'in-review')
    run_report_check.check(story)
    assert reports(story) == []


def test_two_transactions_that_end_the_last_two_subtasks_at_once_give_one_report(clean_db):
    story = make_story()
    children = [subtask(story, name) for name in ('One', 'Two')]
    errors = []

    def finish_child(child):
        try:
            store.transition_status(child, 'done', actor='a-person')
        except Exception as error:  # reported by the assertion below
            errors.append(error)
        finally:
            connection.close()

    threads = [threading.Thread(target=finish_child, args=(child,)) for child in children]
    with transaction.atomic():
        # Both threads queue on the story's row, so their checks meet.
        WorkItem.objects.select_for_update().get(id=story)
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=1)
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert [status(child) for child in children] == ['done', 'done']
    assert len(reports(story)) == 1


# --------------------------------------------------------------- a running step

@pytest.mark.parametrize('on', ['the last subtask', 'the story'])
def test_a_running_step_delays_the_report_until_it_ends_and_the_totals_then_are_the_storys(clean_db, on):
    story = make_story()
    done = subtask(story, 'Done')
    last = subtask(story, 'Last')
    end_step(done, start_step(done), counts(input=10, output=2))
    move(done, 'done')
    running = last if on == 'the last subtask' else story
    step = start_step(running)

    move(last, 'done')
    assert reports(story) == [], 'a step with a session still runs'

    end_step(running, step, counts(input=5, output=1, cacheRead=3))

    [report] = reports(story)
    total = token_totals.story_total(WorkItem.objects.get(id=story))
    assert total['input'] == 15
    assert sections(report.body)['Tokens'] == [run_report.token_line(total)]
    assert report.source_message_id == run_report_check.source_message_id(story, ending_of(last, 'done').id)


def test_a_step_without_a_session_does_not_delay_the_report(clean_db):
    story = make_story()
    last = subtask(story)
    start_step(last, session=None)
    move(last, 'done')
    assert len(reports(story)) == 1


def test_a_running_step_on_a_child_thread_does_not_delay_the_report(clean_db):
    story = make_story()
    last = subtask(story)
    child = store.create_child_thread(str(last), PROJECT, {'as': 'helper'})['id']
    start_step(child)
    move(last, 'done')
    assert len(reports(story)) == 1


def test_a_subtask_that_moves_between_ended_statuses_while_a_step_runs_is_shown_under_its_present_status(clean_db):
    story = make_story()
    moved = subtask(story, 'Moved')
    other = subtask(story, 'Other')
    step = start_step(story)
    move(moved, 'needs-clarification')
    move(other, 'done')
    move(moved, 'done')  # a person, while the step still runs
    assert reports(story) == []

    end_step(story, step)

    [report] = reports(story)
    parts = sections(report.body)
    shown = WorkItem.objects.get(id=moved)
    assert any(f'({shown.id})' in line for line in parts['Built and not verified'])
    assert not any(f'({shown.id})' in line for line in parts['Needs the owner'])
    # The ending is the other subtask's move to done: the move between ended
    # statuses after it is no ending of its own.
    assert report.source_message_id == run_report_check.source_message_id(story, ending_of(other, 'done').id)


# --------------------------------------------------------------- each ending

def test_needs_clarification_to_done_adds_none(clean_db):
    story = make_story()
    last = subtask(story)
    move(last, 'needs-clarification')
    assert len(reports(story)) == 1

    move(last, 'done')
    assert len(reports(story)) == 1, 'the subtask was not returned to work'


def test_needs_clarification_to_in_progress_and_then_done_adds_one(clean_db):
    story = make_story()
    last = subtask(story)
    move(last, 'needs-clarification')
    assert len(reports(story)) == 1

    move(last, 'in-progress')
    assert len(reports(story)) == 1, 'the run is open again and the earlier report stays'
    move(last, 'done')
    assert len(reports(story)) == 2
    assert reports(story)[1].source_message_id == run_report_check.source_message_id(
        story, ending_of(last, 'done').id)


def test_a_new_subtask_that_ends_adds_one(clean_db):
    story = make_story()
    move(subtask(story, 'First'), 'done')
    assert len(reports(story)) == 1

    later = subtask(story, 'Later')
    assert len(reports(story)) == 1
    move(later, 'done')
    assert len(reports(story)) == 2


def test_a_custom_status_whose_baseline_is_done_ends_its_subtask(clean_db):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story = make_story()
    last = subtask(story)
    move(last, 'shipped')
    assert len(reports(story)) == 1


# --------------------------------------------------------------- audit stories

def no_report_on(story) -> bool:
    return not WorkItemComment.objects.filter(work_item_id=story, source_message_id__startswith='run-report:').exists()


def test_an_audit_story_whose_tasks_have_all_ended_gets_no_report(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    WorkItem.objects.filter(parent_id=story).exclude(id=task).update(status='done')
    WorkItem.objects.filter(id=task).update(status='done')

    run_report_check.check(task)
    run_report_check.check(story)

    assert no_report_on(story)


def test_an_audit_story_whose_pass_is_abandoned_gets_no_report_and_has_one_open_pass_task(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    started(audit_env, task, 'crashed')

    audit_move(task, 'failed')

    assert no_report_on(story)
    assert open_pass_task_count(story) == 1


def test_an_audit_story_whose_pass_is_refused_gets_no_report_and_has_one_open_pass_task(audit_env):
    story = audit_story(audit_env)
    agent_write(audit_env, audit_env.drafting.token, 'drafter', PRD_PATH, b'# PRD\n\nRevised.\n')
    task = first_pass_task(story)

    response = start(audit_env, task, 'drafter')

    assert response.status_code == 409
    assert WorkItem.objects.get(id=task).status == 'cancelled'
    assert no_report_on(story)
    assert open_pass_task_count(story) == 1


# --------------------------------------------------------------- a failed report

def raising(story, ended_at):
    raise RuntimeError('the report failed')


def test_a_report_that_raises_leaves_the_status_change_and_the_next_check_writes_it(clean_db, monkeypatch, caplog):
    story = make_story()
    last = subtask(story)
    with monkeypatch.context() as patched, caplog.at_level(logging.ERROR, logger='workitems.run_report_check'):
        patched.setattr(run_report, 'text', raising)
        move(last, 'done')
    assert status(last) == 'done' and ending_of(last, 'done') is not None
    assert reports(story) == []
    assert any(str(story) in record.getMessage() for record in caplog.records
               if record.name == 'workitems.run_report_check')

    run_report_check.check(last)
    assert len(reports(story)) == 1


def test_a_database_error_while_the_story_is_looked_up_leaves_the_status_change(clean_db, monkeypatch, caplog):
    story = make_story()
    last = subtask(story)

    def broken_lookup(work_item_id):
        with connection.cursor() as cursor:
            cursor.execute('SELECT no_such_column FROM work_item')

    with monkeypatch.context() as patched, caplog.at_level(logging.ERROR, logger='workitems.run_report_check'):
        patched.setattr(run_report_check, '_story_id_of', broken_lookup)
        move(last, 'done')
    assert status(last) == 'done'
    assert reports(story) == []
    assert any(str(last) in record.getMessage() for record in caplog.records
               if record.name == 'workitems.run_report_check')

    run_report_check.check(last)
    assert len(reports(story)) == 1


def test_a_report_that_raises_leaves_the_steps_end_and_the_next_check_writes_it(clean_db, monkeypatch, caplog):
    story = make_story()
    last = subtask(story)
    step = start_step(last)
    move(last, 'done')
    with monkeypatch.context() as patched, caplog.at_level(logging.ERROR, logger='workitems.run_report_check'):
        patched.setattr(run_report, 'text', raising)
        end_step(last, step, counts(input=1))
    [view] = [s for s in store.thread_steps(str(last)) if s['id'] == step]
    assert view['endedAt'] is not None and view['tokens'] == counts(input=1)
    assert reports(story) == []
    assert any(str(story) in record.getMessage() for record in caplog.records
               if record.name == 'workitems.run_report_check')

    end_step(last, start_step(last, session=None))  # the next check: another step's end
    assert len(reports(story)) == 1

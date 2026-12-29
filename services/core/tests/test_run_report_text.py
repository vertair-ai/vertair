"""
Build Cost Telemetry REQ-06: the text of a story's run report
(``workitems.run_report.text``), items 6.1 to 6.4 of the build brief.

The rows are written as the writers leave them, at times the test chooses:
the subtasks through ``store.create_work_item``, and their later status rows,
comments, pull requests, steps, the Quality Engineer's thread values and the
pause rows straight into their tables. ``text`` reads them and writes nothing.
"""

from __future__ import annotations

import datetime
import uuid

from django.utils import timezone

from tests.test_library_work_item import lib, new_item
from workitems import run_report, token_totals
from workitems.models import (ProjectActivity, RuntimeThread, ThreadStep, ThreadValue, WorkItem, WorkItemArtifact,
                              WorkItemComment, WorkItemHistory)

__all__ = ['lib']

PROJECT = 'test-project'
QE = 'quality-engineer-agent'
REPO = 'https://github.com/acme/widgets/pull'


def counts(input=0, output=0, cacheWrite=0, cacheRead=0, complete=True) -> dict:
    return {'input': input, 'output': output, 'cacheWrite': cacheWrite, 'cacheRead': cacheRead,
            'complete': complete}


class World:
    """One story with its subtasks, at a time ``t0`` that follows their
    creation. ``at(minutes)`` is a time after ``t0``; the report ends at 60."""

    def __init__(self):
        self.story = new_item(type='story', displayName='The import')
        self.t0 = timezone.now().replace(microsecond=0) + datetime.timedelta(seconds=1)
        self.ended_at = self.at(60)

    def at(self, minutes: float) -> datetime.datetime:
        return self.t0 + datetime.timedelta(minutes=minutes)

    def subtask(self, name: str, status: str) -> str:
        return new_item(type='subtask', parentId=self.story, displayName=name, status=status)

    def moved(self, item: str, old: str, new: str, minutes: float, actor: str = 'scrummaster') -> None:
        WorkItemHistory.objects.create(work_item_id=item, field='status', old_value=old, new_value=new,
                                       actor=actor, occurred_at=self.at(minutes))

    def comment(self, item: str, body: str, minutes: float, author: str = 'backend-agent') -> None:
        WorkItemComment.objects.create(work_item_id=item, author=author, body=body, created_at=self.at(minutes))

    def pull_request(self, item: str, number: int, minutes: float) -> None:
        WorkItemArtifact.objects.create(work_item_id=item, artifact_type='pull_request',
                                        reference=f'{REPO}/{number}', created_at=self.at(minutes))

    def step(self, item: str, minutes: float, *, tokens=None, outcome='completed', detail=None) -> None:
        thread = thread_of(item)
        seq = ThreadStep.objects.filter(thread=thread).count() + 1
        ThreadStep.objects.create(thread=thread, seq=seq, session='s-1', started_at=self.at(minutes),
                                  ended_at=self.at(minutes + 1), outcome=outcome, detail=detail, tokens=tokens)

    def verification(self, summary: str, verdict, minutes: float, report=None, report_minutes=None) -> str:
        """A Quality Engineer item with its two thread values. ``report``
        None leaves no ``qe-report``, as before the upgrade."""
        check = new_item(type='story', displayName=summary)
        WorkItem.objects.filter(id=check).update(assignee_agent_id=QE)
        thread = thread_of(check)
        if report is not None:
            ThreadValue.objects.create(thread=thread, key='qe-report', value=report,
                                       updated_at=self.at(minutes if report_minutes is None else report_minutes))
        ThreadValue.objects.create(thread=thread, key='qe-verdict', value=verdict, updated_at=self.at(minutes))
        return check

    def pause(self, kind: str, started: float, reset: float, ended=None, project=PROJECT) -> None:
        detail = {'startedAt': self.at(started).isoformat(), 'resetAt': self.at(reset).isoformat()}
        if ended is not None:
            detail['endedAt'] = self.at(ended).isoformat()
        ProjectActivity.objects.create(project=project, kind=kind, occurred_at=self.at(ended or started),
                                       detail=detail, source_message_id=str(uuid.uuid4()))

    def text(self) -> str:
        return run_report.text(WorkItem.objects.get(id=self.story), self.ended_at)


def thread_of(item_id: str) -> RuntimeThread:
    return RuntimeThread.objects.get_or_create(id=str(item_id), defaults={'project': PROJECT, 'work_item_id': item_id})[0]


def name(item_id: str) -> str:
    return f'{WorkItem.objects.get(id=item_id).display_name} ({item_id})'


def sections(text: str) -> dict:
    """The report's parts by heading, each as its lines, in order."""
    found, heading = {}, None
    for line in text.split('\n')[1:]:
        if line.endswith(':') and line[:-1] in run_report.HEADINGS:
            heading = line[:-1]
            found[heading] = []
        elif heading is not None and line:
            found[heading].append(line)
    return found


def test_the_seven_parts_are_in_their_order_and_an_empty_part_says_none(lib):
    world = World()
    report = world.text()

    assert report.split('\n')[0] == f'Run report for the story {name(world.story)}, at {run_report.utc(world.ended_at)}.'
    parts = sections(report)
    assert list(parts) == list(run_report.HEADINGS)
    for heading in ('Built and verified', 'Built and not verified', 'Needs the owner', 'Cancelled', 'Pauses'):
        assert parts[heading] == ['none'], heading
    assert parts['Local fixes to upstream'] == [run_report.LOCAL_FIXES]
    assert parts['Tokens'] == ['Input 0, output 0, cache write 0, cache read 0. Unknown steps: 0.']


# ---------------------------------------------------------------------------
# 6.1 One story puts each kind of subtask under its heading
# 6.2 Ambiguous and unverifiable criteria are under "Needs the owner"
# ---------------------------------------------------------------------------

def test_6_1_and_6_2_each_kind_of_subtask_is_under_its_heading(lib):
    world = World()
    verified = world.subtask('Newest pull request passed', 'done')
    earlier = world.subtask('Earlier pull request passed', 'done')
    failing = world.subtask('Verification failed', 'done')
    unverified = world.subtask('No verdict', 'done')
    failed = world.subtask('Turn cap', 'failed')
    clarify = world.subtask('Asked a question', 'needs-clarification')
    person = world.subtask('Moved by a person', 'needs-clarification')
    cancelled = world.subtask('Dropped', 'cancelled')

    # A pass on the newest pull request, named in another case and with a
    # trailing slash, holding one ambiguous and one unverifiable criterion.
    world.pull_request(verified, 1, 1)
    world.pull_request(verified, 2, 2)
    world.verification(f'Verify pull request: https://GitHub.com/ACME/Widgets/pull/2/', 'pass', 10, report=[
        {'criterion': 'It imports a file', 'verdict': 'pass', 'proof': 'tests/test_import.py::test_a_file'},
        {'criterion': 'It is fast', 'verdict': 'ambiguous', 'readings': ['under a second', 'faster than before']},
        {'criterion': 'It works offline', 'verdict': 'unverifiable', 'proof': 'a machine with no network'},
    ])
    # A pass on an earlier pull request says nothing about the newest one.
    world.pull_request(earlier, 3, 1)
    world.pull_request(earlier, 4, 5)
    world.verification(f'Verify pull request: {REPO}/3', 'pass', 3, report=[])
    # A failed verdict on the subtask itself, recorded after it became done.
    world.moved(failing, 'in-progress', 'done', 4)
    world.verification(f'Verify story: {failing}', 'fail', 12, report=[
        {'criterion': 'It keeps the old rows', 'verdict': 'fail', 'proof': 'the old rows are gone'}])
    # A verification of the release names no subtask.
    world.verification(f'Verify release: {unverified}', 'pass', 12, report=[])

    world.step(failed, 20, outcome='failed', detail={'turn': 1, 'reason': 'turn_cap', 'diagnostic': '40 turns'})

    world.comment(clarify, 'An old note', 1)
    world.moved(clarify, 'ready', 'in-progress', 2)
    world.comment(clarify, 'Which database should the import use?', 30)
    world.moved(clarify, 'in-progress', 'needs-clarification', 31)

    world.comment(person, 'Picked up', 1)
    world.moved(person, 'ready', 'in-progress', 2)
    world.moved(person, 'in-progress', 'needs-clarification', 40, actor='alice')

    parts = sections(world.text())

    assert parts['Built and verified'] == [f'- {name(verified)}']
    assert parts['Built and not verified'] == [
        f'- {name(earlier)}',
        f'- {name(failing)}: verification failed',
        f'- {name(unverified)}',
    ]
    owner = parts['Needs the owner']
    assert owner[:3] == [
        f'- {name(failed)}, failed: turn_cap: 40 turns',
        f'- {name(clarify)}, needs-clarification: Which database should the import use?',
        f'- {name(person)}, needs-clarification: no reason is recorded',
    ]
    criteria = '\n'.join(owner[3:])
    assert '- ambiguous: It is fast' in criteria
    assert '  - Reading: under a second' in criteria and '  - Reading: faster than before' in criteria
    assert '- unverifiable: It works offline' in criteria
    assert '- fail: It keeps the old rows' in criteria
    assert 'It imports a file' not in criteria
    assert len([line for line in owner[3:] if not line.startswith('  ')]) == 3
    assert parts['Cancelled'] == [f'- {name(cancelled)}']


def test_a_verdict_recorded_after_the_ending_and_before_the_report_counts(lib):
    world = World()
    late = world.subtask('Verified after the ending', 'done')
    world.pull_request(late, 7, 1)
    world.verification(f'Verify pull request: {REPO}/7', 'pass', 61, report=[])

    parts = sections(world.text())

    assert parts['Built and verified'] == [f'- {name(late)}']
    assert parts['Built and not verified'] == ['none']


def test_a_verdict_recorded_after_the_report_does_not_change_the_report_already_made(lib):
    world = World()
    late = world.subtask('Verified after the report', 'done')
    world.pull_request(late, 7, 1)

    made = world.text()
    world.verification(f'Verify pull request: {REPO}/7', 'pass', 61, report=[])

    assert sections(made)['Built and verified'] == ['none']
    assert sections(made)['Built and not verified'] == [f'- {name(late)}']
    again = sections(world.text())
    assert again['Built and verified'] == [f'- {name(late)}']
    assert again['Built and not verified'] == ['none']


def test_a_story_verdict_on_a_subtask_before_it_last_became_done_does_not_count(lib):
    world = World()
    redone = world.subtask('Done again', 'done')
    world.verification(f'Verify story: {redone}', 'pass', 10, report=[])
    world.moved(redone, 'done', 'in-progress', 11)
    world.moved(redone, 'in-progress', 'done', 20)

    assert sections(world.text())['Built and not verified'] == [f'- {name(redone)}']


def test_the_story_s_own_verification_moves_no_subtask_and_adds_its_criteria(lib):
    world = World()
    done = world.subtask('Built', 'done')
    check = world.verification(f'Verify story: {world.story}', 'pass', 10, report=[
        {'criterion': 'It reads well', 'verdict': 'ambiguous', 'readings': ['to a person', 'to a parser']}])

    parts = sections(world.text())

    assert parts['Built and not verified'] == [f'- {name(done)}']
    assert parts['Needs the owner'] == [
        f'- ambiguous: It reads well (from the verification {name(check)} of the story)',
        '  - Reading: to a person',
        '  - Reading: to a parser',
    ]


def test_a_verdict_with_no_report_names_its_verification_item(lib):
    world = World()
    done = world.subtask('Verified before the upgrade', 'done')
    world.pull_request(done, 9, 1)
    check = world.verification(f'Verify pull request: {REPO}/9', 'pass', 10)

    parts = sections(world.text())

    assert parts['Built and verified'] == [f'- {name(done)}']
    [line] = parts['Needs the owner']
    assert name(check) in line and 'no criteria' in line


def test_a_reason_is_cut_to_500_characters(lib):
    world = World()
    failed = world.subtask('Long reason', 'failed')
    world.comment(failed, 'x' * 600, 5)

    [line] = sections(world.text())['Needs the owner']
    assert line == f'- {name(failed)}, failed: ' + 'x' * 500


# ---------------------------------------------------------------------------
# 6.3 The right pauses are listed, and the others are not
# ---------------------------------------------------------------------------

def test_6_3_the_pauses_that_overlap_the_run_are_listed_with_their_last_reset(lib):
    world = World()
    subtask = world.subtask('Built', 'done')
    world.step(subtask, 10)

    world.pause(run_report.PAUSED, 1, 3)                     # ended before the first step
    world.pause(run_report.RESUMED, 1, 4, ended=5)
    world.pause(run_report.PAUSED, 20, 25)                   # inside the time
    world.pause(run_report.RESUMED, 20, 30, ended=31)
    world.pause(run_report.PAUSED, 21, 26, project='other-project')
    world.pause(run_report.PAUSED, 50, 70)                   # not resumed yet
    world.pause(run_report.PAUSED, 65, 80)                   # after the ending

    assert sections(world.text())['Pauses'] == [
        f'- From {run_report.utc(world.at(20))}, last known reset at {run_report.utc(world.at(30))}',
        f'- From {run_report.utc(world.at(50))}, last known reset at {run_report.utc(world.at(70))}',
    ]


def test_a_pause_that_began_before_the_first_step_and_lasted_into_it_is_listed(lib):
    world = World()
    subtask = world.subtask('Built', 'done')
    world.step(subtask, 10)
    world.pause(run_report.PAUSED, 5, 9)
    world.pause(run_report.RESUMED, 5, 12, ended=12)

    assert sections(world.text())['Pauses'] == [
        f'- From {run_report.utc(world.at(5))}, last known reset at {run_report.utc(world.at(12))}']


# ---------------------------------------------------------------------------
# 6.4 The report's tokens equal REQ-03's
# ---------------------------------------------------------------------------

def test_6_4_the_tokens_equal_the_story_total(lib):
    world = World()
    first = world.subtask('First', 'done')
    second = world.subtask('Second', 'failed')
    below = new_item(type='task', parentId=second)
    world.step(first, 1, tokens=counts(1200, 345, 6789, 10))
    world.step(first, 3, tokens=None)
    world.step(second, 5, tokens=counts(3, 4, 5, 6, complete=False))
    world.step(below, 7, tokens=counts(10, 20, 30, 40))
    world.step(world.story, 9, tokens=counts(1, 1, 1, 1))

    total = token_totals.story_total(WorkItem.objects.get(id=world.story))
    assert total == {'input': 1214, 'output': 370, 'cacheWrite': 6825, 'cacheRead': 57, 'unknownSteps': 2}
    assert sections(world.text())['Tokens'] == [
        'Input 1214, output 370, cache write 6825, cache read 57. Unknown steps: 2.']
    assert sections(world.text())['Tokens'] == [run_report.token_line(total)]


def test_the_report_writes_nothing(lib):
    world = World()
    world.subtask('Built', 'done')
    tables = (WorkItem, WorkItemComment, WorkItemHistory, ThreadValue, ProjectActivity)
    before = [table.objects.count() for table in tables]

    world.text()

    assert [table.objects.count() for table in tables] == before

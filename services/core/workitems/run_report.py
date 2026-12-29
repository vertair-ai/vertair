"""
Build Cost Telemetry REQ-06: the text of a story's run report.

``text(story, ended_at)`` returns the body of the comment that C4 posts on the
story by the author ``system``. It writes nothing: it posts no comment and
takes no lock, so the caller holds whatever lock it needs.

The report has seven parts, in this order, and an empty part says "none":

1. **Built and verified.** Each ``done`` subtask whose verdict is ``pass``.
2. **Built and not verified.** Each other ``done`` subtask. One whose verdict
   is ``fail`` is marked "verification failed".
3. **Needs the owner.** Each ``failed`` or ``needs-clarification`` subtask with
   its reason. Then each criterion that a verdict did not pass, with its
   verdict and, for an ambiguous one, its readings.
4. **Cancelled.** Each cancelled subtask.
5. **Local fixes to upstream.** A fixed sentence.
6. **Pauses.** Each pause with its start and its last known reset time, in UTC.
7. **Tokens.** The story's total of REQ-03 (``token_totals.story_total``),
   with its number of unknown steps.

A subtask is a direct child of the story, named by its display name and id.
A status is read by its baseline, so a custom status counts as the minimum
status it stands for. A deleted item counts nowhere.

**A subtask's verdict** is the newest ``qe-verdict`` value recorded when the
text is made, on the thread of a Quality Engineer work item of the story's
project whose summary names the subtask in one of two of ScrumMaster's forms
(``services/scrummaster/src/verifications.js``). It is not bounded by
``ended_at``: the report can be written after the ending, and a verdict
recorded between the two counts. A verdict recorded after the text is made
does not change the text already made. The time of a verdict is the
``updated_at`` of its ``qe-verdict`` value.

- ``Verify pull request: <url>`` counts when the URL is the subtask's newest
  recorded pull request. Both are normalized by ``store.normalize_reference``.
- ``Verify story: <id>`` counts when the id is the subtask's and the verdict
  was recorded after the subtask last became ``done``.
- ``Verify release: <id>`` names no subtask and is ignored.

An item that verifies the story itself (``Verify story: <story id>``) moves no
subtask, but the criteria that its newest verdict did not pass go under "Needs
the owner" too.

**The criteria** come from the ``qe-report`` value beside the verdict, which
the tool stores before the verdict. A report recorded after its verdict
belongs to a later run that recorded no verdict, so it is not read. For a
verdict with no report beside it, recorded before the upgrade, the report names
the verification item instead.

**The reason of a subtask** is the newest comment written on it since its
previous status change (the change before the one that set its current
status), cut to 500 characters. Without one, a ``failed`` subtask takes the
reason on its thread's last ended step. Otherwise no reason is recorded.

**A pause belongs to the report** when it overlaps the time from the first
step on a subtask's thread to ``ended_at``. The ``dispatch-paused`` and
``dispatch-resumed`` activity rows of the story's project are paired by the
pause's start. A pause with no resume row yet shows the reset time known at
its start, and is taken to last until now.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone as dt_timezone
from typing import Any, Optional

from django.utils.dateparse import parse_datetime

from . import project_config, registry, status_vocabulary, token_totals
from .models import (ProjectActivity, ThreadStep, ThreadValue, WorkItem, WorkItemArtifact, WorkItemComment,
                     WorkItemHistory)

HEADINGS = ('Built and verified', 'Built and not verified', 'Needs the owner', 'Cancelled',
            'Local fixes to upstream', 'Pauses', 'Tokens')
NONE = 'none'
VERIFICATION_FAILED = 'verification failed'
LOCAL_FIXES = ('None are recorded. Whoever made a local fix to an upstream project can add it as a comment '
               'on this story.')
REASON_LIMIT = 500
NO_REASON = 'no reason is recorded'

# The Quality Engineer's agent id (``story_gate.QUALITY_ENGINEER``), and the
# two summary forms that name a subtask (verifications.js). The summary is
# stripped first, as ScrumMaster strips it.
QUALITY_ENGINEER = 'quality-engineer-agent'
VERIFY_PULL_REQUEST = re.compile(r'^Verify pull request: (\S+)$')
VERIFY_STORY = re.compile(r'^Verify story: (\S+)$')
VERDICT_KEY = 'qe-verdict'
REPORT_KEY = 'qe-report'

PAUSED = 'dispatch-paused'
RESUMED = 'dispatch-resumed'


@dataclass
class Verdict:
    """One counted verdict: the verification item, the verdict, when it was
    recorded, and the report beside it (None when there is none)."""

    check: WorkItem
    value: str
    recorded_at: datetime
    report: Optional[list] = None


@dataclass
class Pause:
    started_at: datetime
    reset_at: Optional[datetime] = None
    ended_at: Optional[datetime] = None
    resumed: bool = False


def text(story: WorkItem, ended_at: datetime) -> str:
    """The run report's body for ``story`` at ``ended_at``. Writes nothing."""
    from . import store

    subtasks = list(WorkItem.objects.filter(parent_id=story.id).order_by('created_at', 'id'))
    custom_statuses = project_config.get_custom_statuses(story.project)
    baseline = {item.id: status_vocabulary.baseline_of(item.status, custom_statuses) for item in subtasks}
    history = _status_history(subtasks, ended_at)
    verdicts = _verdicts(story, subtasks, history, custom_statuses, store.normalize_reference)
    reasons = _reasons([item for item in subtasks if baseline[item.id] in ('failed', 'needs-clarification')],
                       baseline, history, ended_at)

    verified, unverified, owner, cancelled = [], [], [], []
    for item in subtasks:
        status = baseline[item.id]
        verdict = verdicts.get(item.id)
        if status == 'done':
            if verdict is not None and verdict.value == 'pass':
                verified.append(f'- {_name(item)}')
            elif verdict is not None and verdict.value == 'fail':
                unverified.append(f'- {_name(item)}: {VERIFICATION_FAILED}')
            else:
                unverified.append(f'- {_name(item)}')
        elif status in ('failed', 'needs-clarification'):
            owner.append(_bullet(f'{_name(item)}, {status}: {reasons[item.id]}'))
        elif status == 'cancelled':
            cancelled.append(f'- {_name(item)}')

    for item in subtasks:
        if item.id in verdicts:
            owner.extend(_criteria_lines(verdicts[item.id], f'the subtask {_name(item)}'))
    if story.id in verdicts:
        owner.extend(_criteria_lines(verdicts[story.id], 'the story'))

    pauses = [pause_line(pause) for pause in _pauses(story, subtasks, ended_at)]
    tokens = [token_line(token_totals.story_total(story))]

    parts = (verified, unverified, owner, cancelled, [LOCAL_FIXES], pauses, tokens)
    lines = [f'Run report for the story {_name(story)}, at {utc(ended_at)}.']
    for heading, body in zip(HEADINGS, parts):
        lines += ['', f'{heading}:', *(body or [NONE])]
    return '\n'.join(lines)


def token_line(total: dict) -> str:
    """The Tokens part's line for one REQ-03 total."""
    return (f'Input {total["input"]}, output {total["output"]}, cache write {total["cacheWrite"]}, '
            f'cache read {total["cacheRead"]}. Unknown steps: {total["unknownSteps"]}.')


def pause_line(pause: Pause) -> str:
    """The Pauses part's line for one pause."""
    return f'- From {utc(pause.started_at)}, last known reset at {utc(pause.reset_at)}'


def utc(moment: Optional[datetime]) -> str:
    """A time as the report writes it, in UTC to the second."""
    if moment is None:
        return 'unknown'
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=dt_timezone.utc)
    return moment.astimezone(dt_timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')


# ---------------------------------------------------------------- naming

def _name(item: WorkItem) -> str:
    return f'{item.display_name} ({item.id})'


def _bullet(body: str, indent: str = '') -> str:
    """One bullet. Later lines of a text that has several are indented under
    it, so a quoted comment stays inside its bullet."""
    first, *rest = str(body).split('\n')
    return '\n'.join([f'{indent}- {first}', *(f'{indent}  {line}' for line in rest)])


# ---------------------------------------------------------------- history

def _status_history(subtasks: list[WorkItem], ended_at: datetime) -> dict:
    """Each subtask's status rows up to ``ended_at``, newest first. One query."""
    rows: dict = {item.id: [] for item in subtasks}
    if not rows:
        return rows
    for row in WorkItemHistory.objects.filter(
            work_item_id__in=list(rows), field='status', occurred_at__lte=ended_at).order_by('-occurred_at', '-id'):
        rows[row.work_item_id].append(row)
    return rows


def _last_became_done(rows: list, custom_statuses) -> Optional[datetime]:
    """When the newest of these rows (newest first) moved the item into
    ``done`` from another baseline, or None."""
    for row in rows:
        old = status_vocabulary.baseline_of(row.old_value, custom_statuses) if row.old_value else None
        if status_vocabulary.baseline_of(row.new_value, custom_statuses) == 'done' and old != 'done':
            return row.occurred_at
    return None


# ---------------------------------------------------------------- verdicts

def _as_id(text_id: str) -> Optional[uuid.UUID]:
    try:
        return uuid.UUID(text_id)
    except ValueError:
        return None


def _verdicts(story: WorkItem, subtasks: list[WorkItem], history: dict, custom_statuses, normalize) -> dict:
    """The counted verdict of each subtask that has one, and of the story
    itself, keyed by the item's id."""
    checks = list(WorkItem.objects.filter(project=story.project, assignee_agent_id=QUALITY_ENGINEER))
    if not checks:
        return {}
    values: dict = {}
    for row in ThreadValue.objects.filter(thread_id__in=[str(check.id) for check in checks],
                                          key__in=(VERDICT_KEY, REPORT_KEY)):
        values.setdefault(row.thread_id, {})[row.key] = row

    # The newest recorded pull request of each subtask, normalized.
    newest_pull_request: dict = {}
    for row in WorkItemArtifact.objects.filter(
            work_item_id__in=[item.id for item in subtasks], artifact_type='pull_request').order_by('created_at', 'id'):
        newest_pull_request[row.work_item_id] = normalize(row.reference)
    by_pull_request: dict = {}
    for item_id, reference in newest_pull_request.items():
        if reference:
            by_pull_request.setdefault(reference, []).append(item_id)
    done_at = {item.id: _last_became_done(history[item.id], custom_statuses) for item in subtasks}

    found: dict = {}
    for check in checks:
        recorded = values.get(str(check.id), {})
        verdict_row = recorded.get(VERDICT_KEY)
        if verdict_row is None or not isinstance(verdict_row.value, str):
            continue
        report_row = recorded.get(REPORT_KEY)
        report = report_row.value if (report_row is not None and report_row.updated_at <= verdict_row.updated_at
                                      and isinstance(report_row.value, list)) else None
        verdict = Verdict(check, verdict_row.value, verdict_row.updated_at, report)

        summary = str(check.display_name or '').strip()
        named: list = []
        pull = VERIFY_PULL_REQUEST.match(summary)
        if pull:
            named = by_pull_request.get(normalize(pull.group(1)), [])
        story_form = VERIFY_STORY.match(summary)
        if story_form:
            target = _as_id(story_form.group(1))
            if target == story.id:
                named = [story.id]
            elif target in done_at and done_at[target] is not None and verdict.recorded_at > done_at[target]:
                named = [target]
        for item_id in named:
            if item_id not in found or found[item_id].recorded_at < verdict.recorded_at:
                found[item_id] = verdict
    return found


def _criteria_lines(verdict: Verdict, subject: str) -> list[str]:
    """Each criterion that the verdict did not pass, with its verdict and an
    ambiguous one's readings. A verdict with no report beside it names its
    verification item instead."""
    where = f'verification {_name(verdict.check)} of {subject}'
    if verdict.report is None:
        return [_bullet(f'The {where} recorded "{verdict.value}" with no criteria beside it: '
                        'read its comments for the criteria it did not pass.')]
    lines = []
    for entry in verdict.report:
        if not isinstance(entry, dict):
            continue
        word, criterion = entry.get('verdict'), entry.get('criterion')
        if not isinstance(word, str) or word == 'pass' or not isinstance(criterion, str):
            continue
        lines.append(_bullet(f'{word}: {criterion.strip()} (from the {where})'))
        readings = entry.get('readings')
        if word == 'ambiguous' and isinstance(readings, list):
            lines += [_bullet(f'Reading: {reading.strip()}', '  ')
                      for reading in readings if isinstance(reading, str) and reading.strip()]
    return lines


# ---------------------------------------------------------------- reasons

def _reasons(items: list[WorkItem], baseline: dict, history: dict, ended_at: datetime) -> dict:
    """The reason of each ``failed`` or ``needs-clarification`` subtask."""
    if not items:
        return {}
    # The previous status change: the row before the newest. With one row
    # only, every comment is since it.
    since = {item.id: (history[item.id][1].occurred_at if len(history[item.id]) > 1 else None) for item in items}
    newest: dict = {}
    for comment in WorkItemComment.objects.filter(
            work_item_id__in=list(since), created_at__lte=ended_at).order_by('created_at', 'id'):
        start = since[comment.work_item_id]
        if start is None or comment.created_at > start:
            newest[comment.work_item_id] = comment.body

    details: dict = {}
    failed = [str(item.id) for item in items if item.id not in newest and baseline[item.id] == 'failed']
    if failed:
        for thread_id, detail in ThreadStep.objects.filter(
                thread_id__in=failed, ended_at__isnull=False, ended_at__lte=ended_at,
        ).order_by('ended_at', 'seq').values_list('thread_id', 'detail'):
            details[thread_id] = detail

    reasons = {}
    for item in items:
        if item.id in newest:
            reasons[item.id] = str(newest[item.id]).strip()[:REASON_LIMIT]
            continue
        detail = details.get(str(item.id))
        reason = detail.get('reason') if isinstance(detail, dict) else None
        if isinstance(reason, str) and reason.strip():
            reason = reason.strip()
            diagnostic = detail.get('diagnostic')
            if isinstance(diagnostic, str) and diagnostic.strip():
                reason = f'{reason}: {diagnostic.strip()}'
            reasons[item.id] = reason[:REASON_LIMIT]
        else:
            reasons[item.id] = NO_REASON
    return reasons


# ---------------------------------------------------------------- pauses

def _moment(value: Any) -> Optional[datetime]:
    """An ISO 8601 time from an activity row's detail. One without an offset
    is UTC. Anything else is None."""
    try:
        parsed = parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        return None
    if parsed is None:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt_timezone.utc)


def _pauses(story: WorkItem, subtasks: list[WorkItem], ended_at: datetime) -> list[Pause]:
    """The pauses of the story's project that overlap the time from the first
    step on a subtask's thread to ``ended_at``, by their start."""
    if not subtasks:
        return []
    first = ThreadStep.objects.filter(thread_id__in=[str(item.id) for item in subtasks]).order_by(
        'started_at').values_list('started_at', flat=True).first()
    if first is None:
        return []
    pauses: dict = {}
    rows = ProjectActivity.objects.filter(
        project=registry.normalize_project_name(story.project), kind__in=(PAUSED, RESUMED),
    ).order_by('occurred_at', 'id')
    for row in rows:
        detail = row.detail if isinstance(row.detail, dict) else {}
        started_at = _moment(detail.get('startedAt'))
        if started_at is None:
            continue
        pause = pauses.setdefault(started_at, Pause(started_at))
        reset_at = _moment(detail.get('resetAt'))
        if row.kind == RESUMED:
            pause.resumed = True
            pause.ended_at = _moment(detail.get('endedAt'))
            pause.reset_at = reset_at or pause.reset_at
        elif not pause.resumed:
            pause.reset_at = reset_at or pause.reset_at
    return [pause for _start, pause in sorted(pauses.items())
            if pause.started_at <= ended_at and (pause.ended_at is None or pause.ended_at >= first)]

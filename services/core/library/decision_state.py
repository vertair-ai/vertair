"""
What Core's stored rows say about a decision, for the library API's reads and
writes (Work Item Modal REQ-03, REQ-05).

A **decision** is a work item with a User Assignee that a ``records`` link
points to, from its record task (PM Agents REQ-17). It is closed when its
baseline status is terminal (``done``, ``cancelled`` or ``failed``), so a
project's custom status counts as the baseline it declares, and open
otherwise.

The reads: ``decisions`` and ``open_decisions`` give the decisions as a query,
and ``all_record_tasks`` gives every record task as one: a work item that is
not deleted with a ``records`` link to a decision that is not deleted. The
lists and the search leave those out, so a person sees one item for each
decision (BF-126); ``record_tasks`` gives one item's record tasks.

A comment by the decision's User Assignee moves a ``proposed`` record task to
``ready`` (``store._ready_record_tasks_on_answer``), whatever the decision's
own status. A free comment would then count as an answer, so
``comment_refusal`` refuses one on an open decision and on a closed one that
still has a ``proposed`` record task. That test reads the task's stored
status, as the code it guards against does.

A settling answer, an own answer or one that names an option without a
mark, moves an open decision to ``in-progress`` in the comment's
transaction (decision-status.md REQ-03, REQ-11,
``store._send_back_on_answer``), so a decision at ``ready`` has no answer
yet. Both closes, the stored record and "Mark done", work from there.

A decision **went back** (decision-status.md REQ-07) when its baseline
status is ``needs-clarification`` and none of its record tasks is
``proposed``: the answer settled nothing, so the decision is with the asker.
A person who sets an unanswered decision to ``needs-clarification`` by hand
has not sent it back, because its record task is still ``proposed``.
``went_back`` asks this of one decision and ``went_back_decisions`` gives
every such decision as a query.

The marker lines of a description and the start of an own answer are here
too, so every module that reads a decision's text reads the same lines.

**Lock order.** A write that depends on these facts takes its locks with
``lock_with_record_tasks``: the work item's row, then each record task's row
in order of id.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass

from django.db.models import Exists, F, Func, OuterRef, Q, TextField, Value
from django.urls.converters import UUIDConverter

from workitems import status_vocabulary, store, write_gate
from workitems.models import ProjectStatusConfig, WorkItem, WorkItemLink
from workitems.status_vocabulary import MINIMUM_STATUSES, TERMINAL_STATUSES

OPEN = 'open'
CLOSED = 'closed'
# decision-status.md REQ-07: the baseline of a decision that went back.
SENT_BACK_STATUS = 'needs-clarification'
# decision-status.md REQ-03, REQ-11: the status a settling answer moves an
# open decision to, until its record is stored or it is marked done. A
# decision at `ready` has no answer yet.
ANSWERED_STATUS = 'in-progress'

# Decision Card REQ-14: the fixed start of an own answer's comment. It keeps
# an answer such as "2 containers at most" from being read as option 2.
OWN_ANSWER_START = 'Own answer: '

# Decision Card REQ-02: the marker lines that may lead a description.
# PostgreSQL's `^` matches at the start of the text only, so a later line
# never counts, and `substring` returns the one capturing group.
RE_PRESENTS_LINE = rf'Re-presents: ({UUIDConverter.regex})[ \t]*\r?(?:\n|$)'
RE_PRESENTS_MARKER = rf'(?i)^Question key: {UUIDConverter.regex}[ \t]*\r?\n{RE_PRESENTS_LINE}'


@dataclass(frozen=True)
class CommentRefusal:
    error: str
    message: str


OPEN_DECISION = CommentRefusal(
    'OPEN_DECISION', 'This is an open decision. Answer it instead of commenting on it.')
RECORD_TASK_PROPOSED = CommentRefusal(
    'RECORD_TASK_PROPOSED', 'This decision is closed, but its record task has not started. '
                            'A comment now could be recorded as its answer.')


def record_tasks(work_item_id, *, lock: bool = False) -> list[WorkItem]:
    """The work items that a ``records`` link joins to this one, in order of
    id; with ``lock``, their rows are locked in that order."""
    ids = list(WorkItemLink.objects.filter(
        to_work_item_id=work_item_id, link_type=store.RECORDS_LINK_TYPE,
    ).values_list('from_work_item_id', flat=True))
    rows = WorkItem.objects.select_for_update() if lock else WorkItem.objects
    return list(rows.filter(id__in=ids).order_by('id'))


def lock_with_record_tasks(work_item_id) -> tuple[WorkItem | None, list[WorkItem]]:
    """The work item and its record tasks, locked in the one order every
    write takes them; ``(None, [])`` when there is no such item. Call it
    inside a transaction. The lock on the item's row also holds back a new
    ``records`` link to it, whose foreign key needs that row."""
    item = WorkItem.objects.select_for_update().filter(id=work_item_id).first()
    if item is None:
        return None, []
    return item, record_tasks(work_item_id, lock=True)


def decision_state(item: WorkItem, tasks: list[WorkItem]) -> str | None:
    """``OPEN`` or ``CLOSED`` for a decision, None for any other item.
    ``tasks`` are the item's record tasks."""
    if not tasks or item.assignee_user_id is None:
        return None
    return CLOSED if store.work_item_baseline(item) in TERMINAL_STATUSES else OPEN


def decisions():
    """Every decision, open or closed, as a query."""
    return WorkItem.objects.filter(
        # BF-042: a deleted record task does not make its item a decision.
        Exists(WorkItemLink.objects.filter(to_work_item_id=OuterRef('id'), link_type=store.RECORDS_LINK_TYPE,
                                           from_work_item__deleted_at__isnull=True)),
        assignee_user__isnull=False,
    )


def all_record_tasks():
    """Every record task, as a query: a work item that is not deleted with an
    outgoing ``records`` link to a decision, as ``decisions`` selects it.
    ``WorkItem.objects`` and ``decisions`` leave out deleted items."""
    return WorkItem.objects.filter(Exists(WorkItemLink.objects.filter(
        from_work_item_id=OuterRef('id'), link_type=store.RECORDS_LINK_TYPE,
        to_work_item_id__in=decisions().values('id'))))


def open_decisions():
    """The decisions ``decision_state`` calls ``OPEN``, as a query."""
    declared_terminal = ProjectStatusConfig.objects.filter(
        project=OuterRef('project'), status=OuterRef('status'), baseline_status__in=TERMINAL_STATUSES)
    return decisions().exclude(
        Q(status__in=TERMINAL_STATUSES) | (~Q(status__in=MINIMUM_STATUSES) & Exists(declared_terminal)))


def comment_refusal(item: WorkItem, tasks: list[WorkItem]) -> CommentRefusal | None:
    """Why the comment write refuses this item, or None when it is
    commentable."""
    state = decision_state(item, tasks)
    if state == OPEN:
        return OPEN_DECISION
    if state == CLOSED and any(task.status == 'proposed' for task in tasks):
        return RECORD_TASK_PROPOSED
    return None


def re_presenters(ids) -> dict:
    """The latest created decision that re-presents each of ``ids``."""
    named = Func(F('description'), Value(RE_PRESENTS_MARKER), function='substring', output_field=TextField())
    rows = (decisions().annotate(re_presents=Func(named, function='lower'))
            .filter(re_presents__in=[str(one) for one in ids])
            .order_by('created_at', 'id').values_list('re_presents', 'id'))
    return {uuid.UUID(earlier): later for earlier, later in rows if earlier != str(later)}


def went_back(item: WorkItem, tasks: list[WorkItem], custom_statuses=None) -> bool:
    """decision-status.md REQ-07: whether the decision went back to the
    asker. ``tasks`` are all of its record tasks. ``custom_statuses`` are the
    rows of ``ProjectStatusConfig`` of the item's project, for a caller that
    has read them already; without them the project's statuses are read."""
    if not tasks or item.assignee_user_id is None:
        return False
    if custom_statuses is None:
        baseline = store.work_item_baseline(item)
    else:
        baseline = status_vocabulary.baseline_of(item.status, custom_statuses)
    return baseline == SENT_BACK_STATUS and not any(task.status == 'proposed' for task in tasks)


def went_back_decisions():
    """The decisions ``went_back`` is true for, as a query. A project's own
    status counts as the baseline it declares, as in ``open_decisions``."""
    declared_sent_back = ProjectStatusConfig.objects.filter(
        project=OuterRef('project'), status=OuterRef('status'), baseline_status=SENT_BACK_STATUS)
    proposed_task = WorkItemLink.objects.filter(
        to_work_item_id=OuterRef('id'), link_type=store.RECORDS_LINK_TYPE,
        from_work_item__deleted_at__isnull=True, from_work_item__status='proposed')
    return decisions().filter(
        Q(status=SENT_BACK_STATUS) | (~Q(status__in=MINIMUM_STATUSES) & Exists(declared_sent_back)),
    ).exclude(Exists(proposed_task))


# decision-status.md REQ-03: the option an answer names, the rule of
# `namedOption` in `ui/src/views/decisions/optionsTable.ts`. Nine digits at
# most, so that a very long number cannot raise an error.
_NAMED_OPTION = re.compile(r'\s*(?:option\s+)?([0-9]{1,9})(?![A-Za-z0-9_]|[.,][0-9])', re.IGNORECASE)


def named_option(text) -> int | None:
    """decision-status.md REQ-03: the number of the option that an answer's
    text starts with, alone or as ``option N``; None for an own answer and
    for a text that names no option."""
    if not isinstance(text, str) or text.startswith(OWN_ANSWER_START):
        return None
    match = _NAMED_OPTION.match(text)
    return int(match.group(1)) if match else None


WENT_BACK_TEXT = 'This decision went back to the asker, so it cannot be marked done.'
UNANSWERED_TEXT = 'This decision has no answer yet, so it cannot be marked done.'
CANCELLED_TEXT = 'This decision is cancelled, so it cannot be marked done.'
RECORD_CLOSES_TEXT = ('Vertair closes a decision when it stores the record of the answer, '
                      'or its assignee marks it done in the Vertair UI.')


def done_refusal(item: WorkItem, origin: str, *, recording: bool = False) -> str | None:
    """decision-status.md REQ-05: why the move of ``item`` to ``done`` is
    refused, or None when it is allowed. An item that is no decision is never
    refused here. A decision that went back is refused for every origin. One
    with a ``proposed`` record task, or whose baseline is ``cancelled``, is
    refused for every origin except ``ADMIN_UI``, which keeps its right to
    close them. Any other decision closes for a person ("Mark done" and the
    administration form, both ``ADMIN_UI``) and for ``recording``, which only
    ``store.record_decision`` passes: no command, no outside call and no
    rollup closes a decision. The caller holds the item's row."""
    tasks = record_tasks(item.id)
    if decision_state(item, tasks) is None:
        return None
    if went_back(item, tasks):
        return WENT_BACK_TEXT
    if origin == write_gate.Origins.ADMIN_UI:
        return None
    if any(task.status == 'proposed' for task in tasks):
        return UNANSWERED_TEXT
    if store.work_item_baseline(item) == 'cancelled':
        return CANCELLED_TEXT
    return None if recording else RECORD_CLOSES_TEXT

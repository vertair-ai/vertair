"""
Build Cost Telemetry REQ-05: a story gets one run report at each ending.

``check(work_item_id)`` is called in the transaction of the write that caused
it, at two moments: after every recorded status change
(``store._apply_status_change``, after its four other calls) and after a
step's end on a work item's thread (``store.end_thread_step``). It writes the
report when both of these are true:

1. The story has at least one subtask, and all its subtasks have ended.
2. No step that carries a session is still running on the thread of the story
   or of a subtask. A child thread is not looked at.

The story is the item itself when its type is ``story``, or its direct parent
when that is a story. For any other item the check does nothing. An audit story
has a type of its own, so it gets no report.

**Order of locks.** The caller already holds the child's row. The check locks
the story's row second, and reads the subtasks only after it holds it, so of
two subtasks that end at once the second sees the first. It locks no subtask.

**The ending names the report.** The ending is the newest status-history row,
over all the subtasks, that moved a subtask from an open status to an ended
one, both by baseline. The report's source message id is
``run-report:<story id>:<history row id>``, and ``store.append_comment``
refuses a second comment with the same id. So a redelivery, a move between
ended statuses, or a restart adds no report; a subtask returned to work and
ended again, or a new subtask that ends, gives a new ending and a new report.

**The time in the report** is ``timezone.now()`` read after the story's row is
locked, not the time of the ending: a running step can delay the report, and
the report shows the statuses as they are when it is written.

**A failure does not reach the caller.** Everything runs in one savepoint. An
``Exception`` rolls back the savepoint only, is logged with the story's id (or
the item's, when the story could not be read), and the next check of the story
tries again. The status change or the step's end
that caused the check stays recorded.
"""

from __future__ import annotations

import logging
from typing import Optional

from django.db import transaction
from django.utils import timezone

from . import project_config, run_report, status_vocabulary, write_gate
from .models import ThreadStep, WorkItem, WorkItemHistory

logger = logging.getLogger(__name__)

STORY_TYPE = 'story'
AUTHOR = 'system'
ENDED_BASELINES = frozenset(('done', 'cancelled', 'failed', 'needs-clarification'))


def source_message_id(story_id, history_id) -> str:
    """The report's source message id for the ending ``history_id``."""
    return f'run-report:{story_id}:{history_id}'


def check(work_item_id) -> None:
    """Write the story's run report if its work has ended. Writes nothing for
    an item that is neither a story nor a story's direct subtask. Never raises
    an ``Exception``: a failure is logged with the story's id."""
    story_id = None
    try:
        with transaction.atomic():
            story_id = _story_id_of(work_item_id)
            if story_id is not None:
                _check_story(story_id)
    except Exception:  # noqa: BLE001 — REQ-05: a failed report MUST NOT undo the caller's write.
        logger.exception('run report: the check of %s %s failed; the next check tries again',
                         *(('item', work_item_id) if story_id is None else ('story', story_id)))


def _story_id_of(work_item_id):
    item = WorkItem.objects.filter(id=work_item_id).only('id', 'type', 'parent_id').first()
    if item is None:
        return None
    if item.type == STORY_TYPE:
        return item.id
    if item.parent_id is None:
        return None
    if WorkItem.objects.filter(id=item.parent_id, type=STORY_TYPE).exists():
        return item.parent_id
    return None


def _ended(status, custom_statuses) -> bool:
    return status_vocabulary.baseline_of(status, custom_statuses) in ENDED_BASELINES


def _check_story(story_id) -> None:
    # Trap 7: the story's row second, after the caller's child row; the
    # subtasks are read only after it is held, and none of them is locked.
    story = WorkItem.objects.select_for_update().filter(id=story_id).first()
    if story is None:
        return
    now = timezone.now()
    subtasks = list(WorkItem.objects.filter(parent_id=story.id))
    if not subtasks:
        return
    custom_statuses = project_config.get_custom_statuses(story.project)
    if not all(_ended(subtask.status, custom_statuses) for subtask in subtasks):
        return
    # A thread of a work item has the item's id as its id; a child thread has
    # another id and is not waited for.
    threads = [str(story.id)] + [str(subtask.id) for subtask in subtasks]
    if ThreadStep.objects.filter(thread_id__in=threads, ended_at__isnull=True,
                                 session__isnull=False).exclude(session='').exists():
        return
    ending = _ending(subtasks, custom_statuses)
    if ending is None:
        return
    from . import store  # store imports this module.
    store.append_comment(story.id, AUTHOR, run_report.text(story, now),
                         source_message_id=source_message_id(story.id, ending),
                         origin=write_gate.Origins.ROLLUP)


def _ending(subtasks: list[WorkItem], custom_statuses) -> Optional[object]:
    """The id of the newest status-history row, over the subtasks, that moved
    a subtask from an open status to an ended one. A row without an old value
    is the item's creation and is not an ending."""
    rows = (WorkItemHistory.objects
            .filter(work_item_id__in=[subtask.id for subtask in subtasks], field='status',
                    old_value__isnull=False)
            .order_by('-occurred_at', '-id')
            .values_list('id', 'old_value', 'new_value'))
    for row_id, old_value, new_value in rows:
        if not _ended(old_value, custom_statuses) and _ended(new_value, custom_statuses):
            return row_id
    return None

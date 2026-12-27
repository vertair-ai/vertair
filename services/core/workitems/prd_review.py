"""
The PRD review task — New PRD REQ-04.

When a task that has a ``drafts`` link (the drafting task of a PRD request)
moves to a status whose baseline is ``done``, ``needs-clarification``,
``failed`` or ``cancelled``, Core creates, in the same transaction and with
the actor ``platform:core``:

- one ``task`` under the step item, named ``PRD draft: <title>``, in status
  ``ready``, assigned to the requester (the actor of the step item's first
  history row), with no agent, so it is never dispatched;
- one link of type ``reviews`` from it to the drafting task.

The review task carries no artifact link: the drafting agent counts a child
of the step item that has a person as assignee and a link to the document as
an open decision. Its description does not copy the draft's state, question
or path, because these can change.

``store._apply_status_change`` calls ``after_status_change`` for every
recorded status change, a caller's transition, Core's rollup and a change in
the admin alike, before the parent's status is recomputed, so the step item
stays open while the review task is. The task is made through
``create_work_item`` and never through a status change, so nothing recurses.
A repeated status command changes nothing and so never reaches here.

Nothing is created:

- while an open review task for the drafting task exists; a deleted one does
  not count;
- for a move to ``cancelled`` from a status whose baseline is ``done``,
  ``needs-clarification`` or ``failed``: that stop had its review task;
- when the step item was deleted;
- when the requester can no longer be assigned; one comment on the drafting
  task then says so;
- in a project where Core does not record writes.
"""

from __future__ import annotations

import uuid
from typing import Optional

from artifacts.definition_steps import DRAFTS_LINK_TYPE, PRD_STEP_NAME_PREFIX, REVIEWS_LINK_TYPE

from . import assignment, project_config, status_vocabulary
from .audit_story import ACTOR, records_in_local_mode
from .models import WorkItem, WorkItemHistory, WorkItemLink

NAME_PREFIX = 'PRD draft: '
TASK_TYPE = 'task'
# The baselines at which a draft is finished or stopped.
STOPPED_BASELINES = ('done', 'needs-clarification', 'failed', 'cancelled')
# A move to `cancelled` from one of these only tidies up a stop that had its
# review task already.
REVIEWED_BASELINES = ('done', 'needs-clarification', 'failed')

DESCRIPTION = ('Review the PRD draft of the linked drafting task: read where it stands, then accept it, '
               'answer its question, or send it back.')


def _title(step: WorkItem) -> str:
    name = step.display_name or ''
    return name[len(PRD_STEP_NAME_PREFIX):] if name.startswith(PRD_STEP_NAME_PREFIX) else name


def _requester(step: WorkItem) -> Optional[str]:
    """The actor of the step item's first history row: who asked for it."""
    return (WorkItemHistory.objects.filter(work_item_id=step.id)
            .order_by('occurred_at', 'id').values_list('actor', flat=True).first())


def _step_of(item: WorkItem) -> Optional[WorkItem]:
    """The step item the task drafts, deleted or not; None when the task
    has no ``drafts`` link."""
    link = (WorkItemLink.objects.filter(from_work_item_id=item.id, link_type=DRAFTS_LINK_TYPE)
            .order_by('created_at', 'id').first())
    if link is None:
        return None
    return WorkItem.all_objects.filter(id=link.to_work_item_id).first()


def _open_review_exists(item: WorkItem, custom_statuses) -> bool:
    # A deleted review task is not an open one.
    linked = WorkItemLink.objects.filter(to_work_item_id=item.id, link_type=REVIEWS_LINK_TYPE,
                                         from_work_item__deleted_at__isnull=True) \
        .values_list('from_work_item__status', flat=True)
    return any(status_vocabulary.baseline_of(status, custom_statuses) not in status_vocabulary.TERMINAL_STATUSES
               for status in linked)


def _unassignable_comment(requester: Optional[str], code: str) -> str:
    who = f'"{requester}"' if requester else 'who asked for it'
    return (f'No PRD review task was created for this draft, because the requester {who} can no longer be '
            f'assigned ({code}).')


def after_status_change(item: WorkItem, old_status: Optional[str], new_status: str) -> None:
    custom_statuses = project_config.get_custom_statuses(item.project)
    new_baseline = status_vocabulary.baseline_of(new_status, custom_statuses)
    if new_baseline not in STOPPED_BASELINES:
        return
    old_baseline = status_vocabulary.baseline_of(old_status, custom_statuses) if old_status else None
    if new_baseline == 'cancelled' and old_baseline in REVIEWED_BASELINES:
        return
    step = _step_of(item)
    if step is None or step.deleted_at is not None:
        return
    if not records_in_local_mode(item.project):
        return
    if _open_review_exists(item, custom_statuses):
        return

    from .store import _append_comment_core, _create_link_core, create_work_item

    requester = _requester(step)
    verdict = (assignment.validate_assignment(item.project, None, username=requester) if requester
               else {'ok': False, 'code': assignment.UNKNOWN_USER})
    if not verdict['ok']:
        _append_comment_core(item.id, ACTOR, _unassignable_comment(requester, verdict['code']))
        return

    task_id = uuid.uuid4()
    create_work_item({
        'id': task_id, 'project': item.project, 'type': TASK_TYPE, 'parentId': step.id,
        'displayName': f'{NAME_PREFIX}{_title(step)}', 'description': DESCRIPTION,
        'status': 'ready', 'assigneeUser': requester,
    }, actor=ACTOR)
    _create_link_core(task_id, item.id, REVIEWS_LINK_TYPE, actor=ACTOR)

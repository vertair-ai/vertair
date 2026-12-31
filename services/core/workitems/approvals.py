"""
Decision and Approval Types REQ-03: the two writes of an approval.

``create`` writes the approval's work item and its record. ``answer`` writes
the answer into the record and moves the item. They are the only writers of
``WorkItemApproval``. Neither checks anything of its own: the request's and
the answer's checks, their locks and the git lock are the caller's
(``library/approvals.py``). The store's guards and the table's constraints and
trigger still apply.
"""

from __future__ import annotations

from typing import Optional

from django.db import transaction
from django.utils import timezone

from . import store
from .models import WorkItem, WorkItemApproval

_STATUS_OF_OUTCOME = {WorkItemApproval.APPROVED: 'done', WorkItemApproval.SENT_BACK: 'cancelled'}


def create(*, item_id, project: str, assignee: str, title: str, artifact_id, document_path: str, commit: str,
           sha256: str, allows: str, does_not_allow: str, actor: str, origin: str) -> WorkItem:
    """The item has the type `approval`, the status `ready`, ``title`` as its
    name, ``assignee`` (a username) as its User Assignee, no agent and no
    parent. Its description is a readable copy of the request, for the admin,
    search and Memory; nothing reads it back. Written inside the caller's
    transaction. Returns the item."""
    description = '\n'.join([
        f'Document: {document_path}',
        f'Version: {commit}',
        f'Allows: {allows}',
        f'Does not allow: {does_not_allow}',
    ])
    with transaction.atomic():
        item = store.create_work_item({
            'id': str(item_id), 'project': project, 'type': store.APPROVAL_TYPE, 'displayName': title,
            'description': description, 'status': 'ready', 'assigneeUser': assignee,
        }, actor=actor, origin=origin, approval=True)
        WorkItemApproval.objects.create(
            work_item_id=item.id, artifact_id=artifact_id, document_path=document_path, commit=commit,
            sha256=sha256, allows=allows, does_not_allow=does_not_allow, requested_by=actor,
            requested_at=timezone.now(),
        )
    return item


def answer(approval: WorkItemApproval, outcome: str, *, actor: str, origin: str,
           sentence: Optional[str] = None) -> WorkItem:
    """Records ``actor``'s answer, ``approved`` or ``sent-back`` (with its
    ``sentence``), and moves the item to `done` or `cancelled`. The caller
    already holds the git lock, the transaction and the row lock. Returns the
    item."""
    with transaction.atomic():
        approval.outcome = outcome
        approval.answered_by = actor
        approval.answered_at = timezone.now()
        approval.sentence = sentence
        # The table's check refuses an unknown outcome here, before the lookup below.
        approval.save(update_fields=['outcome', 'answered_by', 'answered_at', 'sentence'])
        return store._transition_status_core(approval.work_item_id, _STATUS_OF_OUTCOME[outcome],
                                              actor=actor, origin=origin, accepting=True)

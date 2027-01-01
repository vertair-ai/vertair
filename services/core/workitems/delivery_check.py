"""
The Delivered task — Definition Work Tracking REQ-16, Story Foundry REQ-10
and REQ-11 (v8.2).

When a work item that carries a specification link reaches ``done`` by any
path, Core's parent rollup included, Core creates one task for
``pm-drafting-agent``: type ``task``, no parent, status ``ready``, an artifact
link to the specification the item links, a work-item link of type
``delivery-check-for`` from the task to the item, and a description naming
the item, the specification and the rule the Delivered call applies.

``store._apply_status_change`` calls ``after_status_change`` for every
recorded status change, so a caller's transition and the rollup both reach
it. Nothing is created:

- for a move to any status but ``done``, or an item with no specification
  link;
- in a project whose ``agents`` list does not name ``pm-drafting-agent``
  (v8.2 audit-record Decision 4), read through the platform's assignment
  validator: the move proceeds as before;
- while a delivery-check task for the item is open, that is, not ``done``,
  ``cancelled`` or ``failed`` (REQ-11). An item moved out of ``done`` and
  back after its task closed gets a new one;
- in a project in Jira mode, where Core creates no work item of its own;
- when the linked document cannot become Delivered at that moment (Feature
  View REQ-15): the task is made only when the document is a Feature
  Specification in status In Progress whose own basis passes, or when the
  Major-version PRD that governs it (``governing_prd``) is not Delivered and
  the basis of every Feature Specification it governs passes. A replaced
  Feature Specification, one that is ``superseded`` in a row of
  ``ArtifactSupersession``, does not count for its PRD (Reshape Features
  REQ-12): it is left out of that basis, and a PRD whose every governed
  specification is replaced has no basis and gets no task. The check of the
  linked document itself does not look at its replacement. A basis passes
  as ``artifacts.delivered.basis_shortfall`` reads it, the rule
  ``require_basis_done`` applies to the Delivered call. The check never
  refuses the move.

Two moves at the same time: before it reads a basis, the check tries one
transaction-level advisory lock, ``DELIVERY_CHECK_LOCK_KEY``, and never waits
for it. A move that finds it held cannot see the holder's moves, so it creates
the task without a check of the basis; the type and the status in the two
conditions still apply. The lock is tried before the conditions of the
project and of an open task are read, so that a move which creates nothing
for one of those reasons still holds it, and is seen by the other move.
"""

from __future__ import annotations

import uuid

from django.db import connection

from artifacts.delivered import DELIVERY_CHECK_LINK, basis_shortfall
from artifacts.models import FEATURE_TYPE, PRD_TYPE, STATUS_DELIVERED, Artifact, ArtifactSupersession

from . import project_config, status_vocabulary
from .audit_story import ACTOR, RESPONSIBLE_AGENT, TASK_TYPE, records_in_local_mode, responsible_agent_for
from .models import WorkItem, WorkItemLink, WorkItemSpecificationLink

NAME_PREFIX = 'Delivered check: '

# Feature View REQ-15: the key of the transaction-level advisory lock that
# every delivery check tries before it reads a basis. Eight ASCII bytes read as
# a signed 64-bit integer, in the form of ``store.DECISION_NUMBER_LOCK_KEY``.
DELIVERY_CHECK_LOCK_KEY = int.from_bytes(b'delvchck', 'big', signed=True)
FEATURE_IN_PROGRESS = 'In Progress'


def _try_lock() -> bool:
    """True when this transaction now holds ``DELIVERY_CHECK_LOCK_KEY``, or
    held it already. Never waits."""
    with connection.cursor() as cursor:
        cursor.execute('SELECT pg_try_advisory_xact_lock(%s)', [DELIVERY_CHECK_LOCK_KEY])
        return bool(cursor.fetchone()[0])


def _passes(basis) -> bool:
    open_items, unlinked = basis_shortfall(basis)
    return not open_items and not unlinked


def _can_become_delivered(document: Artifact, *, check_basis: bool) -> bool:
    """REQ-15's two conditions. ``check_basis`` False is the case where
    another delivery check holds the lock: only the type and the status
    apply."""
    if document.document_type_id == FEATURE_TYPE and document.status == FEATURE_IN_PROGRESS:
        if not check_basis or _passes([document.pk]):
            return True
    prd = document.governing_prd
    if prd is not None and prd.document_type_id == PRD_TYPE and prd.status != STATUS_DELIVERED:
        if not check_basis:
            return True
        # Reshape Features REQ-12: a replaced Feature Specification does not
        # count, so it is left out of the basis; with none left, the PRD has
        # no basis.
        replaced = ArtifactSupersession.objects.values('superseded_id')
        governed = list(Artifact.objects.filter(governing_prd_id=prd.pk, document_type_id=FEATURE_TYPE)
                        .exclude(pk__in=replaced)
                        .order_by('pk').values_list('pk', flat=True))
        if governed and _passes(governed):
            return True
    return False


def _open_task_exists(item: WorkItem) -> bool:
    custom_statuses = project_config.get_custom_statuses(item.project)
    # BF-042: a deleted check task is not an open one.
    linked = WorkItemLink.objects.filter(to_work_item_id=item.id, link_type=DELIVERY_CHECK_LINK,
                                         from_work_item__deleted_at__isnull=True) \
        .values_list('from_work_item__status', flat=True)
    return any(status_vocabulary.baseline_of(status, custom_statuses) not in status_vocabulary.TERMINAL_STATUSES
               for status in linked)


def _description(item: WorkItem, link: WorkItemSpecificationLink) -> str:
    artifact = link.artifact
    # Feature View REQ-02: an empty requirement names the specification alone.
    requirement = f', requirement {link.requirement_id}' if link.requirement_id else ''
    return (
        f'Delivered check for "{item.display_name}" ({item.id}), which reached done.\n'
        f'Specification: {artifact.original_filename or artifact.path} ({artifact.id}){requirement}.\n'
        'Rule: the status call setting Delivered names this task as taskId and a basis (the Feature '
        'itself, or for a PRD the Features it governs). Core accepts it only if every artifact in the basis '
        'is linked by at least one work item through its specification link and every such work item is '
        'done; otherwise it refuses with delivered-condition-not-met, naming the work items not done.'
    )


def after_status_change(item: WorkItem, new_status: str) -> None:
    custom_statuses = project_config.get_custom_statuses(item.project)
    if status_vocabulary.baseline_of(new_status, custom_statuses) != 'done':
        return
    link = WorkItemSpecificationLink.objects.filter(work_item_id=item.id).select_related('artifact').first()
    if link is None:
        return
    # REQ-15: the lock before the present conditions and before any basis.
    locked = _try_lock()
    if not _can_become_delivered(link.artifact, check_basis=locked):
        return
    if not records_in_local_mode(item.project) or responsible_agent_for(item.project) is None:
        return
    if _open_task_exists(item):
        return

    from .store import _create_link_core, create_work_item

    task_id = uuid.uuid4()
    create_work_item({
        'id': task_id, 'project': item.project, 'type': TASK_TYPE,
        'displayName': f'{NAME_PREFIX}{item.display_name}', 'description': _description(item, link),
        'status': 'ready', 'assigneeAgentId': RESPONSIBLE_AGENT, 'artifactLinks': [str(link.artifact_id)],
    }, actor=ACTOR)
    _create_link_core(task_id, item.id, DELIVERY_CHECK_LINK, actor=ACTOR)

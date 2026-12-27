"""
A person's change of a work item through the library API (Act on a Work Item
REQ-03, REQ-04):

  POST /api/work-items/<id>/change    the status and the two assignees, as the
                                      session's person

The body is ``{updatedAt, status?, assigneeAgentId?, assigneeUser?}``. An
absent key leaves its field, and null clears an assignee, so each key is
tested for its presence and never for a true value. A value equal to the
item's present one is left out before the store is called, and a part with
nothing left to write calls nothing.

The refusals come in the order of REQ-03's table: the session
(``library_view``), the permission, the body, the item, the open decision,
the ``updatedAt`` comparison, the offered statuses, then the store. Each
refusal with a code answers ``{"error": "<CODE>", "message": "<text>"}``.

The item and its record tasks are locked (``decision_state``) and
``updatedAt`` is compared under that lock with the text the item's read gives
for ``updated_at``. Then the assignees are written with one call of the
store, and the status after them, in the same transaction, so that a move to
``ready`` sees the new assignee. A refusal by the store leaves the
``transaction.atomic()`` block as an error and becomes an answer outside it,
so that an assignment already written, its history row and its event are
taken back (REQ-03; the shape of ``library.prd_reviews.review``).

The checks of the permission and of the open decision are functions of their
own, because the link routes (REQ-06, REQ-07) make the same checks.
"""

from __future__ import annotations

import re

from django.db import transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from workitems import store
from workitems.models import WorkItem
from workitems.serializers import serialize_work_item
from workitems.write_gate import Origins, WriteGateRejectedError

from . import decision_state
from .decisions import Refused, _malformed
from .views import _is_storable, _json_object, library_view
from .work_item_choices import work_item_choices
from .work_items import _not_found, work_item_body

CHANGE_PERMISSION = 'workitems.change_workitem'
UPDATED_AT = 'updatedAt'
STATUS = 'status'
AGENT = 'assigneeAgentId'
USER = 'assigneeUser'
CHANGE_KEYS = {UPDATED_AT, STATUS, AGENT, USER}
# The keys that may be null, to clear an assignee.
NULLABLE_KEYS = {AGENT, USER}
# Every class the store refuses a change with. Each carries a ``code``.
STORE_REFUSALS = (store.ValidationError, store.AssignmentRejectedError, store.DependencyGateError,
                  WriteGateRejectedError)


# ------------------------------------------------- checks the link routes share

def check_may_change(request, permission: str = CHANGE_PERMISSION) -> None:
    """Refuses 403 ``MAY_NOT_CHANGE`` when the session's person lacks
    ``permission``. The link routes pass their own permission."""
    if not request.user.has_perm(permission):
        raise Refused(403, 'MAY_NOT_CHANGE', f'Changing this work item needs the permission {permission}.')


def check_not_open_decision(item: WorkItem, tasks: list[WorkItem]) -> None:
    """Refuses 409 ``OPEN_DECISION`` for an open decision. ``tasks`` are the
    item's record tasks, as ``decision_state.lock_with_record_tasks`` gives
    them."""
    if decision_state.decision_state(item, tasks) == decision_state.OPEN:
        raise Refused(409, 'OPEN_DECISION',
                      'This is an open decision. Answer it instead of changing it here.')


# ------------------------------------------------------------------- change

def _change_body(request) -> dict:
    """The body, checked: an object with known keys only, ``updatedAt``, at
    least one field, and each value of its type. A text may not be empty and
    must be storable."""
    try:
        body = _json_object(request)
    except ValueError as err:
        raise _malformed(f'The request body could not be read: {err}.') from err
    unknown = sorted(set(body) - CHANGE_KEYS)
    if unknown:
        raise _malformed(f'The request has unknown keys: {unknown}.')
    if UPDATED_AT not in body:
        raise _malformed(f'The key {UPDATED_AT} is required.')
    if not set(body) - {UPDATED_AT}:
        raise _malformed(f'The request names no field to change: give {STATUS}, {AGENT} or {USER}.')
    for key, value in body.items():
        if value is None and key in NULLABLE_KEYS:
            continue
        if not isinstance(value, str) or value == '':
            allowed = 'a text that is not empty, or null' if key in NULLABLE_KEYS else 'a text that is not empty'
            raise _malformed(f'The key {key} takes {allowed}.')
        if not _is_storable(value):
            raise _malformed(f'The key {key} holds a character that cannot be stored.')
    return body


def _assignment(item: WorkItem, body: dict) -> dict:
    """The keywords of the one ``store.assign_work_item`` call, with each
    value equal to the present one left out; empty when nothing is left. The
    store writes a history row and an event for an agent that is assigned
    again, so the equal agent is left out here."""
    write = {}
    if AGENT in body:
        agent = body[AGENT]
        if agent is None and item.assignee_agent_id is not None:
            write['clear_agent'] = True
        elif agent is not None and agent != item.assignee_agent_id:
            write['agent_id'] = agent
    if USER in body:
        present = item.assignee_user.get_username() if item.assignee_user_id is not None else None
        if body[USER] != present:
            write['user'] = body[USER]
    return write


def _change(request, caller, work_item_id) -> JsonResponse:
    """The checks in the order of REQ-03's table, then the writes. Call it
    inside a transaction: every refusal leaves it as an error."""
    check_may_change(request)
    body = _change_body(request)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    item, tasks = decision_state.lock_with_record_tasks(work_item_id)
    if item is None:
        return _not_found()
    check_not_open_decision(item, tasks)
    # REQ-04: under the lock, the text against the text the read gives.
    if body[UPDATED_AT] != serialize_work_item(item)['updated_at']:
        raise Refused(409, 'ITEM_CHANGED',
                      'This work item changed after you opened it. Read it again, then save again.')
    status = body[STATUS] if STATUS in body and body[STATUS] != item.status else None
    if status is not None and status not in work_item_choices(item.project, item.type)['statuses']:
        raise Refused(409, 'STATUS_NOT_OFFERED', f'The status {status!r} cannot be set on this work item here.')

    write = {'actor': caller.username, 'origin': Origins.ADMIN_UI}
    assignment = _assignment(item, body)
    if assignment:
        store.assign_work_item(item.id, **assignment, **write)
    if status is not None:
        store.transition_status(item.id, status, **write)
    return JsonResponse(work_item_body(WorkItem.objects.get(id=item.id), caller))


@library_view(['POST'])
def change(request, caller, work_item_id):
    """REQ-03 and REQ-04. The body is checked before the id, so the route
    takes any id and this view refuses a malformed one. The store's refusal
    is caught outside the transaction, so nothing of the request stays
    written."""
    try:
        with transaction.atomic():
            return _change(request, caller, work_item_id)
    except Refused as refusal:
        return refusal.response
    except STORE_REFUSALS as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)

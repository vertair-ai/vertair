"""
A person's change of a work item through the library API (Act on a Work Item
REQ-03, REQ-04, REQ-06, REQ-07; Complete and File a Work Item REQ-01 to
REQ-04; Features View REQ-01):

  POST   /api/work-items/<id>/change          the status, the two assignees, a
                                              story's fields and the declared
                                              lists, as the session's person
  POST   /api/work-items/<id>/links           a link between this item and
                                              another, as the session's person
  DELETE /api/work-items/<id>/links/<link id> a link of this item removed, as
                                              the session's person

The body is ``{updatedAt, status?, assigneeAgentId?, assigneeUser?, story?,
writesFiles?, writesServices?, feature?}``. An absent key leaves its field, and null
clears an assignee, so each key is tested for its presence and never for a
true value. ``story`` is an object with one or more of the five story
fields, each a text that may be empty; it is for a story only.
``writesFiles`` and ``writesServices`` are each a list of texts that are not
blank, and an empty list clears the field. ``feature`` is the id of a
document, or null to remove a story's feature link; it is for a story only.
A status or an assignee equal to
the item's present one is left out before the store is called, and a part
with nothing left to write calls nothing. The story fields and the lists are
given to the store whenever one of their keys is present: the store leaves
out equal values, and it refuses an item at ``done`` or ``cancelled`` even
when every value is equal.

The refusals come in the order of REQ-03's table: the session
(``library_view``), the permission, the body, the item, the open decision,
the approval (``IS_APPROVAL``), the ``updatedAt`` comparison, ``story`` and ``feature`` for an item that is
not a story, the offered statuses, the offered feature
(``FEATURE_NOT_OFFERED``, ``feature_refusal``), then the store. Each refusal with a code answers
``{"error": "<CODE>", "message": "<text>"}``.

The item and its record tasks are locked (``decision_state``) and
``updatedAt`` is compared under that lock with the text the item's read gives
for ``updated_at``. Then the assignees are written with one call of the
store, the story fields and the lists with one more
(``store.edit_work_item_fields``), the feature with one more
(``store.set_story_feature``), and the status last, in the same
transaction, so that a move to ``ready`` sees the new assignee and the
filled fields. A feature equal to the story's present one is left out, so
its stored requirement stays. A refusal by the store leaves the
``transaction.atomic()`` block as an error and becomes an answer outside it,
so that an assignment already written, its history row and its event are
taken back (REQ-03; the shape of ``library.prd_reviews.review``).

The checks of the permission, of the open decision and of the approval are
functions of their own, because the link routes (REQ-06, REQ-07) make the same checks.

The link routes lock the rows of both items in one ``select_for_update()``
query ordered by id, before their other checks, so that two people at the
two ends of a link wait for each other instead of deadlocking or writing the
link twice (REQ-06). The removal reads its link first to learn the two ends,
and reads it again under the lock; a link gone by then answers 404. Which
link types a person may add or remove is the routes' rule, not the store's:
``choices.linkTypes``, which ``work_item_choices`` takes from
``AFFECTS_LINKS``. A link type is the same for every project and item type,
so the add route checks it with the body, before the item is read.
"""

from __future__ import annotations

import re
import uuid

from django.db import transaction
from django.db.models import Q
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from workitems import store
from workitems.models import WorkItem, WorkItemLink, WorkItemSpecificationLink
from workitems.serializers import serialize_work_item
from workitems.write_gate import Origins, WriteGateRejectedError

from . import decision_state, document_projects
from .decisions import AFFECTS_LINKS, Refused, _malformed
from .views import _is_storable, _json_object, library_view
from .work_item_choices import STORY, work_item_choices
from .work_items import _not_found, work_item_body

CHANGE_PERMISSION = 'workitems.change_workitem'
UPDATED_AT = 'updatedAt'
STATUS = 'status'
AGENT = 'assigneeAgentId'
USER = 'assigneeUser'
STORY_KEY = 'story'
WRITES_FILES = 'writesFiles'
WRITES_SERVICES = 'writesServices'
FEATURE = 'feature'
# The keys that the store's ``edit_work_item_fields`` writes. Their values
# are not texts, so the change body checks them apart from the others.
FIELD_KEYS = {STORY_KEY, WRITES_FILES, WRITES_SERVICES}
CHANGE_KEYS = {UPDATED_AT, STATUS, AGENT, USER, *FIELD_KEYS, FEATURE}
# The keys that may be null, to clear an assignee.
NULLABLE_KEYS = {AGENT, USER}
# The five story fields: the request's keys, and the story detail's columns.
# The create route (``library.new_work_item``) shares them.
STORY_FIELDS = {
    'behavior': 'behavior',
    'acceptanceCriteria': 'acceptance_criteria',
    'constraints': 'constraints',
    'edgeCases': 'edge_cases',
    'outOfScope': 'out_of_scope',
}
# Every class the store refuses a change with. Each carries a ``code``.
STORE_REFUSALS = (store.ValidationError, store.AssignmentRejectedError, store.DependencyGateError,
                  WriteGateRejectedError)

ADD_LINK_PERMISSION = 'workitems.add_workitemlink'
REMOVE_LINK_PERMISSION = 'workitems.delete_workitemlink'
LINK_TYPE = 'linkType'
DIRECTION = 'direction'
OTHER_ITEM = 'item'
LINK_KEYS = {LINK_TYPE, DIRECTION, OTHER_ITEM}
# ``direction`` names the end of the new link at which the address's item is.
FROM = 'from'
TO = 'to'
DIRECTIONS = (FROM, TO)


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


def check_not_approval(item: WorkItem) -> None:
    """Refuses 409 ``IS_APPROVAL`` for an approval, open or closed (Decision
    and Approval Types REQ-09): only its assignee's answer changes it
    (``library.approvals``). Another item may still link to it."""
    if item.type == store.APPROVAL_TYPE:
        raise Refused(409, 'IS_APPROVAL', 'This is an approval. Its assignee approves it or sends it back.')


# ---------------------------------------------- value checks the create shares

def _feature(body: dict) -> str | None:
    """The ``feature`` of a body that has the key: the id of a document in
    small letters, or None to remove the link. Whether the item is a story,
    and whether the document may be chosen, are checked later."""
    value = body[FEATURE]
    if value is None:
        return None
    if not isinstance(value, str) or not re.fullmatch(UUIDConverter.regex, value.lower()):
        raise _malformed(f'The key {FEATURE} takes the id of a document, or null.')
    return value.lower()


def feature_refusal(project: str, document_id) -> str | None:
    """Features View REQ-01: why a story of ``project`` may not take this
    document as its feature, in words, or None when it may. A document is
    refused when it does not exist, is not a Feature Specification, does not
    belong to the story's project (Shared Library REQ-11,
    ``project_refusal``), or is replaced.
    The change route, the create route and the fill share it. The document
    the story already links is never refused: the caller decides that before
    it calls this function."""
    document = Artifact.objects.select_related('governing_prd').filter(id=document_id).first()
    if document is None:
        return f'There is no document {document_id}.'
    if document.document_type_id != FEATURE_TYPE:
        kind = document.document_type_id or 'untyped'
        return f'The document {document_id} is not a {FEATURE_TYPE}; it is {kind}.'
    refusal = project_refusal(project, document)
    if refusal is not None:
        return refusal
    if ArtifactSupersession.objects.filter(superseded_id=document.id).exists():
        return f'The document {document_id} is replaced by another document.'
    return None


def project_refusal(project: str, document: Artifact) -> str | None:
    """Shared Library REQ-11: why a story of ``project`` may not take the
    Feature Specification ``document`` by its project, in words, or None
    when the story's project is one of the document's answer
    (``document_projects.of``). The sentence names both projects; for a
    specification whose project is missing it says so and names the
    projects of its PRD. This is a check by project, never by the name of
    the library repository. ``feature_refusal`` and the store's
    ``_record_specification_link`` share it."""
    answer = document_projects.of(document)
    if project in answer.names:
        return None
    story = f'The story belongs to the project {project}'
    if answer.missing:
        return (f'{story}, and the project of the specification {document.id} is missing; '
                f'its PRD belongs to the projects {", ".join(answer.choices)}.')
    if not answer.names:
        return f'{story}, and the specification {document.id} belongs to no project.'
    return (f'{story}, and the specification {document.id} belongs to the project '
            f'{", ".join(answer.names)}.')


def _text(body: dict, key: str, *, blank: bool = True) -> str:
    """The key's value: a storable text, not blank unless ``blank``."""
    value = body[key]
    if not isinstance(value, str) or (not blank and not value.strip()):
        kind = 'a text' if blank else 'a text that is not blank'
        raise _malformed(f'The key {key} takes {kind}.')
    if not _is_storable(value):
        raise _malformed(f'The key {key} holds a character that cannot be stored.')
    return value


def _declared(body: dict, key: str) -> list[str] | None:
    """A declared list: absent, or a list of storable texts that are not
    blank. A blank path would be read as the whole repository."""
    if key not in body:
        return None
    values = body[key]
    if not isinstance(values, list):
        raise _malformed(f'The key {key} takes a list of texts.')
    for value in values:
        if not isinstance(value, str) or not value.strip():
            raise _malformed(f'The key {key} takes a list of texts that are not blank.')
        if not _is_storable(value):
            raise _malformed(f'The key {key} holds a character that cannot be stored.')
    return values


# ------------------------------------------------------------------- change

def _story_change(body: dict) -> dict | None:
    """The ``story`` of a change: None when absent, else an object with one
    or more of the five story fields and no other key, each a text that may
    be empty. Whether the item is a story is checked after the item is
    read."""
    if STORY_KEY not in body:
        return None
    story = body[STORY_KEY]
    if not isinstance(story, dict) or not story or set(story) - set(STORY_FIELDS):
        raise _malformed(f'The key {STORY_KEY} takes an object with one or more of the keys {sorted(STORY_FIELDS)}.')
    return {key: _text(story, key) for key in story}


def _change_body(request) -> dict:
    """The body, checked: an object with known keys only, ``updatedAt``, at
    least one field, and each value of its type. A text other than a story
    field may not be empty, and every text must be storable."""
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
        raise _malformed(f'The request names no field to change: give {STATUS}, {AGENT}, {USER}, '
                         f'{STORY_KEY}, {WRITES_FILES}, {WRITES_SERVICES} or {FEATURE}.')
    _story_change(body)
    _declared(body, WRITES_FILES)
    _declared(body, WRITES_SERVICES)
    if FEATURE in body:
        _feature(body)
    for key, value in body.items():
        if key in FIELD_KEYS or key == FEATURE:
            continue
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


def _fields(body: dict) -> dict:
    """The keywords of the one ``store.edit_work_item_fields`` call; empty
    when the body names none of its keys. The store leaves out equal
    values."""
    write = {}
    if STORY_KEY in body:
        write['story'] = _story_change(body)
    if WRITES_FILES in body:
        write['writes_files'] = body[WRITES_FILES]
    if WRITES_SERVICES in body:
        write['writes_services'] = body[WRITES_SERVICES]
    return write


# What ``_feature_change`` gives when the request writes no feature.
UNCHANGED_FEATURE = object()


def _feature_change(item: WorkItem, body: dict):
    """The document to write as the story's feature, None to remove the
    link, or ``UNCHANGED_FEATURE`` when the key is absent or names the link
    the story has now, so that nothing is written and a stored requirement
    stays. The present document is never refused; any other is refused 409
    ``FEATURE_NOT_OFFERED`` (REQ-01)."""
    if FEATURE not in body:
        return UNCHANGED_FEATURE
    wanted = _feature(body)
    present = (WorkItemSpecificationLink.objects.filter(work_item_id=item.id)
               .values_list('artifact_id', flat=True).first())
    if wanted == (str(present) if present is not None else None):
        return UNCHANGED_FEATURE
    if wanted is not None:
        reason = feature_refusal(item.project, wanted)
        if reason is not None:
            raise Refused(409, 'FEATURE_NOT_OFFERED', reason)
    return wanted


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
    check_not_approval(item)
    # REQ-04: under the lock, the text against the text the read gives.
    if body[UPDATED_AT] != serialize_work_item(item)['updated_at']:
        raise Refused(409, 'ITEM_CHANGED',
                      'This work item changed after you opened it. Read it again, then save again.')
    if STORY_KEY in body and item.type != STORY:
        raise _malformed(f'The key {STORY_KEY} is for a story only.')
    if FEATURE in body and item.type != STORY:
        raise _malformed(f'The key {FEATURE} is for a story only.')
    status = body[STATUS] if STATUS in body and body[STATUS] != item.status else None
    if status is not None and status not in work_item_choices(item.project, item.type, item=item)['statuses']:
        raise Refused(409, 'STATUS_NOT_OFFERED', f'The status {status!r} cannot be set on this work item here.')
    feature = _feature_change(item, body)

    write = {'actor': caller.username, 'origin': Origins.ADMIN_UI}
    assignment = _assignment(item, body)
    if assignment:
        store.assign_work_item(item.id, **assignment, **write)
    fields = _fields(body)
    if fields:
        store.edit_work_item_fields(item.id, **fields, **write)
    if feature is not UNCHANGED_FEATURE:
        store.set_story_feature(item.id, feature, **write)
    if status is not None:
        store.transition_status(item.id, status, **write)
    return JsonResponse(work_item_body(WorkItem.objects.get(id=item.id), caller))


@library_view(['POST'])
def change(request, caller, work_item_id):
    """REQ-03 and REQ-04, Complete and File a Work Item REQ-01 to
    REQ-04, and Features View REQ-01. The body is checked before the id, so the route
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


# -------------------------------------------------------------------- links

def _is_id(text: str) -> bool:
    """True for a work item's id in its written form, in capital or small
    letters."""
    return re.fullmatch(UUIDConverter.regex, text.lower()) is not None


def _link_types() -> tuple[str, ...]:
    """The link types a person may add and remove: ``choices.linkTypes``,
    which ``work_item_choices`` takes from this same constant for every
    project and item type."""
    return AFFECTS_LINKS


def _link_body(request, work_item_id: str) -> dict:
    """REQ-06's body, checked: exactly ``linkType``, ``direction`` and
    ``item``, each a storable text, an offered link type, ``from`` or ``to``,
    and an id other than the address's own, compared as ids."""
    try:
        body = _json_object(request)
    except ValueError as err:
        raise _malformed(f'The request body could not be read: {err}.') from err
    unknown = sorted(set(body) - LINK_KEYS)
    if unknown:
        raise _malformed(f'The request has unknown keys: {unknown}.')
    missing = sorted(LINK_KEYS - set(body))
    if missing:
        raise _malformed(f'The request lacks the keys {missing}.')
    for key, value in body.items():
        if not isinstance(value, str) or value == '':
            raise _malformed(f'The key {key} takes a text that is not empty.')
        if not _is_storable(value):
            raise _malformed(f'The key {key} holds a character that cannot be stored.')
    if body[LINK_TYPE] not in _link_types():
        raise _malformed(f'The key {LINK_TYPE} takes one of {list(_link_types())}.')
    if body[DIRECTION] not in DIRECTIONS:
        raise _malformed(f'The key {DIRECTION} takes {FROM!r} or {TO!r}.')
    if not _is_id(body[OTHER_ITEM]):
        raise _malformed(f'The key {OTHER_ITEM} takes the id of a work item.')
    if _is_id(work_item_id) and uuid.UUID(body[OTHER_ITEM]) == uuid.UUID(work_item_id):
        raise _malformed('A work item cannot be linked to itself.')
    return body


def _lock_ends(*ids) -> dict:
    """The live rows of the given items, locked in one statement in order of
    id, by id. A deleted or missing item is absent."""
    rows = WorkItem.objects.select_for_update().filter(id__in=ids).order_by('id')
    return {row.id: row for row in rows}


def _lock_tasks_and_check_decision(item: WorkItem) -> list[WorkItem]:
    """The address's item's record tasks, locked after the two ends, as
    ``decision_state.lock_with_record_tasks`` takes them after the item;
    then the open decision is refused."""
    tasks = decision_state.record_tasks(item.id, lock=True)
    check_not_open_decision(item, tasks)
    check_not_approval(item)
    return tasks


def _answer(item: WorkItem, caller) -> JsonResponse:
    return JsonResponse(work_item_body(WorkItem.objects.get(id=item.id), caller))


def _add_link(request, caller, work_item_id) -> JsonResponse:
    """The checks in the order of REQ-06's table, then the write. Call it
    inside a transaction."""
    check_may_change(request, ADD_LINK_PERMISSION)
    body = _link_body(request, work_item_id)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    item_id, other_id = uuid.UUID(work_item_id), uuid.UUID(body[OTHER_ITEM])
    locked = _lock_ends(item_id, other_id)
    item = locked.get(item_id)
    if item is None:
        return _not_found()
    _lock_tasks_and_check_decision(item)
    # The other item may be an open decision, because an item may wait for
    # one. Its existence and its project are the store's checks.
    ends = (item_id, other_id) if body[DIRECTION] == FROM else (other_id, item_id)
    store.create_link(*ends, body[LINK_TYPE], actor=caller.username, origin=Origins.ADMIN_UI)
    return _answer(item, caller)


@library_view(['POST'])
def add_link(request, caller, work_item_id):
    """REQ-06. A link that exists already answers 200 and writes nothing, as
    the store does. The store's refusal is caught outside the transaction."""
    try:
        with transaction.atomic():
            return _add_link(request, caller, work_item_id)
    except Refused as refusal:
        return refusal.response
    except STORE_REFUSALS as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)


def _link_of(item_id, link_id) -> WorkItemLink | None:
    """The link with this id at this item, at either end."""
    return (WorkItemLink.objects.filter(id=link_id)
            .filter(Q(from_work_item_id=item_id) | Q(to_work_item_id=item_id)).first())


def _remove_link(request, caller, work_item_id, link_id) -> JsonResponse:
    """The checks in the order of REQ-07's table, then the write. Call it
    inside a transaction."""
    check_may_change(request, REMOVE_LINK_PERMISSION)
    if not (re.fullmatch(UUIDConverter.regex, work_item_id) and re.fullmatch(UUIDConverter.regex, link_id)):
        return _not_found()
    item_id = uuid.UUID(work_item_id)
    # Read first, to learn the two ends; read again under the lock, so that a
    # link removed in between answers 404 and not the store's refusal.
    link = _link_of(item_id, link_id)
    if link is None:
        return _not_found()
    ends = (link.from_work_item_id, link.to_work_item_id)
    locked = _lock_ends(*ends)
    link = _link_of(item_id, link_id)
    # A deleted end, the address's item or the other, is absent from the lock.
    if link is None or any(end not in locked for end in ends):
        return _not_found()
    item = locked[item_id]
    _lock_tasks_and_check_decision(item)
    if link.link_type not in _link_types():
        raise Refused(409, 'LINK_NOT_REMOVABLE',
                      f'A {link.link_type!r} link is written by Vertair and cannot be removed here.')
    store.remove_link(link.id, actor=caller.username, origin=Origins.ADMIN_UI)
    return _answer(item, caller)


@library_view(['DELETE'])
def remove_link(request, caller, work_item_id, link_id):
    """REQ-07. The store's refusal is caught outside the transaction."""
    try:
        with transaction.atomic():
            return _remove_link(request, caller, work_item_id, link_id)
    except Refused as refusal:
        return refusal.response
    except STORE_REFUSALS as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)

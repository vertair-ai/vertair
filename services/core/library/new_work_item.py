"""
A person's new work item through the library API (Write a Story):

  GET  /api/work-items/new    what the form offers: the four types, and for each
                              configured project its statuses, agents, people
                              and the reason Core would refuse every item in
                              it, or null (REQ-01)
  POST /api/work-items/new    create one story, task, bug or improvement with
                              one call of the store, as the session's person (REQ-02), or
                              answer a repeat of the same request (REQ-03)

Authenticated as every library API call is (``library.auth``): a person's
session holding the library permission, else 401 with ``login``; an agent
token is refused 403 because the view names no scope. Both calls also need
``workitems.add_workitem``, as ``GET /api/prd-requests/projects`` does. Every
refusal made here carries ``error``, a fixed code, and ``message``, a
sentence for the person (``library.decisions.Refused``).

The refusals of the create come in the order of REQ-02's table: the session
(``library_view``), the permission, the body's form, the repeat (REQ-03),
the project, the type, the status that stands for ``done``, the feature
(Features View REQ-03, ``FEATURE_NOT_OFFERED``), then the store.
The repeat comes before the project, the type and the status, so a repeat
answers 200 also when its project or its status is no longer offered.

The store checks the status, the story fields and the assignees before it
writes a row, and writes the item, its story detail, its history and its
creation event in one transaction. The route does not check the story
fields for content, so a ``proposed`` story with an empty field is accepted,
as the store accepts it. A story with a ``feature`` is created and then
given its feature with ``store.set_story_feature`` in the same transaction,
and the answer is read after both. The store's refusal leaves the
``transaction.atomic()`` block as an error and becomes an answer outside it.

The request names its own ``id``. When an item with that id exists, nothing
is written: the same person with the same project, type, name, description
and story fields answers 200 with the item, whatever its status, assignees,
priority, declared lists and feature are now; anything else, a deleted item included,
answers 409 ``ID_IN_USE``. Two equal requests at once create one item: the
primary key lets one through, and the other answers as a repeat.

Every write uses the origin ``ADMIN_UI``, with the caller as the actor.
"""

from __future__ import annotations

import re

from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from workitems import project_config, registry, status_vocabulary, store, write_gate
from workitems.models import WorkItem, WorkItemStoryDetail

from .decisions import Refused, _body, _malformed
from .prd_requests import _id_in_use, _requested_by
from .views import library_view
from .work_item_changes import (
    AGENT, FEATURE, STATUS, STORE_REFUSALS, STORY_FIELDS, STORY_KEY, USER, WRITES_FILES, WRITES_SERVICES, _declared,
    _feature, _text, feature_refusal,
)
from .work_item_choices import DONE, STORY, work_item_choices
from .work_items import work_item_body

CREATE_PERMISSION = 'workitems.add_workitem'
# REQ-01: the types the form offers, in this order. Core has no list of
# types, because the type is free text; the types Vertair creates itself are
# left out. A bug and an improvement are filed as a task is, with no story
# fields (complete-and-file.md REQ-08).
TASK = 'task'
BUG = 'bug'
IMPROVEMENT = 'improvement'
TYPES = (STORY, TASK, BUG, IMPROVEMENT)

ID = 'id'
PROJECT = 'project'
TYPE = 'type'
NAME = 'name'
DESCRIPTION = 'description'
PRIORITY = 'priority'
REQUIRED_KEYS = {ID, PROJECT, TYPE, STATUS, NAME}
CREATE_KEYS = {*REQUIRED_KEYS, DESCRIPTION, STORY_KEY, AGENT, USER, PRIORITY, WRITES_FILES, WRITES_SERVICES, FEATURE}
PRIORITIES = range(0, 5)


def _require_permission(request) -> None:
    if not request.user.has_perm(CREATE_PERMISSION):
        raise Refused(403, 'MAY_NOT_CREATE', f'Creating a work item needs the permission {CREATE_PERMISSION}.')


# --------------------------------------------------------------------- read

def project_reason(project: str) -> dict | None:
    """Null, or the ``{error, message}`` with which Core would refuse every
    item in this project: the write gate's, where Core does not record the
    project's work items itself."""
    if write_gate.route(project, write_gate.Origins.ADMIN_UI) == write_gate.RECORD:
        return None
    try:
        write_gate.refuse(write_gate.Origins.ADMIN_UI, 'creating a work item')
    except write_gate.WriteGateRejectedError as err:
        return {'error': err.code, 'message': str(err)}
    return None


def project_offer(project: str) -> dict:
    """One entry of ``projects``. The statuses are a story's, which leave out
    every status whose baseline is ``done``, custom ones included; the form
    offers the same list for a task."""
    choices = work_item_choices(project, STORY)
    return {
        'project': project,
        'statuses': choices['statuses'],
        'agents': choices['agents'],
        'people': choices['people'],
        'reason': project_reason(project),
    }


def _offer() -> JsonResponse:
    return JsonResponse({
        'types': list(TYPES),
        'projects': [project_offer(name) for name in sorted(registry.get_project_names())],
    })


# --------------------------------------------------------------------- body

def _story(body: dict, item_type: str) -> dict | None:
    """The five story fields of a story, each a text, which may be empty: the
    store decides when a field is needed. A task and a bug take none."""
    if item_type != STORY:
        if STORY_KEY in body:
            raise _malformed(f'The key {STORY_KEY} is for a story only.')
        return None
    if STORY_KEY not in body:
        raise _malformed(f'A story needs the key {STORY_KEY}.')
    story = body[STORY_KEY]
    if not isinstance(story, dict) or set(story) != set(STORY_FIELDS):
        raise _malformed(f'The key {STORY_KEY} takes an object with exactly the keys {sorted(STORY_FIELDS)}.')
    return {key: _text(story, key) for key in STORY_FIELDS}


def _story_feature(body: dict, item_type: str) -> str | None:
    """A story's optional ``feature``: the id of a document, or None for no
    feature, by the change route's rule for its value. Any other type takes
    no key ``feature``. Whether the document may be chosen is checked last."""
    if FEATURE not in body:
        return None
    if item_type != STORY:
        raise _malformed(f'The key {FEATURE} is for a story only.')
    return _feature(body)


def _assignee(body: dict, key: str) -> str | None:
    """An absent key or null means nobody. An empty text is a wrong form."""
    if body.get(key) is None:
        return None
    if not isinstance(body[key], str) or body[key] == '':
        raise _malformed(f'The key {key} takes a text that is not empty, or null.')
    return _text(body, key)


def _priority(body: dict) -> int:
    if PRIORITY not in body:
        return 0
    value = body[PRIORITY]
    if isinstance(value, bool) or not isinstance(value, int) or value not in PRIORITIES:
        raise _malformed(f'The key {PRIORITY} takes a whole number from 0 to 4.')
    return value


def _create_body(request) -> dict:
    """REQ-02's body, checked for its form only: its keys, and the form of
    each value. Whether the project, the type and the status are offered is
    checked after the repeat."""
    body = _body(request, CREATE_KEYS)
    missing = sorted(REQUIRED_KEYS - set(body))
    if missing:
        raise _malformed(f'The request is missing the keys {missing}.')
    item_id = body[ID]
    if not isinstance(item_id, str) or not re.fullmatch(UUIDConverter.regex, item_id.lower()):
        raise _malformed(f'The key {ID} must be a UUID.')
    asked = {ID: item_id.lower()}
    for key in (PROJECT, TYPE, STATUS, NAME):
        asked[key] = _text(body, key, blank=False)
    if asked[NAME].splitlines() != [asked[NAME]]:
        raise _malformed(f'The key {NAME} must be one line.')
    asked[DESCRIPTION] = _text(body, DESCRIPTION) if DESCRIPTION in body else None
    asked[STORY_KEY] = _story(body, asked[TYPE])
    asked[FEATURE] = _story_feature(body, asked[TYPE])
    asked[AGENT] = _assignee(body, AGENT)
    asked[USER] = _assignee(body, USER)
    asked[PRIORITY] = _priority(body)
    asked[WRITES_FILES] = _declared(body, WRITES_FILES)
    asked[WRITES_SERVICES] = _declared(body, WRITES_SERVICES)
    return asked


# ------------------------------------------------------------------- repeat

def _story_of(item: WorkItem) -> dict | None:
    """The item's five story fields, in the request's keys, or None."""
    detail = WorkItemStoryDetail.objects.filter(work_item_id=item.id).first()
    if detail is None:
        return None
    return {key: getattr(detail, column) for key, column in STORY_FIELDS.items()}


def _repeated(asked: dict, caller) -> JsonResponse | None:
    """200 with the item when the same person asked for the same project,
    type, name, description and story fields; else 409 ``ID_IN_USE``. None
    when the id is free. The status, the assignees, the priority and the
    declared lists are not compared, because they change after the save.
    Deleted items are read too: a deleted item keeps its id."""
    item = WorkItem.all_objects.filter(id=asked[ID]).first()
    if item is None:
        return None
    if item.deleted_at is not None:
        raise _id_in_use('This id belongs to a deleted work item. Restore it in the admin, or use another id.')
    same = ((_requested_by(item.id), item.project, item.type, item.display_name, item.description,
             _story_of(item))
            == (caller.username, asked[PROJECT], asked[TYPE], asked[NAME], asked[DESCRIPTION], asked[STORY_KEY]))
    if not same:
        raise _id_in_use('This id already belongs to a different work item.')
    return JsonResponse(work_item_body(item, caller), status=200)


# ------------------------------------------------------------------- create

def _check(asked: dict) -> None:
    """REQ-02's refusals of the project, the type and the status, in the
    order of its table, then the feature's (Features View REQ-03). Every
    other check of the status is the store's."""
    project = asked[PROJECT]
    if registry.get_project(project) is None:
        raise Refused(400, 'UNKNOWN_PROJECT', f'There is no project named {project}.')
    if asked[TYPE] not in TYPES:
        raise Refused(400, 'UNKNOWN_TYPE', f'The type must be one of {list(TYPES)}.')
    validity = status_vocabulary.validate_status(asked[STATUS], project_config.get_custom_statuses(project))
    if validity['ok'] and validity['baseline'] == DONE:
        raise Refused(409, 'STATUS_NOT_OFFERED',
                      f'The status {asked[STATUS]!r} stands for {DONE}, so a new work item cannot start at it.')
    if asked[FEATURE] is not None:
        reason = feature_refusal(project, asked[FEATURE])
        if reason is not None:
            raise Refused(409, 'FEATURE_NOT_OFFERED', reason)


def _create(asked: dict, caller) -> WorkItem:
    """The store's create, as the session's person, then for a story with a
    feature its link. The item is read after both, so that its
    ``updated_at`` is current."""
    fields = {
        'id': asked[ID], 'project': asked[PROJECT], 'type': asked[TYPE], 'status': asked[STATUS],
        'displayName': asked[NAME], 'assigneeAgentId': asked[AGENT], 'assigneeUser': asked[USER],
        'priority': asked[PRIORITY], 'writesFiles': asked[WRITES_FILES], 'writesServices': asked[WRITES_SERVICES],
    }
    if asked[DESCRIPTION] is not None:
        fields['description'] = asked[DESCRIPTION]
    if asked[STORY_KEY] is not None:
        fields['storyDetail'] = asked[STORY_KEY]
    item = store.create_work_item(fields, actor=caller.username, origin=write_gate.Origins.ADMIN_UI)
    if asked[FEATURE] is not None:
        store.set_story_feature(item.id, asked[FEATURE], actor=caller.username, origin=write_gate.Origins.ADMIN_UI)
    return WorkItem.objects.get(id=item.id)


def _request(request, caller) -> JsonResponse:
    asked = _create_body(request)
    repeated = _repeated(asked, caller)
    if repeated is not None:
        return repeated
    _check(asked)
    # The store's refusal and the primary key's are caught outside the
    # block, so that nothing of the request stays written.
    try:
        with transaction.atomic():
            item = _create(asked, caller)
            return JsonResponse(work_item_body(item, caller), status=201)
    except STORE_REFUSALS as err:
        raise Refused(409, err.code, str(err)) from err
    except IntegrityError:
        # Another request with this id committed first: the primary key let
        # that one through.
        repeated = _repeated(asked, caller)
        if repeated is None:
            raise
        return repeated


@library_view(['GET', 'POST'])
def new_work_item(request, caller):
    """REQ-01 for ``GET``; REQ-02 and REQ-03 for ``POST``. The permission is
    checked before the body."""
    try:
        _require_permission(request)
        if request.method == 'GET':
            return _offer()
        return _request(request, caller)
    except Refused as refusal:
        return refusal.response

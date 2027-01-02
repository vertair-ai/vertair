"""
A person's request to merge planned features, through the library API
(Reshape Features REQ-01 to REQ-03):

  POST /api/feature-requests    create the feature step item, its drafting
                                task and the link between them (REQ-01), or
                                refuse in the order of REQ-02's table

The access rule, the answers and the repeat follow the PRD request
(``library.prd_requests``), and its helpers are used here: the session and
the permission ``workitems.add_workitem``, every refusal as ``error`` and
``message``, and an ``id`` that can be sent again. Here the ``id`` is the
drafting task's, and the step item gets an id of its own.

**The locks.** The features are read once to learn their PRDs, the artifact
rows of those PRDs are locked with one call of ``lock_records``, the repeat
is looked for again, and the features are read again: rows 7 to 13 decide on
what that second read gives. Two requests for one PRD therefore wait for each
other, and the second one finds the first, as an open request or as the same
request.

**The text** (REQ-03). The drafting task's description starts with one block
of lines, without an empty line in it, that holds the request; the person's
text follows after one empty line. ``reshape_request`` reads the block and
nothing after it.

Every feature, its state, its PRD and whether the PRD's table can be read
come from ``library.features``, which computes them for the Features view.

Every write uses the origin ``ADMIN_UI``, with the caller as the actor.
"""

from __future__ import annotations

import posixpath
import re
import uuid
from dataclasses import dataclass

from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.definition_steps import DRAFTS_LINK_TYPE, FEATURE_STEP_IRI, FEATURE_STEP_NAME_PREFIX
from artifacts.models import FEATURE_TYPE, lock_records
from workitems import project_config, registry, status_vocabulary, store, write_gate
from workitems.models import WorkItem, WorkItemLink
from workitems.prd_review import STOPPED_BASELINES, _open_review_exists

from . import document_projects
from . import features as features_view
from .decisions import Refused, _body, _malformed
from .prd_requests import (
    DRAFTING_AGENT, REQUEST_PERMISSION, _requested_by, person_and_project_reason, project_repository,
)
from .views import _is_storable, library_view

__all__ = ['RequestedFeature', 'ReshapeRequest', 'FeatureRefusal', 'reshape_request', 'feature_refusals',
           'feature_requests']

REQUEST_KEYS = {'id', 'project', 'action', 'features', 'text'}
MERGE = 'merge'
DRAFTING_TASK_PREFIX = f'Draft {FEATURE_TYPE}: '
NO_TEXT = 'The person gave no further text.'
NO_DOCUMENT = 'no document'
TITLE_LIMIT = 120
TITLE_JOIN = ' + '
FEATURES_FOLDER = 'features'
# Shared Library REQ-09: a feature of the request is not of the request's project.
FEATURES_OF_TWO_PROJECTS = 'FEATURES_OF_TWO_PROJECTS'

# REQ-02: the words that name the request in the sentences of rows 2 and 6.
_ASKING = 'request a merge'
_DOING = 'requesting a merge'
_STATE_WORDS = {features_view.STATE_IN_PROGRESS: 'In Progress', features_view.STATE_DELIVERED: 'Delivered'}

_PRODUCED = f'Produced type: {FEATURE_TYPE}'
_REQUEST_LINE = re.compile(r'Request: (merge)')
_FOLDER_LINE = re.compile(r'Folder: (\S.*)')
_PRD_LINE = re.compile(r'Governing PRD: (\S+) \| (\S.*)')
_FEATURE_LINE = re.compile(r'- Feature: (\S+) \| (\S.*)')


# --------------------------------------------------------------------- text

@dataclass(frozen=True)
class RequestedFeature:
    key: str
    # The path of the feature's document, or None for "no document".
    path: str | None


@dataclass(frozen=True)
class ReshapeRequest:
    """What a reshape drafting task's first block holds (REQ-03), with its
    step item and the title of the step item's name. ``text`` is what the
    description holds after the block: the person's text as it was
    written, or ``NO_TEXT``."""
    action: str
    folder: str
    prd_id: str
    prd_path: str
    features: list[RequestedFeature]
    step: WorkItem
    title: str
    text: str


def _folder_of(prd_path: str) -> str:
    """The folder ``features`` beside the PRD."""
    parent = posixpath.dirname(prd_path)
    return f'{parent}/{FEATURES_FOLDER}' if parent else FEATURES_FOLDER


def _written_text(text: str) -> str:
    """What the description holds after the block: the person's text, or the
    sentence for an empty one."""
    return text if text.strip() else NO_TEXT


def task_description(action: str, prd_id: str, prd_path: str, features: list[RequestedFeature],
                     text: str) -> str:
    """REQ-03: the block, one empty line, then the text."""
    lines = [_PRODUCED, f'Request: {action}', f'Folder: {_folder_of(prd_path)}',
             f'Governing PRD: {prd_id} | {prd_path}']
    lines += [f'- Feature: {feature.key} | {feature.path or NO_DOCUMENT}' for feature in features]
    return '\n'.join(lines) + '\n\n' + _written_text(text)


def _read_block(description: str | None) -> dict | None:
    """The request that the description's first block holds, or None when
    the block cannot be read. The block ends at the first empty line, so no
    line of the person's text is read."""
    if not description:
        return None
    block, _, text = description.partition('\n\n')
    lines = block.split('\n')
    if len(lines) < 5 or lines[0] != _PRODUCED:
        return None
    matches = [_REQUEST_LINE.fullmatch(lines[1]), _FOLDER_LINE.fullmatch(lines[2]), _PRD_LINE.fullmatch(lines[3])]
    if not all(matches):
        return None
    request, folder, prd = matches
    found = []
    for line in lines[4:]:
        match = _FEATURE_LINE.fullmatch(line)
        if match is None:
            return None
        key, path = match.groups()
        found.append(RequestedFeature(key, None if path == NO_DOCUMENT else path))
    action = request.group(1)
    keys = [feature.key for feature in found]
    if len(set(keys)) != len(keys) or len(keys) < 2:
        return None
    try:
        uuid.UUID(prd.group(1))
    except ValueError:
        return None
    return {'action': action, 'folder': folder.group(1), 'prd_id': prd.group(1), 'prd_path': prd.group(2),
            'features': found, 'text': text}


def _step_of(task: WorkItem) -> WorkItem | None:
    """The step item of the task's first ``drafts`` link, deleted or not."""
    link = (WorkItemLink.objects.filter(from_work_item_id=task.id, link_type=DRAFTS_LINK_TYPE)
            .order_by('created_at', 'id').first())
    return link and WorkItem.all_objects.filter(id=link.to_work_item_id).first()


def _is_feature_step(step: WorkItem | None) -> bool:
    return step is not None and step.type == FEATURE_STEP_IRI and step.parent_id is None


def _title_of(step: WorkItem) -> str:
    name = step.display_name or ''
    return name[len(FEATURE_STEP_NAME_PREFIX):] if name.startswith(FEATURE_STEP_NAME_PREFIX) else name


def reshape_request(task: WorkItem, step: WorkItem | None = None) -> ReshapeRequest | None:
    """The request that a reshape drafting task holds (REQ-03); None for any
    other task. A task is one only when it has a ``drafts`` link to a step
    item of the type ``lifecycleStep4`` without a parent, and its first block
    can be read; a drafting task of a version's step item is none. Neither
    item's deletion is looked at: the caller decides on that. ``step`` may be
    given when the caller has read the step item of the task's ``drafts``
    link already."""
    step = step if step is not None else _step_of(task)
    if not _is_feature_step(step):
        return None
    read = _read_block(task.description)
    if read is None:
        return None
    return ReshapeRequest(read['action'], read['folder'], read['prd_id'], read['prd_path'], read['features'],
                          step, _title_of(step), read['text'])


# --------------------------------------------------------------------- body

def _one_line(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and _is_storable(value) and value.splitlines() == [value]


def _request_body(request) -> dict:
    """REQ-01's five keys, each checked. The text is kept as it was
    written."""
    body = _body(request, REQUEST_KEYS)
    missing = sorted(REQUEST_KEYS - set(body))
    if missing:
        raise _malformed(f'The request is missing the keys {missing}.')
    item_id = body['id']
    if not isinstance(item_id, str) or not re.fullmatch(UUIDConverter.regex, item_id.lower()):
        raise _malformed('The key id must be a UUID.')
    if not _one_line(body['project']):
        raise _malformed('The key project must be one line of text that is not blank.')
    action = body['action']
    if action != MERGE:
        raise _malformed('The key action must be merge.')
    keys = body['features']
    if not isinstance(keys, list) or not all(_one_line(key) and not re.search(r'\s', key) for key in keys):
        raise _malformed('The key features must be a list of feature keys.')
    if len(set(keys)) != len(keys):
        raise _malformed('The key features must not name a feature twice.')
    if len(keys) < 2:
        raise _malformed('A merge names two or more different features.')
    text = body['text']
    if not isinstance(text, str) or not _is_storable(text):
        raise _malformed('The key text must be text.')
    return {'id': item_id.lower(), 'project': body['project'], 'action': action, 'features': keys, 'text': text}


def _title(asked: dict, listed: dict) -> str:
    names = [listed[key]['name'] for key in asked['features']]
    title = 'Merge ' + TITLE_JOIN.join(names)
    return title if len(title) <= TITLE_LIMIT else title[:TITLE_LIMIT - 1] + '\u2026'


def _answer(step_id, task_id, status: int) -> JsonResponse:
    return JsonResponse({'stepItem': str(step_id), 'draftingTask': str(task_id)}, status=status)


# ------------------------------------------------------------------- repeat

def _id_in_use(message: str) -> Refused:
    return Refused(409, 'ID_IN_USE', message)


def _repeated(asked: dict, caller) -> JsonResponse | None:
    """Row 4: 200 with the same items when the same person asked for the
    same project, action, keys and text, else 409 ``ID_IN_USE``. None when
    the id is free. Deleted items are read too: a deleted item keeps its
    id. The title is never compared, because a feature's name can change."""
    task = WorkItem.all_objects.filter(id=asked['id']).first()
    if task is None:
        return None
    if task.deleted_at is not None:
        raise _id_in_use('This id belongs to a deleted work item. Restore it in the admin, or use another id.')
    step = _step_of(task)
    held = reshape_request(task, step) if step is not None else None
    if held is None:
        raise _id_in_use('This id already belongs to a work item that is not a request to merge features.')
    if step.deleted_at is not None:
        raise _id_in_use('The step item of the request with this id was deleted, and a deleted item keeps its id. '
                         'Restore it in the admin, or use another id.')
    same = ((_requested_by(task.id), task.project, held.action, sorted(f.key for f in held.features), held.text)
            == (caller.username, asked['project'], asked['action'], sorted(asked['features']),
                _written_text(asked['text'])))
    if not same:
        raise _id_in_use('This id already belongs to a different request or work item.')
    return _answer(step.id, task.id, 200)


# ----------------------------------------------------------------- features

@dataclass(frozen=True)
class FeatureRefusal:
    """One feature's refusal by rows 7 to 9 of REQ-02, or by Shared Library
    REQ-09 (``FEATURES_OF_TWO_PROJECTS``), with the HTTP status of the
    request: 400 for ``FEATURES_OF_TWO_PROJECTS``, 409 for the others. The
    acceptance answers each of them with 409."""
    key: str
    code: str
    message: str
    status: int = 409

    def refused(self) -> Refused:
        return Refused(self.status, self.code, self.message)


@dataclass(frozen=True)
class _Listing:
    """What the Features view gives for a project: its features and PRDs by
    key, the reason of each PRD whose table cannot be read, and each
    feature's ``stateReason``."""
    features: dict
    prds: dict
    unreadable: dict
    reasons: dict


def _listing(project: str) -> _Listing:
    """The project's features as ``library.features`` reads them. A project
    without a library repository has none."""
    if project_repository(project) is None:
        return _Listing({}, {}, {}, {})
    body, extra = features_view._features_of(project)
    return _Listing({feature['key']: feature for feature in body['features']},
                    {prd['id']: prd for prd in body['prds']},
                    {entry['prd']: entry['reason'] for entry in body['unreadable']},
                    extra['reasons'])


def _not_planned(name: str, state: str | None, reason: str) -> str:
    if state is None:
        return f'The feature {name} has no state, so it is not Planned. {reason}'
    return f'The feature {name} is {_STATE_WORDS.get(state, state)}, not Planned.'


def _other_project(project: str, key: str) -> FeatureRefusal | None:
    """Shared Library REQ-09 for a key that the list of ``project`` does not
    hold: the refusal ``FEATURES_OF_TWO_PROJECTS`` when the key names a
    feature of another project, with both projects named, or None when no
    project has the key (``UNKNOWN_FEATURE``). A specification whose
    project is missing belongs to no project, so it is refused too, and the
    message names the projects of its PRD. A planned row of a shared PRD is
    in the list of each of its projects, so it reaches here only from a
    project that the PRD does not have."""
    owner, also = features_view._reading_of(key)
    if owner is None or (owner == project and also is None):
        # The list of ``project`` was read already and does not hold it.
        return None
    body, _ = features_view._features_of(owner, also=(also,) if also else ())
    feature = next((feature for feature in body['features'] if feature['key'] == key), None)
    if feature is None:
        return None
    name = feature['name']
    if also is not None:
        record, _ = features_view._key_record(key)
        choices = ', '.join(document_projects.of(record).choices)
        message = (f'The feature {name} belongs to no project: its project is missing. Its PRD belongs to the '
                   f'projects {choices}, and the request is of the project {project}.')
    else:
        record, planned = features_view._key_record(key)
        owners = document_projects.of(record).names if planned else (owner,)
        named = ', '.join(owners)
        message = (f'The feature {name} belongs to the project {named}, not to the project {project} of the '
                   f'request. Features of two projects cannot be merged.')
    return FeatureRefusal(key, FEATURES_OF_TWO_PROJECTS, message, 400)


def feature_refusals(project: str, features, listing: _Listing | None = None) -> list[FeatureRefusal]:
    """For each of these feature keys that is unknown, of another project,
    replaced or not Planned, its code and its sentence (rows 7 to 9 of
    REQ-02, and Shared Library REQ-09), in this order: every unknown key
    before one of another project, that before a replaced one, and every
    replaced one before one that is not Planned; in the order of
    ``features`` within a row. A key is unknown when no project has it
    (``UNKNOWN_FEATURE``); a key that another project has, and not
    ``project``, gives ``FEATURES_OF_TWO_PROJECTS`` with the status 400. The
    state is the Features view's (``features.feature_state``). ``listing``
    is for this module's own caller, which has read the features already."""
    listing = listing if listing is not None else _listing(project)
    unknown, elsewhere, replaced, not_planned = [], [], [], []
    for key in features:
        feature = listing.features.get(key)
        if feature is None:
            other = _other_project(project, key)
            if other is not None:
                elsewhere.append(other)
            else:
                unknown.append(FeatureRefusal(key, 'UNKNOWN_FEATURE', f'No project has a feature with the key {key}.'))
        elif feature['replaced']:
            replaced.append(FeatureRefusal(
                key, 'FEATURE_REPLACED', f'The feature {feature["name"]} is replaced by a newer specification.'))
        elif feature['state'] != features_view.STATE_PLANNED:
            not_planned.append(FeatureRefusal(
                key, 'FEATURE_NOT_PLANNED', _not_planned(feature['name'], feature['state'], listing.reasons[key])))
    return [*unknown, *elsewhere, *replaced, *not_planned]


def _prd_label(listing: _Listing, prd_id: str) -> str:
    prd = listing.prds.get(prd_id)
    return f'{prd["title"]} ({prd["name"]})' if prd else prd_id


def _the_prd(asked: dict, listing: _Listing) -> str:
    """Rows 10 to 12: the one PRD of the features, whose table can be read;
    else the refusal."""
    named = [listing.features[key] for key in asked['features']]
    for feature in named:
        if feature['prd'] is None:
            raise Refused(409, 'FEATURE_WITHOUT_PRD', f'The feature {feature["name"]} has no PRD.')
    prds = list(dict.fromkeys(feature['prd'] for feature in named))
    if len(prds) > 1:
        labels = ', '.join(_prd_label(listing, prd) for prd in prds)
        raise Refused(409, 'FEATURES_OF_TWO_PRDS', f'The features belong to more than one PRD: {labels}.')
    [prd] = prds
    if prd in listing.unreadable:
        raise Refused(409, 'PRD_NOT_READABLE', f'The capability table of the PRD {_prd_label(listing, prd)} '
                                               f'cannot be read: {listing.unreadable[prd]}.')
    return prd


def _open_requests(project: str) -> dict:
    """Each feature key that an open request of the project holds, with the
    id of that request's drafting task, the earliest request first. A
    request is open when its step item and drafting task are not deleted,
    and the task has not stopped (``STOPPED_BASELINES``) or has a review task
    that is open."""
    custom_statuses = project_config.get_custom_statuses(project)
    links = (WorkItemLink.objects
             .filter(link_type=DRAFTS_LINK_TYPE, from_work_item__project=project,
                     from_work_item__deleted_at__isnull=True, to_work_item__deleted_at__isnull=True,
                     to_work_item__type=FEATURE_STEP_IRI, to_work_item__parent__isnull=True)
             .select_related('from_work_item', 'to_work_item').order_by('created_at', 'id'))
    held = {}
    for link in links:
        task = link.from_work_item
        request = reshape_request(task, link.to_work_item)
        if request is None:
            continue
        stopped = status_vocabulary.baseline_of(task.status, custom_statuses) in STOPPED_BASELINES
        if stopped and not _open_review_exists(task, custom_statuses):
            continue
        for feature in request.features:
            held.setdefault(feature.key, str(task.id))
    return held


def _in_request(asked: dict, listing: _Listing) -> None:
    """Row 13. The answer also carries the other drafting task's id, for the
    interface to link."""
    held = _open_requests(asked['project'])
    for key in asked['features']:
        other = held.get(key)
        if other is not None:
            refusal = Refused(409, 'FEATURE_IN_REQUEST',
                              f'The feature {listing.features[key]["name"]} is in another open request, '
                              f'whose drafting task is {other}.')
            refusal.response = JsonResponse({'error': 'FEATURE_IN_REQUEST', 'message': str(refusal),
                                             'draftingTask': other}, status=409)
            raise refusal


def _check_features(asked: dict, listing: _Listing) -> str:
    """Rows 7 to 13 on ``listing``; the PRD's id."""
    refusals = feature_refusals(asked['project'], asked['features'], listing)
    if refusals:
        raise refusals[0].refused()
    prd = _the_prd(asked, listing)
    _in_request(asked, listing)
    return prd


# ------------------------------------------------------------------- create

def _create(asked: dict, caller, listing: _Listing, prd: str) -> str:
    """The step item, its drafting task with the request's id, then the
    link. Returns the step item's id."""
    write = {'actor': caller.username, 'origin': write_gate.Origins.ADMIN_UI}
    title = _title(asked, listing.features)
    requested = [RequestedFeature(key, (listing.features[key]['document'] or {}).get('name'))
                 for key in asked['features']]
    step_id = str(uuid.uuid4())
    store.create_work_item({
        'id': step_id, 'project': asked['project'], 'type': FEATURE_STEP_IRI, 'status': 'proposed',
        'displayName': FEATURE_STEP_NAME_PREFIX + title,
    }, **write)
    store.create_work_item({
        'id': asked['id'], 'project': asked['project'], 'type': 'task', 'status': 'ready', 'parentId': step_id,
        'displayName': DRAFTING_TASK_PREFIX + title, 'assigneeAgentId': DRAFTING_AGENT,
        'description': task_description(asked['action'], prd, listing.prds[prd]['name'], requested,
                                        asked['text']),
    }, **write)
    store.create_link(asked['id'], step_id, DRAFTS_LINK_TYPE, **write)
    return step_id


def _require_permission(request) -> None:
    if not request.user.has_perm(REQUEST_PERMISSION):
        raise Refused(403, 'MAY_NOT_REQUEST',
                      f'Requesting a merge needs the permission {REQUEST_PERMISSION}.')


def _check_project(asked: dict, caller) -> None:
    """Rows 5 and 6."""
    project = asked['project']
    if registry.get_project(project) is None:
        raise Refused(400, 'UNKNOWN_PROJECT', f'There is no project named {project}.')
    reason = person_and_project_reason(project, caller.username, asking=_ASKING, doing=_DOING)
    if reason is not None:
        status, code, message = reason
        if code == 'AGENT_NOT_ENABLED':
            # Row 6's sentence names the request; the helper's does not.
            message = f'{message} You cannot {_ASKING} there.'
        raise Refused(status, code, message)


def _locked_prds(asked: dict) -> set:
    """The first read of the features: the ids of the PRDs to lock."""
    listed = _listing(asked['project']).features
    return {uuid.UUID(listed[key]['prd']) for key in asked['features']
            if key in listed and listed[key]['prd'] is not None}


def _request(request, caller) -> JsonResponse:
    _require_permission(request)
    asked = _request_body(request)
    repeated = _repeated(asked, caller)
    if repeated is not None:
        return repeated
    _check_project(asked, caller)
    prds = _locked_prds(asked)
    try:
        with transaction.atomic():
            lock_records(prds)
            repeated = _repeated(asked, caller)
            if repeated is not None:
                return repeated
            listing = _listing(asked['project'])
            prd = _check_features(asked, listing)
            step_id = _create(asked, caller, listing, prd)
            return _answer(step_id, asked['id'], 201)
    except store.AssignmentRejectedError as err:
        # The project's agents changed after the check.
        raise Refused(409, 'AGENT_NOT_ENABLED', str(err)) from err
    except write_gate.WriteGateRejectedError as err:
        raise Refused(409, err.code, str(err)) from err
    except IntegrityError:
        # Another request with this id committed first: the drafting task's
        # primary key let that one through. Row 4 answers.
        repeated = _repeated(asked, caller)
        if repeated is None:
            raise
        return repeated


@library_view(['POST'])
def feature_requests(request, caller):
    try:
        return _request(request, caller)
    except Refused as refusal:
        return refusal.response

"""
Reshape Features REQ-14 and REQ-15, and Documents by Status REQ-16: the
start of a build from its build brief, ``GET`` and ``POST
/api/build-briefs/<id>/start``, and the briefs of a feature, ``briefs`` of
``GET /api/features/<key>``.

- ``task_id(brief_id)`` is the id of the story-writing task that a start
  creates for a brief (REQ-15).
- ``start_of(brief_id)`` is the read without the reader's permission:
  ``offered``, ``missing``, ``approval``, ``covers`` and ``task``, by the
  eight conditions of REQ-14's table in their order, the two project
  conditions of row 8 included. None when the id names no document of the
  type Build Brief in a project's library repository.
- ``for_reader(content, user)`` adds the reader's permission, after every
  other condition.
- ``briefs_of(feature)`` names each brief on ``main`` that is not replaced
  and covers the feature, approved or not, in the order of the names.

**The brief.** Its record names its project, by the repository of its
record (``features._project_of``). It is read on ``main``; the working
folder is not read. It covers a Feature Specification when a cell of its
column "Specs and REQ ranges" links to the specification's file
(``build_brief.covered_paths``); a covered path whose record has another
type, or is replaced, covers nothing. ``approval`` is read from the brief's
header (``build_brief.approval``). A brief without text on ``main`` is not
approved and covers nothing.

**The covered features.** Their name, state and stories are those of the
features list (``features._features_of``), read once for the project, and
their status is the stored status of their record.

**Statements of the read.** A fixed number, whatever the number of covered
features: those of ``features._project_of`` and one for the brief's record,
those of ``features._features_of``, which are a fixed number too, one for
the brief's supersession links, one for the task, and those of
``prd_requests.project_reason``.

**The start** (REQ-15). ``POST`` checks, in this order, the permission, the
body, the brief and the repeat. It then takes the library's lock
(``gitrepo.git_lock``) and opens its one transaction inside it, as the
acceptance does, so that the transaction ends before the lock is released.
Inside, one call of ``lock_records`` locks the brief and the features of
the body, in the order of the ids; then come the repeat again, the
conditions (``NOT_OFFERED``) and the comparison of the body's keys with
those of ``covers`` (``BRIEF_CHANGED``). It then creates the story-writing
task and sets each covered specification In Progress
(``in_progress.set_in_progress``). Every refusal rolls the whole transaction
back. It creates no story and moves no story.

``start_of``, ``for_reader`` and ``briefs_of`` write nothing, keep no result
between two calls, take no lock and open no transaction: the start checks
the conditions again inside its own transaction, after its locks.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass

from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts import in_progress
from artifacts.audited import AUDITED, READY_FOR_AUDIT
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession, lock_records
from workitems import store, write_gate
from workitems.models import WorkItem

from . import build_brief, gitrepo
from .decisions import Refused, _body, _malformed
from .prd_requests import DRAFTING_AGENT, REQUEST_PERMISSION, project_reason, project_repository
from .views import library_view
from .work_items import _document

__all__ = ['BRIEF_TYPE', 'STORY_TASKS', 'task_id', 'start_of', 'for_reader', 'briefs_of',
           'REPLACED', 'REQUESTED', 'NOT_APPROVED', 'COVERS_NOTHING', 'MAY_NOT_START', 'STORY_CONTRACT',
           'TASK_PREFIX', 'START_DELETED', 'BRIEF_CHANGED', 'start']

BRIEF_TYPE = 'Build Brief'

# The one fixed namespace of the ids of story-writing tasks (REQ-15).
STORY_TASKS = uuid.uuid5(uuid.NAMESPACE_URL, 'vertair:story-writing-task')

# The sentences of REQ-14's table, in its order. Rows 5 to 7 are built by
# ``_named``.
REPLACED = 'This build brief was replaced.'
REQUESTED = 'The stories of this build brief are already requested.'
NOT_APPROVED = 'This build brief is not approved yet, or its approval is not merged.'
COVERS_NOTHING = 'This build brief covers no feature.'
# Row 8: the refusals of REQ-02, with the start of a build in place of the
# merge (``feature_requests._ASKING``, ``_DOING`` and ``_require_permission``).
_ASKING = 'start a build'
_DOING = 'starting a build'
MAY_NOT_START = f'Starting a build needs the permission {REQUEST_PERMISSION}.'

# The states as the sentences write them (REQ-14, ``covers``).
_STATE_WORDS = {'planned': 'Planned', 'in-progress': 'In progress', 'delivered': 'Delivered'}
_NOT_PLANNED = ('in-progress', 'delivered')
# Documents by Status REQ-16: the statuses that a covered specification may have.
_READY = (READY_FOR_AUDIT, AUDITED)

# REQ-15: the story contract, ``setup/commons/story-contract.md`` to the
# letter. Core's API cannot read ``setup/commons`` in an install, so the text
# stands here; ``tests/test_v82_story_contract.py`` compares the two.
STORY_CONTRACT = '''- Only a work item whose status is literally `ready` is dispatched, so a story created `proposed` starts nothing.
- A story cannot leave `proposed` unless `behavior`, `acceptanceCriteria`, `constraints`, `edgeCases` and `outOfScope` are all non-blank.
- A story carries at most one specification link, so one story names one requirement.
- A story's first artifact link is the build brief.
- The agent creates stories, their links and comments on its own task, and never changes a status.
'''

# The start's name of the task, and its refusals' sentences (REQ-15).
TASK_PREFIX = 'Write stories: '
START_DELETED = ('The story-writing task for this brief was deleted, so this brief cannot be started again. '
                 'Create a story-writing task for this brief by hand.')
BRIEF_CHANGED = 'The features of this build brief changed. Check the list and press again.'


def task_id(brief_id) -> uuid.UUID:
    """The id of the story-writing task that a start creates for the brief."""
    return uuid.uuid5(STORY_TASKS, str(brief_id))


@dataclass
class _Brief:
    record: Artifact
    project: str
    repo: object
    path: str


def _brief_of(brief_id) -> _Brief | None:
    """The brief's record, its project and its path in the project's library
    repository; None for an id that names no document of the type Build
    Brief in a library repository."""
    from . import features as features_view  # features imports this module

    project = features_view._project_of(str(brief_id))
    if project is None:
        return None
    record = Artifact.objects.filter(id=brief_id).first()
    if record is None or record.document_type_id != BRIEF_TYPE:
        return None
    repo = project_repository(project)
    path = features_view._relative(record, repo) if repo is not None else None
    if path is None:
        return None
    return _Brief(record, project, repo, path)


def _named(one: str, many: str, names: list[str]) -> str | None:
    """The sentence of rows 5 to 7 for the names that fail the row, in the
    order of ``covers``; None when none fails it."""
    if not names:
        return None
    return f'{one if len(names) == 1 else many} {", ".join(names)}.'


def _project_refusal(project: str) -> str | None:
    """Row 8's two project conditions, as the sentence of REQ-02's refusal
    with the start in place of the merge (``feature_requests._check_project``)."""
    reason = project_reason(project, _DOING)
    if reason is None:
        return None
    _status, code, message = reason
    if code == 'AGENT_NOT_ENABLED':
        message = f'{message} You cannot {_ASKING} there.'
    return message


def _task(brief_id) -> tuple[str | None, bool]:
    """The task of a start of this brief, and whether it was deleted. A
    deleted task keeps its id, so ``all_objects`` is read; ``task`` is None
    for it."""
    row = WorkItem.all_objects.filter(id=task_id(brief_id)).values_list('id', 'deleted_at').first()
    if row is None:
        return None, False
    if row[1] is not None:
        return None, True
    return str(row[0]), False


def _read(brief: _Brief) -> dict:
    """The read of REQ-14 for the brief, the reader's permission aside."""
    from . import features as features_view

    body, extra = features_view._features_of(brief.project)
    listed = {feature['key']: feature for feature in body['features']}

    text = features_view.read_main(brief.repo, [brief.path]).get(brief.path)
    approval = build_brief.approval(text) if text is not None else None
    by_path = {}
    for document in extra['documents'].values():
        record = document['record']
        if record.document_type_id == FEATURE_TYPE and not document['replaced']:
            by_path.setdefault(features_view._relative(record, brief.repo), record)
    covers, stories = [], []
    for covered in (build_brief.covered_paths(text, brief.path) if text is not None else []):
        record = by_path.get(covered)
        feature = listed.get(str(record.id)) if record is not None else None
        if feature is None:
            continue
        covers.append({'key': feature['key'], 'name': feature['name'], 'state': feature['state'],
                       'status': record.status or None})
        stories.append((feature.get('stories') or {}).get('total', 0))

    replaced = ArtifactSupersession.objects.filter(superseded_id=brief.record.id).exists()
    task, deleted = _task(brief.record.id)

    if replaced:
        missing = REPLACED
    elif task is not None:
        missing = REQUESTED
    elif deleted:
        missing = START_DELETED
    elif approval is None:
        missing = NOT_APPROVED
    elif not covers:
        missing = COVERS_NOTHING
    else:
        missing = (
            _named('This feature is not Planned:', 'These features are not Planned:',
                   [f'{c["name"]} ({_STATE_WORDS[c["state"]]})' for c in covers if c['state'] in _NOT_PLANNED])
            or _named('This feature already has stories:', 'These features already have stories:',
                      [c['name'] for c, count in zip(covers, stories) if count])
            or _named('This specification is not ready to build:', 'These specifications are not ready to build:',
                      [f'{c["name"]} ({c["status"] or "no status"})' for c in covers if c['status'] not in _READY])
            or _project_refusal(brief.project))

    return {'offered': missing is None, 'missing': missing, 'approval': approval, 'covers': covers, 'task': task}


def start_of(brief_id) -> dict | None:
    """The read without the reader's permission: ``offered``, ``missing``,
    ``approval``, ``covers`` and ``task``. ``offered`` is true only when the
    eight conditions of REQ-14 hold, the reader's permission aside;
    otherwise ``missing`` is the sentence of the first that does not. None
    when the id names no build brief."""
    brief = _brief_of(brief_id)
    return _read(brief) if brief is not None else None


def for_reader(content: dict, user) -> dict:
    """The read for this reader: ``content`` (``start_of``) with the reader's
    permission ``prd_requests.REQUEST_PERMISSION`` checked after every other
    condition. The start assigns nothing to the reader, so whether the reader
    can be assigned a work item does not matter."""
    content = dict(content)
    if content['offered'] and not user.has_perm(REQUEST_PERMISSION):
        content['offered'] = False
        content['missing'] = MAY_NOT_START
    return content


def briefs_of(feature: dict) -> list[dict]:
    """``briefs`` of the feature's read: ``id`` and ``name`` of each build
    brief on ``main`` that is not replaced and covers the feature, approved
    or not, in the order of the names. Empty for a feature without a
    document and for a replaced feature. A fixed number of statements: those
    of ``features._project_of``, the repository's briefs and
    specifications, and their supersession links."""
    from . import features as features_view  # features imports this module

    if feature.get('document') is None or feature.get('replaced'):
        return []
    project = features_view._project_of(feature['key'])
    repo = project_repository(project) if project is not None else None
    if repo is None:
        return []
    records = list(Artifact.objects.filter(file__startswith=repo.record_path(''),
                                           document_type_id__in=(BRIEF_TYPE, FEATURE_TYPE))
                   .order_by('file', 'id'))
    relative = {record.id: features_view._relative(record, repo) for record in records}
    records = [record for record in records if relative[record.id] is not None]
    feature_id = uuid.UUID(feature['key'])
    own = next((r for r in records if r.id == feature_id and r.document_type_id == FEATURE_TYPE), None)
    if own is None:
        return []
    replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=[r.id for r in records])
                   .values_list('superseded_id', flat=True))
    briefs = [r for r in records if r.document_type_id == BRIEF_TYPE and r.id not in replaced]
    texts = features_view.read_main(repo, [relative[b.id] for b in briefs]) if briefs else {}
    named = []
    for record in briefs:
        path = relative[record.id]
        text = texts.get(path)
        if text is not None and relative[own.id] in build_brief.covered_paths(text, path):
            named.append(_document(record))
    named.sort(key=lambda entry: (entry['name'].casefold(), entry['name'], entry['id']))
    return named


# -------------------------------------------------------------------- start

START_KEYS = {'features'}


def _start_body(request) -> set:
    """The body: exactly the key ``features``, a list of at least one UUID in
    text, none twice in any case of letters. The keys are returned in lower
    case."""
    body = _body(request, START_KEYS)
    if 'features' not in body:
        raise _malformed("The request is missing the key 'features'.")
    keys = body['features']
    if not isinstance(keys, list) or not keys:
        raise _malformed('The key features must be a list of at least one feature key.')
    seen = set()
    for key in keys:
        if not isinstance(key, str) or not re.fullmatch(UUIDConverter.regex, key.lower()):
            raise _malformed('Each key of features must be a UUID.')
        if key.lower() in seen:
            raise _malformed(f'The key {key} stands twice in features.')
        seen.add(key.lower())
    return seen


def _not_found(brief_id) -> JsonResponse:
    return JsonResponse({'error': f'no build brief {str(brief_id)!r}'}, status=404)


def _no_brief(brief_id) -> Refused:
    """404, with the body of the read."""
    refusal = Refused(404, 'NOT_FOUND', f'no build brief {str(brief_id)!r}')
    refusal.response = _not_found(brief_id)
    return refusal


def _answer(item_id, status: int) -> JsonResponse:
    return JsonResponse({'task': str(item_id)}, status=status)


def _repeated(brief_id: str) -> JsonResponse | None:
    """The repeat: 200 with the task's id when the task of this brief exists,
    409 ``START_DELETED`` when it was deleted, None when there is none. A
    deleted task keeps its id, so ``all_objects`` is read."""
    task = WorkItem.all_objects.filter(id=task_id(brief_id)).first()
    if task is None:
        return None
    if task.deleted_at is not None:
        raise Refused(409, 'START_DELETED', START_DELETED)
    return _answer(task.id, 200)


def _title(project: str, brief_id: str) -> str:
    """The brief's title: the first heading of its text on ``main``, or the
    file's name in words when it has none."""
    from . import features as features_view

    repo = project_repository(project)
    path = features_view._relative(Artifact.objects.get(id=brief_id), repo)
    return features_view._feature_name(features_view.read_main(repo, [path]).get(path), path)


def _create(project: str, brief_id: str, covered: set, caller) -> str:
    """The story-writing task, then In Progress for each covered
    specification, in the order of the ids. Returns the task's id."""
    item_id = str(task_id(brief_id))
    store.create_work_item({
        'id': item_id, 'project': project, 'type': 'task', 'status': 'ready',
        'displayName': TASK_PREFIX + _title(project, brief_id), 'assigneeAgentId': DRAFTING_AGENT,
        'description': STORY_CONTRACT, 'artifactLinks': [brief_id],
    }, actor=caller.username, origin=write_gate.Origins.ADMIN_UI)
    for specification_id in sorted(covered):
        # A specification that the function leaves as it is does not stop
        # the start.
        in_progress.set_in_progress(specification_id)
    return item_id


def _locked_and_judged(brief: _Brief, keys: set) -> set | JsonResponse:
    """Inside the transaction: one call of ``lock_records`` for the brief and
    the features of the body, the repeat again, the conditions, and the
    comparison of the keys. Returns the covered specifications' ids, or the
    repeat's answer."""
    brief_id = str(brief.record.id)
    lock_records({brief.record.id} | {uuid.UUID(key) for key in keys})

    repeated = _repeated(brief_id)
    if repeated is not None:
        return repeated

    now = _read(brief)
    if not now['offered']:
        raise Refused(409, 'NOT_OFFERED', now['missing'])
    covered = {uuid.UUID(entry['key']) for entry in now['covers']}
    if covered != {uuid.UUID(key) for key in keys}:
        raise Refused(409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    return covered


def _start(request, caller, brief_id: str) -> JsonResponse:
    if not request.user.has_perm(REQUEST_PERMISSION):
        raise Refused(403, 'MAY_NOT_REQUEST', MAY_NOT_START)
    keys = _start_body(request)
    brief = _brief_of(brief_id)
    if brief is None:
        raise _no_brief(brief_id)
    repeated = _repeated(brief_id)
    if repeated is not None:
        return repeated
    # The library's lock first, then the one transaction inside it (REQ-15,
    # as the acceptance does): a merge locks the brief and its
    # specifications in another order, under the same lock.
    with gitrepo.git_lock():
        try:
            with transaction.atomic():
                judged = _locked_and_judged(brief, keys)
                if isinstance(judged, JsonResponse):
                    return judged
                return _answer(_create(brief.project, brief_id, judged, caller), 201)
        except store.AssignmentRejectedError as err:
            # The project's agents changed after the check.
            raise Refused(409, 'AGENT_NOT_ENABLED', str(err)) from err
        except write_gate.WriteGateRejectedError as err:
            raise Refused(409, err.code, str(err)) from err
        except IntegrityError:
            # Another start of this brief committed first: the task's
            # primary key let that one through. The repeat answers.
            repeated = _repeated(brief_id)
            if repeated is None:
                raise
            return repeated


@library_view(['GET', 'POST'])
def start(request, caller, brief_id):
    """``GET /api/build-briefs/<id>/start`` (REQ-14) gives the read for this
    reader. ``POST`` (REQ-15) with ``{"features": ["<key>", …]}`` gives
    ``{"task": "<id>"}``, 201 for a new task and 200 for a repeat."""
    brief_id = str(brief_id)
    if request.method == 'GET':
        content = start_of(brief_id)
        if content is None:
            return _not_found(brief_id)
        return JsonResponse(for_reader(content, request.user))
    try:
        return _start(request, caller, brief_id)
    except Refused as refusal:
        return refusal.response

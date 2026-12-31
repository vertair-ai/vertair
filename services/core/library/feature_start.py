"""
Reshape Features REQ-14: whether a planned feature can be started, the
``start`` of ``GET /api/features/<key>``.

- ``task_id(brief_id)`` is the id of the story-writing task that a start
  creates for a brief (REQ-15). Track G creates its task with it.
- ``start_of(feature)`` is the content of ``start`` without the reader's
  permission: conditions 1 to 8 of REQ-14's table and the two project
  conditions of row 9, in that order. ``feature`` is an entry of the
  features list, as ``features.read_feature`` holds it.
- ``for_reader(content, user)`` adds the reader's permission, after them.

**The briefs.** Each document of the type Build Brief in the project's
library repository that is not replaced is read on ``main``, all of them
with one call of ``features.read_main``; the working folder is not read. A
brief covers a Feature Specification when a cell of its column "Specs and
REQ ranges" links to the specification's file (``build_brief``); a covered
path whose record has another type covers nothing. ``approval`` is read from
the brief's header (``build_brief.approval``).

**Statements.** A fixed number, whatever the number of features: one for
the key's document, one for the repository's briefs and specifications, one
for their supersession links, one for the tasks of the covering briefs, and
those of ``prd_requests.project_reason``.

**The start** (REQ-15). ``start`` is ``POST /api/features/<key>/start``.
It checks, in this order, the permission, the body, the key and the repeat;
then it takes the library's lock (``gitrepo.git_lock``) and opens its one
transaction inside it, as the acceptance does. Inside, it reads the feature
once to learn the brief and the specifications of ``covers``, locks all of
them with one call of ``lock_records``, looks for the repeat again, and reads
the feature again: only that second read decides. It then creates the
story-writing task and sets each covered specification In Progress
(``in_progress.set_in_progress``). Every refusal rolls the whole transaction
back. It creates no story and moves no story.

``start_of`` and ``for_reader`` write nothing, keep no result between two
calls, take no lock and open no transaction: the start checks the conditions
again inside its own transaction, after its locks.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field

from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts import in_progress
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession, lock_records
from workitems import store, write_gate
from workitems.models import WorkItem

from . import build_brief, gitrepo
from .decisions import Refused, _body, _malformed
from .prd_requests import DRAFTING_AGENT, REQUEST_PERMISSION, project_reason, project_repository
from .views import library_view
from .work_items import _document

__all__ = ['BRIEF_TYPE', 'STORY_TASKS', 'task_id', 'start_of', 'for_reader',
           'REPLACED', 'REQUESTED', 'NOT_PLANNED', 'HAS_STORIES', 'NO_DOCUMENT', 'NO_BRIEF', 'NOT_APPROVED',
           'MORE_THAN_ONE', 'MAY_NOT_START', 'STORY_CONTRACT', 'TASK_PREFIX', 'START_DELETED', 'BRIEF_CHANGED',
           'start']

BRIEF_TYPE = 'Build Brief'

# The one fixed namespace of the ids of story-writing tasks (REQ-15).
STORY_TASKS = uuid.uuid5(uuid.NAMESPACE_URL, 'vertair:story-writing-task')

# The sentences of REQ-14's table, in its order.
REPLACED = 'This feature was replaced.'
REQUESTED = 'The stories for this feature are already requested.'
NOT_PLANNED = 'Only a planned feature can be started.'
HAS_STORIES = 'This feature already has stories.'
NO_DOCUMENT = 'This feature has no specification yet.'
NO_BRIEF = 'No build brief covers this feature yet.'
NOT_APPROVED = 'The build brief is not approved yet.'
MORE_THAN_ONE = 'More than one approved build brief covers this feature.'
# Row 9: the refusals of REQ-02, with the start in place of the merge
# (``feature_requests._ASKING``, ``_DOING`` and ``_require_permission``).
_ASKING = 'start a feature'
_DOING = 'starting a feature'
MAY_NOT_START = f'Starting a feature needs the permission {REQUEST_PERMISSION}.'

_PLANNED = 'planned'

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
START_DELETED = ('The story-writing task for this brief was deleted, so this brief cannot start a feature again. '
                 'Remove the feature from this brief and write a new build brief for it.')
BRIEF_CHANGED = 'The build brief of this feature changed. Open the feature again and check it before you start.'


def task_id(brief_id) -> uuid.UUID:
    """The id of the story-writing task that a start creates for the brief."""
    return uuid.uuid5(STORY_TASKS, str(brief_id))


@dataclass
class _Brief:
    record: Artifact
    path: str
    approval: str | None
    covered: list = field(default_factory=list)  # the covered specifications' records, in the brief's order

    def entry(self) -> dict:
        return {'id': str(self.record.id), 'name': _document(self.record)['name']}


@dataclass
class _Found:
    project: str | None = None
    covering: list = field(default_factory=list)  # the briefs that cover the feature
    task: str | None = None
    replaced: set = field(default_factory=set)
    relative: dict = field(default_factory=dict)
    repo: object = None


def _found(feature: dict) -> _Found:
    """The briefs that cover the feature, and the task of a start for one of
    them. A feature without a document is covered by none."""
    from . import features as features_view  # features imports this module

    if feature.get('document') is None:
        return _Found()
    project = features_view._project_of(feature['key'])
    repo = project_repository(project) if project is not None else None
    if repo is None:
        return _Found(project=project)
    records = list(Artifact.objects.filter(file__startswith=repo.record_path(''),
                                           document_type_id__in=(BRIEF_TYPE, FEATURE_TYPE))
                   .order_by('file', 'id'))
    relative = {record.id: features_view._relative(record, repo) for record in records}
    records = [record for record in records if relative[record.id] is not None]
    replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=[r.id for r in records])
                   .values_list('superseded_id', flat=True)) if records else set()
    briefs = [r for r in records if r.document_type_id == BRIEF_TYPE and r.id not in replaced]
    specifications = {}
    for record in records:
        if record.document_type_id == FEATURE_TYPE:
            specifications.setdefault(relative[record.id], record)

    texts = features_view.read_main(repo, [relative[b.id] for b in briefs]) if briefs else {}
    feature_id = uuid.UUID(feature['key'])
    covering = []
    for record in briefs:
        path = relative[record.id]
        text = texts.get(path)
        if text is None:
            continue
        brief = _Brief(record, path, build_brief.approval(text))
        brief.covered = [specifications[p] for p in build_brief.covered_paths(text, path) if p in specifications]
        if any(spec.id == feature_id for spec in brief.covered):
            covering.append(brief)

    task = None
    if covering:
        ids = [task_id(brief.record.id) for brief in covering]
        existing = set(WorkItem.objects.filter(id__in=ids).values_list('id', flat=True))
        task = next((str(i) for i in ids if i in existing), None)
    return _Found(project=project, covering=covering, task=task, replaced=replaced, relative=relative, repo=repo)


def _covers(brief: _Brief, found: _Found) -> list[dict]:
    """``covers``: each specification that the brief covers and that is not
    replaced, with its key and its name as the features list gives it, in
    the order of the brief."""
    from . import features as features_view

    specifications = [spec for spec in brief.covered if spec.id not in found.replaced]
    if not specifications:
        return []
    paths = [found.relative[spec.id] for spec in specifications]
    texts = features_view.read_main(found.repo, paths)
    return [{'key': str(spec.id), 'name': features_view._feature_name(texts.get(path), path)}
            for spec, path in zip(specifications, paths)]


def _project_refusal(project: str | None) -> str | None:
    """Row 9's two project conditions, as the sentence of REQ-02's refusal
    with the start in place of the merge (``feature_requests._check_project``)."""
    if project is None:
        return None
    reason = project_reason(project, _DOING)
    if reason is None:
        return None
    _status, code, message = reason
    if code == 'AGENT_NOT_ENABLED':
        message = f'{message} You cannot {_ASKING} there.'
    return message


def start_of(feature: dict) -> dict:
    """The content of ``start`` without the reader's permission: ``offered``,
    ``missing``, ``links``, ``brief``, ``approval``, ``covers`` and
    ``task``. ``offered`` is true only when conditions 1 to 8 and the two
    project conditions of row 9 hold; otherwise ``missing`` is the sentence
    of the first that does not."""
    found = _found(feature)
    approved = [brief for brief in found.covering if brief.approval is not None]
    the_brief = approved[0] if len(approved) == 1 else None

    links = []
    if feature.get('replaced'):
        missing = REPLACED
    elif found.task is not None:
        missing = REQUESTED
    elif feature.get('state') != _PLANNED:
        missing = NOT_PLANNED
    elif (feature.get('stories') or {}).get('total', 0):
        missing = HAS_STORIES
    elif feature.get('document') is None:
        missing = NO_DOCUMENT
    elif not found.covering:
        missing = NO_BRIEF
    elif not approved:
        missing, links = NOT_APPROVED, [brief.entry() for brief in found.covering]
    elif len(approved) > 1:
        missing, links = MORE_THAN_ONE, [brief.entry() for brief in approved]
    else:
        missing = _project_refusal(found.project)

    return {
        'offered': missing is None,
        'missing': missing,
        'links': links,
        'brief': the_brief.entry() if the_brief is not None else None,
        'approval': the_brief.approval if the_brief is not None else None,
        'covers': _covers(the_brief, found) if the_brief is not None else [],
        'task': found.task,
    }


def for_reader(content: dict, user) -> dict:
    """``start`` for this reader: ``content`` (``start_of``) with the reader's
    permission ``prd_requests.REQUEST_PERMISSION`` checked after every other
    condition. The start assigns nothing to the reader, so whether the reader
    can be assigned a work item does not matter."""
    content = dict(content)
    if content['offered'] and not user.has_perm(REQUEST_PERMISSION):
        content['offered'] = False
        content['missing'] = MAY_NOT_START
    return content


# -------------------------------------------------------------------- start

START_KEYS = {'brief'}


def _start_body(request) -> str:
    """The body: exactly the key ``brief``, a UUID in text. The id is
    returned in lower case."""
    body = _body(request, START_KEYS)
    if 'brief' not in body:
        raise _malformed("The request is missing the key 'brief'.")
    brief = body['brief']
    if not isinstance(brief, str) or not re.fullmatch(UUIDConverter.regex, brief.lower()):
        raise _malformed('The key brief must be a UUID.')
    return brief.lower()


def _feature_of(key: str) -> tuple[str | None, dict | None]:
    """The key's project and its feature, as ``features.read_feature`` finds
    them; (None, None) for a key that names no feature."""
    from . import features as features_view  # features imports this module

    project = features_view._project_of(key)
    if project is None:
        return None, None
    body, _extra = features_view._features_of(project)
    feature = next((entry for entry in body['features'] if entry['key'] == key), None)
    return (project, feature) if feature is not None else (None, None)


def _no_feature(key: str) -> Refused:
    """404, with the body of ``features.read_feature``."""
    refusal = Refused(404, 'NOT_FOUND', f'no feature {key!r}')
    refusal.response = JsonResponse({'error': f'no feature {key!r}'}, status=404)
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


def _keys(start: dict) -> set:
    return {uuid.UUID(entry['key']) for entry in start['covers']}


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


def _locked_and_judged(key: str, brief_id: str) -> tuple[str, set] | JsonResponse:
    """Inside the transaction: the first read, the row locks, the repeat
    again, and the second read, which alone decides. Returns the project and
    the covered specifications' ids, or the repeat's answer."""
    _project, first = _feature_of(key)
    first_start = start_of(first) if first is not None else None
    locked = _keys(first_start) if first_start is not None else set()
    briefs = {uuid.UUID(brief_id)}
    if first_start is not None and first_start['brief'] is not None:
        briefs.add(uuid.UUID(first_start['brief']['id']))
    lock_records(briefs | locked)

    repeated = _repeated(brief_id)
    if repeated is not None:
        return repeated

    project, feature = _feature_of(key)
    if feature is None:
        raise _no_feature(key)
    now = start_of(feature)
    if now['brief'] is not None and (now['brief']['id'] != brief_id or not _keys(now) <= locked):
        raise Refused(409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    if not now['offered']:
        raise Refused(409, 'NOT_OFFERED', now['missing'])
    return project, _keys(now)


def _start(request, caller, key: str) -> JsonResponse:
    if not request.user.has_perm(REQUEST_PERMISSION):
        raise Refused(403, 'MAY_NOT_REQUEST', MAY_NOT_START)
    brief_id = _start_body(request)
    if _feature_of(key)[1] is None:
        raise _no_feature(key)
    repeated = _repeated(brief_id)
    if repeated is not None:
        return repeated
    # The library's lock first, then the one transaction inside it (REQ-15,
    # as the acceptance does): a merge locks the brief and its
    # specifications in another order, under the same lock.
    with gitrepo.git_lock():
        try:
            with transaction.atomic():
                judged = _locked_and_judged(key, brief_id)
                if isinstance(judged, JsonResponse):
                    return judged
                project, covered = judged
                return _answer(_create(project, brief_id, covered, caller), 201)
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


@library_view(['POST'])
def start(request, caller, key: str):
    """``POST /api/features/<key>/start`` (REQ-15): ``{"brief": "<id>"}``
    gives ``{"task": "<id>"}``, 201 for a new task and 200 for a repeat."""
    try:
        return _start(request, caller, key)
    except Refused as refusal:
        return refusal.response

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

Nothing here writes, keeps a result between two calls, takes a lock or
opens a transaction: the start (track G) checks the conditions again inside
its own transaction, after its locks.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field

from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from workitems.models import WorkItem

from . import build_brief
from .prd_requests import REQUEST_PERMISSION, project_reason, project_repository
from .work_items import _document

__all__ = ['BRIEF_TYPE', 'STORY_TASKS', 'task_id', 'start_of', 'for_reader',
           'REPLACED', 'REQUESTED', 'NOT_PLANNED', 'HAS_STORIES', 'NO_DOCUMENT', 'NO_BRIEF', 'NOT_APPROVED',
           'MORE_THAN_ONE', 'MAY_NOT_START']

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

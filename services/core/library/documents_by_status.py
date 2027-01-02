"""
Documents by Status REQ-06, REQ-07, REQ-08 and Core's part of REQ-14: the
whole list of the Documents view in one read.

  GET /api/documents/by-status

The body is ``{attention, groups, failures}`` (REQ-06):

- ``attention``: the documents that wait for the reader (REQ-08), one entry
  for each document with all its open items, or None when that part could
  not be read.
- ``groups``: the seven status groups, in the order of PRD §7.10, each with
  the specifications that it holds (REQ-07). A specification is in one
  group only. The group is worked out at each read and never stored.
- ``failures``: one entry for each part that could not be read (REQ-14).

**Which specifications.** The projects of ``features.library_projects``
are taken by library, the repository of ``prd_requests.project_repository``
(Shared Library REQ-14). For each library the documents come from
``features._features_of``, which reads the repository's PRD and Feature
Specification records and their files, of every project; its second value
gives each document's status, state, title, whether it has a started story,
whether it is replaced, and whether git failed. So a shared PRD, a planned
row and a specification each appear once, and a specification without a
project is listed too. The specifications outside these repositories are
read here, with the same functions. Replaced documents are not listed.

**Cost.** The statements are a fixed number for each library, whatever the
number of specifications: those of ``_features_of`` (once more for each
further project whose PRD no project read before has, ``_read_library``),
and here one for the
specifications outside the projects' repositories, one for their
supersession links, two for their stories (``_story_baselines``), one for
the features of the parts that failed (only when a library or the part
outside the libraries did), and those of the first group, which do not grow
with the number of its items either.
Git runs once for each library (in ``_features_of``), once for
each other repository that holds a specification, and once more for each
repository that holds a document of the first group. A document outside
every repository is read from its stored file.

**No write** (REQ-15): the read writes no row and sends no command.

The access rule is that of every library read (``library_view``): a
signed-in library account, else 401; an agent's credential 403; any method
but GET answers 405.
"""

from __future__ import annotations

import logging
import os
import posixpath
import uuid

from django.db.models import Exists, OuterRef, Q
from django.http import JsonResponse

from artifacts import storage
from artifacts.definition_steps import DRAFTS_LINK_TYPE, REVIEWS_LINK_TYPE
from artifacts.models import FEATURE_TYPE, PRD_TYPE, SOURCE_GIT, Artifact, ArtifactSupersession
from workitems.models import ProjectStatusConfig, WorkItem, WorkItemApproval, WorkItemArtifactLink, WorkItemLink
from workitems.status_vocabulary import TERMINAL_STATUSES, baseline_of

from . import documents as library_documents
from . import document_projects, features, gitrepo
from .decision_state import open_decisions, went_back_decisions
from .prd_requests import project_repository
from .views import library_view
from .work_items import _document

__all__ = ['GROUPS', 'by_status', 'read', 'ref_of']

logger = logging.getLogger(__name__)

# PRD §7.10's order; None is "No status".
GROUPS = ('Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered', None)
_STATE_GROUP = {features.STATE_IN_PROGRESS: 'In Progress', features.STATE_DELIVERED: 'Delivered'}

KIND_APPROVAL = 'approval'
KIND_REVIEW = 'review'
KIND_DECISION = 'decision'
_KIND_ORDER = {KIND_APPROVAL: 0, KIND_REVIEW: 1, KIND_DECISION: 2}

PART_ATTENTION = 'attention'
PART_SPECIFICATIONS = 'specifications'
ATTENTION_REASON = 'Core could not read what needs your attention.'
PROJECT_REASON = 'Core could not read the specifications of this project.'
OUTSIDE_REASON = "Core could not read the specifications outside the projects' repositories."


class _GitFailed(Exception):
    """A run of git ended with an error."""


# ----------------------------------------------------------------- files

def ref_of(record: Artifact) -> str:
    """The text that opens the document in the document view (REQ-06):
    ``git/<repository>/<path>``, or the id outside every repository."""
    if record.source == SOURCE_GIT and gitrepo.split_record_path(record.path) is not None:
        return record.path
    return str(record.id)


def _stored_text(record: Artifact) -> str | None:
    """The text of a document outside every repository, from its stored
    file (as ``documents.resolve`` and ``read_bytes`` open it, without a
    statement), or None when it cannot be read."""
    try:
        root = os.path.realpath(record.file.storage.location)
        relative = storage.artifact_relative_path(record.id)
        document = library_documents.Document(ref=str(record.id), artifact=record, in_git_portion=False,
                                              root=root, relative=relative)
        content = library_documents.read_bytes(document)
        return content.decode('utf-8') if content is not None else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _texts(records) -> tuple[dict, set]:
    """Each record's text by id, with one run of git for each repository,
    and the names of the repositories whose run failed. A record of a
    failed repository gets None."""
    texts = {}
    by_repo = {}
    for record in records:
        parts = gitrepo.split_record_path(record.path) if record.source == SOURCE_GIT else None
        if parts is None:
            texts[record.id] = _stored_text(record)
        else:
            by_repo.setdefault(parts[0], []).append((record.id, parts[1]))
    failed = set()
    for name in sorted(by_repo):
        entries = by_repo[name]
        try:
            repo = gitrepo.Repo(name)
            if not repo.exists():  # no repository on main: its files are missing, and git is not run
                read, ok = {}, True
            else:
                read, ok = features.read_main_checked(repo, [path for _, path in entries])
        except (gitrepo.BadPath, OSError):
            read, ok = {}, False
        if not ok:
            failed.add(name)
        for record_id, path in entries:
            texts[record_id] = read.get(path)
    return texts, failed


def _file_name(record: Artifact) -> str:
    if record.source == SOURCE_GIT:
        return posixpath.basename(record.path)
    return record.original_filename or posixpath.basename(record.path or '') or str(record.id)


def _title(record: Artifact, text: str | None) -> str:
    """REQ-06's title: a PRD's as ``_prd_title`` gives it, a feature
    specification's as ``_feature_name``, any other document's first
    heading, else its file name."""
    name = _document(record)['name']
    if record.document_type_id == PRD_TYPE:
        return features._prd_title(text, name)
    if record.document_type_id == FEATURE_TYPE:
        return features._feature_name(text, name)
    return features._first_heading(text) or _file_name(record)


# -------------------------------------------------------- specifications

def _outside_records(project_prefixes):
    """The PRD and Feature Specification records outside every project's
    repository, replaced ones included: the one definition of "outside",
    which ``_outside`` and ``_unknown_features`` share. A query, not run."""
    query = Artifact.objects.filter(document_type_id__in=(PRD_TYPE, FEATURE_TYPE))
    for prefix in project_prefixes:
        query = query.exclude(file__startswith=prefix)
    return query


def _outside(project_prefixes) -> list[dict]:
    """The specifications outside every project's repository that are not
    replaced, in the form of ``_features_of``'s ``documents``. One statement
    for the records, one for their supersession links, two for their
    stories; git or the stored file for the texts. Raises ``_GitFailed``
    when a run of git fails."""
    records = list(_outside_records(project_prefixes).order_by('file', 'id'))
    if not records:
        return []
    replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=[r.id for r in records])
                   .values_list('superseded_id', flat=True))
    live = [r for r in records if r.id not in replaced]
    baselines = features._story_baselines([r.id for r in live if r.document_type_id == FEATURE_TYPE])
    texts, failed = _texts(live)
    if failed:
        raise _GitFailed(sorted(failed))
    out = []
    for record in live:
        is_feature = record.document_type_id == FEATURE_TYPE
        stories = baselines.get(record.id, []) if is_feature else []
        state = features.feature_state(stories, record.status, True)[0] if is_feature else None
        out.append({'record': record, 'title': _title(record, texts.get(record.id)), 'status': record.status,
                    'state': state, 'started': features.started(stories), 'replaced': False})
    return out


def _unknown_features(failed_prefixes, outside_prefixes=None) -> set:
    """The governing PRDs of the live feature specifications of the parts
    that could not be read: the libraries whose record paths start with one
    of ``failed_prefixes``, and, when ``outside_prefixes`` is given, the
    specifications outside the connected libraries (``_outside_records``).
    Those features have no state (REQ-07). One statement, only when a part
    failed."""
    if not failed_prefixes and outside_prefixes is None:
        return set()
    where = Q()
    for prefix in failed_prefixes:
        where |= Q(file__startswith=prefix)
    if outside_prefixes is not None:
        where |= Q(id__in=_outside_records(outside_prefixes).values('id'))
    return set(Artifact.objects.filter(where, document_type_id=FEATURE_TYPE, governing_prd__isnull=False)
               .exclude(Exists(ArtifactSupersession.objects.filter(superseded_id=OuterRef('id'))))
               .values_list('governing_prd_id', flat=True))


def _libraries(projects) -> list[tuple]:
    """The connected projects by library (Shared Library REQ-14):
    ``(repository, projects)``, in the order of each library's first
    project. The repository is ``project_repository``'s. A project whose
    repository cannot be found stands alone with None, so that its read
    fails as the read of one project."""
    libraries = {}
    for project in projects:
        try:
            repo = project_repository(project)
        except Exception:
            repo = None
        key = ('repo', repo.name) if repo is not None else ('project', project)
        libraries.setdefault(key, (repo, []))[1].append(project)
    return list(libraries.values())


def _prd_names(record: Artifact) -> tuple[str, ...]:
    return document_projects.of(record).names


def _read_library(projects: list[str]) -> tuple[dict, list[dict]]:
    """One library's documents (``_features_of``'s ``documents``, of every
    project) and the bodies that were read for it. The first project's
    list is read; another project's list is read only while a live PRD of
    the library belongs to no project read so far, because only the list of
    one of its projects reads the PRD's capability table. A library whose
    PRDs all have the first project, as on an install with one project, is
    read once. Raises on any failure, and ``_GitFailed`` when a run of git
    fails."""
    documents = {}
    bodies = []
    read = []
    project = projects[0]
    while project is not None:
        body, extra = features._features_of(project)
        if extra['gitFailed']:
            raise _GitFailed(project)
        read.append(project)
        bodies.append(body)
        documents.update(extra['documents'])
        waiting = [names for names in (_prd_names(entry['record']) for entry in documents.values()
                                       if entry['record'].document_type_id == PRD_TYPE and not entry['replaced'])
                   if not set(names) & set(read)]
        candidates = [p for p in projects if p not in read and any(p in names for names in waiting)]
        # The project that has the most of the waiting PRDs, the first of them on a tie.
        project = max(candidates, key=lambda p: sum(p in names for names in waiting)) if candidates else None
    return documents, bodies


def _group_of(entry: dict, prd_features: dict, readable_tables: set, unknown: set | None) -> str | None:
    """REQ-07: the first row that applies decides. The states are
    ``feature_state``'s; nothing here computes one. ``unknown`` holds the
    PRDs with a feature of no state; None means no PRD can be known to have
    all its features, so rows 2 and 3 apply to none."""
    record = entry['record']
    if record.document_type_id == FEATURE_TYPE:
        if entry['started']:
            return _STATE_GROUP.get(entry['state'], entry['status'])
        return entry['status']
    states = prd_features.get(record.id, [])
    if (states and record.id in readable_tables and unknown is not None and record.id not in unknown
            and None not in states):
        if all(state == features.STATE_DELIVERED for state in states):
            return 'Delivered'
        if any(state in (features.STATE_IN_PROGRESS, features.STATE_DELIVERED) for state in states):
            return 'In Progress'
    return entry['status']


def _specifications() -> tuple[list[dict], list[dict]]:
    """The seven groups and the failures of the part ``specifications``.
    Each library is one part, whatever the number of its connected
    projects: its documents are listed once, and a library that cannot be
    read is one failure, named by its first project (Shared Library
    REQ-14)."""
    failures = []
    entries = []
    planned = {}
    readable_tables = set()
    prd_titles = {}
    prefixes = []
    failed_prefixes = []
    for repo, projects in _libraries(features.library_projects()):
        prefix = repo.record_path('') if repo is not None else None
        if prefix is not None:
            prefixes.append(prefix)
        try:
            documents, bodies = _read_library(projects)
        except Exception:
            logger.exception('documents by status: the specifications of %s could not be read', ', '.join(projects))
            if prefix is not None:
                failed_prefixes.append(prefix)
            failures.append({'part': PART_SPECIFICATIONS, 'project': projects[0], 'reason': PROJECT_REASON})
            continue
        unreadable = set()
        for body in bodies:
            unreadable |= {entry['prd'] for entry in body['unreadable']}
            for prd in body['prds']:
                prd_titles.setdefault(prd['id'], prd['title'])
            for feature in body['features']:
                if feature['document'] is None and feature['prd'] is not None:  # a planned row of a table
                    # A planned row of a shared PRD is in the list of each of its projects: it counts once.
                    planned.setdefault(feature['key'], (uuid.UUID(feature['prd']), feature['state']))
        for entry in documents.values():
            record = entry['record']
            if record.document_type_id == PRD_TYPE and str(record.id) not in unreadable:
                readable_tables.add(record.id)
            entries.append(entry)
    prd_features = {}
    for prd_id, state in planned.values():
        prd_features.setdefault(prd_id, []).append(state)
    outside_failed = False
    try:
        entries += _outside(prefixes)
    except Exception:
        logger.exception('documents by status: the specifications outside the projects could not be read')
        failures.append({'part': PART_SPECIFICATIONS, 'project': None, 'reason': OUTSIDE_REASON})
        outside_failed = True
    entries = [entry for entry in entries if not entry['replaced']]
    for entry in entries:
        record = entry['record']
        if record.document_type_id == PRD_TYPE:
            prd_titles[str(record.id)] = entry['title']
        elif record.governing_prd_id is not None:
            prd_features.setdefault(record.governing_prd_id, []).append(entry['state'])
    try:
        unknown = _unknown_features(failed_prefixes, prefixes if outside_failed else None)
    except Exception:
        # Only reached after a part failed, which ``failures`` already names.
        logger.exception('documents by status: the features of the parts that failed could not be read')
        unknown = None

    grouped = {status: [] for status in GROUPS}
    for entry in entries:
        record = entry['record']
        group = _group_of(entry, prd_features, readable_tables, unknown)
        prd_title = None
        if record.document_type_id == FEATURE_TYPE and record.governing_prd_id is not None:
            prd_title = prd_titles.get(str(record.governing_prd_id))
        grouped[group if group in grouped else None].append({
            'id': str(record.id), 'ref': ref_of(record), 'title': entry['title'],
            'type': record.document_type_id, 'prdTitle': prd_title,
        })
    groups = []
    for status in GROUPS:
        listed = sorted(grouped[status], key=lambda d: (d['title'].casefold(), d['title'], d['ref'], d['id']))
        groups.append({'status': status, 'documents': listed})
    return groups, failures


# ------------------------------------------------------------ attention

def _baselines(rows) -> dict:
    """Each row's baseline by id, with one statement for the custom
    statuses of their projects. ``rows`` are ``(id, status, project)``."""
    projects = {project for _, _, project in rows}
    custom = {}
    if projects:
        for row in ProjectStatusConfig.objects.filter(project__in=projects).values(
                'project', 'status', 'baseline_status'):
            custom.setdefault(row['project'], []).append(row)
    return {item_id: baseline_of(status, custom.get(project, [])) for item_id, status, project in rows}


def _approval_items(username: str) -> list[tuple]:
    """``(document id, kind, created_at, item id, name)`` for each approval
    that is assigned to the person and not closed: no outcome, and a
    status whose baseline is not terminal (``approvals._is_closed``)."""
    items = list(WorkItem.objects.filter(assignee_user__username=username, approval_record__isnull=False)
                 .values_list('id', 'status', 'project', 'created_at', 'display_name'))
    if not items:
        return []
    baselines = _baselines([(i, s, p) for i, s, p, _, _ in items])
    answers = {row[0]: row[1:] for row in WorkItemApproval.objects.filter(work_item_id__in=[i[0] for i in items])
               .values_list('work_item_id', 'artifact_id', 'outcome')}
    out = []
    for item_id, _status, _project, created, name in items:
        artifact_id, outcome = answers.get(item_id, (None, None))
        if artifact_id is None or outcome is not None or baselines[item_id] in TERMINAL_STATUSES:
            continue
        out.append((artifact_id, KIND_APPROVAL, created, item_id, name))
    return out


def _first_links(from_ids, link_type: str, **where) -> dict:
    """Each item's first link of the type, by created_at and id, as
    ``prd_reviews`` takes it: from the item's id to the linked item's id."""
    first = {}
    for source, target in (WorkItemLink.objects.filter(from_work_item_id__in=from_ids, link_type=link_type, **where)
                           .order_by('created_at', 'id').values_list('from_work_item_id', 'to_work_item_id')):
        first.setdefault(source, target)
    return first


def _review_items(username: str) -> list[tuple]:
    """Each document of the draft that an open PRD review of the person
    names (``prd_reviews.drafting_task_id``, ``_documents`` and
    ``_is_open``), read for all the reviews together."""
    reviews = list(WorkItem.objects.filter(
        Exists(WorkItemLink.objects.filter(from_work_item_id=OuterRef('id'), link_type=REVIEWS_LINK_TYPE,
                                           to_work_item__deleted_at__isnull=True)),
        type='task', assignee_user__username=username,
    ).values_list('id', 'status', 'project', 'created_at', 'display_name'))
    if not reviews:
        return []
    baselines = _baselines([(i, s, p) for i, s, p, _, _ in reviews])
    reviews = [r for r in reviews if baselines[r[0]] not in TERMINAL_STATUSES]
    if not reviews:
        return []
    drafting = _first_links([r[0] for r in reviews], REVIEWS_LINK_TYPE, to_work_item__deleted_at__isnull=True)
    steps = _first_links(set(drafting.values()), DRAFTS_LINK_TYPE)
    documents = {}
    for step_id, artifact_id in (WorkItemArtifactLink.objects.filter(work_item_id__in=set(steps.values()))
                                 .order_by('position', 'id').values_list('work_item_id', 'artifact_id')):
        documents.setdefault(step_id, []).append(artifact_id)
    out = []
    for item_id, _status, _project, created, name in reviews:
        step_id = steps.get(drafting.get(item_id))
        for artifact_id in dict.fromkeys(documents.get(step_id, [])):
            out.append((artifact_id, KIND_REVIEW, created, item_id, name))
    return out


def _decision_items(username: str) -> list[tuple]:
    """Each document linked to an open decision of the person
    (``open_decisions``): the decision's artifact links, whoever made them.
    A decision that went back to the asker (decision-status.md REQ-07) waits
    for no answer from the person, so it is left out."""
    known = {row[0]: row for row in open_decisions().filter(assignee_user__username=username)
             .exclude(id__in=went_back_decisions().values('id'))
             .values_list('id', 'created_at', 'display_name')}
    if not known:
        return []
    out = []
    seen = set()
    for item_id, artifact_id in (WorkItemArtifactLink.objects.filter(work_item_id__in=list(known))
                                 .order_by('position', 'id').values_list('work_item_id', 'artifact_id')):
        if (item_id, artifact_id) in seen:
            continue
        seen.add((item_id, artifact_id))
        _, created, name = known[item_id]
        out.append((artifact_id, KIND_DECISION, created, item_id, name))
    return out


def _attention(username: str) -> list[dict]:
    """REQ-08's first group for the person. Raises on any failure, and
    ``_GitFailed`` when a run of git fails."""
    items = _approval_items(username) + _review_items(username) + _decision_items(username)
    if not items:
        return []
    records = {r.id: r for r in Artifact.objects.filter(id__in={i[0] for i in items})}
    texts, failed = _texts(records.values())
    if failed:
        raise _GitFailed(sorted(failed))
    by_document = {}
    for artifact_id, kind, created, item_id, name in items:
        if artifact_id in records:
            by_document.setdefault(artifact_id, []).append((kind, created, item_id, name))
    out = []
    for artifact_id, entries in by_document.items():
        record = records[artifact_id]
        entries.sort(key=lambda e: (_KIND_ORDER[e[0]], e[1], str(e[2])))
        out.append({
            'document': {'id': str(record.id), 'ref': ref_of(record), 'title': _title(record, texts.get(record.id)),
                         'type': record.document_type_id},
            'items': [{'id': str(item_id), 'kind': kind, 'name': name} for kind, _, item_id, name in entries],
        })
    out.sort(key=lambda e: (e['document']['title'].casefold(), e['document']['title'], e['document']['ref']))
    return out


# ------------------------------------------------------------------ read

def read(username: str) -> dict:
    """REQ-06's body for the person. A failed part is named in
    ``failures`` and its cause goes to the log (REQ-14)."""
    failures = []
    try:
        attention = _attention(username)
    except Exception:
        logger.exception('documents by status: what needs the attention of %s could not be read', username)
        attention = None
        failures.append({'part': PART_ATTENTION, 'project': None, 'reason': ATTENTION_REASON})
    groups, spec_failures = _specifications()
    return {'attention': attention, 'groups': groups, 'failures': failures + spec_failures}


@library_view(['GET'])
def by_status(request, caller):
    return JsonResponse(read(caller.username))

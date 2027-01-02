"""
The features of a project — Features View REQ-08, REQ-09, and Core's part
of REQ-13.

  GET /api/features?project=<name>   the list
  GET /api/features/<key>            one feature (``read_feature``)

A *feature* is a document of the type Feature Specification in the
project's library repository, replaced ones included, or a planned row of a
PRD's capability table that has no document (REQ-07,
``library.capability_table``). The project's library repository is
``prd_requests.project_repository``'s (Shared Library REQ-01). Several
projects can share one library: a document belongs to the projects of its
answer (``document_projects.of``, Shared Library REQ-02), and the list of a
project holds only its own PRDs and specifications, and the planned rows of
its PRDs (Shared Library REQ-12).

Every PRD and feature file of one request is read from ``main`` with one
run of ``git cat-file --batch`` (``read_main``). Nothing is stored: the
state is worked out at each read by ``feature_state``, the one function that
computes it.

**Statements.** The list runs a fixed number of database statements,
whatever the number of features and stories: one for the repository's PRD
and feature records, one for the supersession links, one for the counted
stories, one for the custom statuses of their projects, one for the
governing PRDs outside the repository (only when there are any), and the
statements of ``work_items._governing_documents`` for
``storiesWithoutFeature``. The read writes no row: it does not go through
``readstore.list_work_items``, which logs each read.

**The marks** (REQ-10) are read for all features at once by ``read_marks``
and given to ``_marks`` one feature at a time: ``feature_causes`` gives why
a feature needs attention, and the single read uses it too, and
``shipped_in`` the release that shipped it. Their statements are a fixed
number too: the counted stories, the custom statuses, the subtasks and
theirs, the open markers, the links of open decisions, those of
``acceptance.current_checks``, and one for the releases.

**The single read** answers with the feature as the list gives it, built by
the same code (``_features_of``), and adds ``stateReason``, ``causes``,
``storyList``, ``tokens``, ``replaces`` and ``replacedBy``
(``feature_details``), and ``briefs``, the build briefs on ``main`` that
are not replaced and cover the feature, approved or not (Reshape Features
REQ-14, ``feature_start.briefs_of``); the list has no ``briefs``. A feature
is not started from its own read: a build starts from its brief
(``feature_start``). Its key is the one of the list: a Feature
Specification's id, or ``<PRD id>:<name>`` for a planned row. The document
of the key names the project (``_reading_of``): the project of its answer,
the first project of the PRD for a planned row, and for a specification
whose project is missing the first project of its PRD, whose list the read
extends by that one specification. A key that the list does not hold
answers 404. Its statements are a
fixed number too: those of the list, one for the key's document, and those
of ``feature_details``: the linked stories, their subtasks, the open
decisions that affect a story, the pull requests, those of
``acceptance.current_checks``, those of ``token_totals.stories_total``, which
depend on the depth of the tree and not on its width, and one for the
supersession links, and those of ``feature_start.briefs_of``, which are a
fixed number too.

The access rule is that of every library read (``library_view``): a
signed-in library account, else 401; any method but GET answers 405.
Both reads name ``read_scope``, so a chat's token may ``GET`` them as the
chat's person (Chat on Every Page REQ-09). Neither answer depends on the
reader, and neither is logged.
"""

from __future__ import annotations

import posixpath
import re
import uuid

from django.conf import settings
from django.db.models import Q
from django.http import JsonResponse

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SCOPE_READ, STATUS_DELIVERED, Artifact, ArtifactSupersession
from workitems import acceptance, parking, registry, token_totals
from workitems.models import (
    ProjectStatusConfig, WorkItem, WorkItemArtifact, WorkItemLink, WorkItemReleaseDetail,
)
from workitems.release_check import UNSETTLED
from workitems.releases import parse_version
from workitems.status_vocabulary import baseline_of
from workitems.store import normalize_reference

from . import capability_table, document_projects, feature_start, gitrepo
from .decision_state import open_decisions
from .decisions import AFFECTS_LINKS
from .prd_requests import project_repository
from .threads import strip_markers
from .views import library_view
from .work_items import _document, _governing_documents

__all__ = ['read_main', 'read_main_checked', 'started', 'feature_state', 'story_counts', 'counted_stories',
           'feature_causes', 'shipped_in', 'read_marks', 'list_features', 'feature_details', 'read_feature']

STATE_PLANNED = 'planned'
STATE_IN_PROGRESS = 'in-progress'
STATE_DELIVERED = 'delivered'
STATUS_IN_PROGRESS = 'In Progress'

_HEADING = re.compile(r'^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$')
_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
_FEATURE_PREFIX = re.compile(r'^Feature Specification:\s*', re.IGNORECASE)
_TITLE_SEPARATOR = ' \u2014 '


# ------------------------------------------------------------ main's files

def read_main(repo: gitrepo.Repo, paths) -> dict:
    """Each path's text on ``main``, or None for a file that cannot be read:
    one that is missing, is no file, or is not UTF-8. All of them are read
    with one run of ``git cat-file --batch`` through ``Repo.git``; the sizes
    of its answer are counted in bytes. It ignores git's exit code: a run
    that fails gives None for every file. ``read_main_checked`` tells the
    two apart."""
    return read_main_checked(repo, paths)[0]


def read_main_checked(repo: gitrepo.Repo, paths) -> tuple[dict, bool]:
    """``read_main``'s texts, and whether the run of git ended without an
    error (Documents by Status REQ-14). A file that is only missing from
    ``main`` is no error: ``cat-file --batch`` names it missing and exits 0.
    No paths run no git, and that counts as a good run."""
    paths = list(dict.fromkeys(paths))
    out = {path: None for path in paths}
    asked = [path for path in paths if '\n' not in path and '\r' not in path]
    if not asked:
        return out, True
    request = b''.join(f'{gitrepo.MAIN_BRANCH}:{path}\n'.encode('utf-8') for path in asked)
    result = repo.git('cat-file', '--batch', stdin=request, check=False)
    if result.returncode != 0:
        return out, False
    data = result.stdout or b''
    position = 0
    for path in asked:
        end = data.find(b'\n', position)
        if end < 0:
            break
        header = data[position:end].split(b' ')
        position = end + 1
        if len(header) != 3 or not header[2].isdigit():
            continue  # "<object> missing" or "ambiguous": no content follows
        size = int(header[2])
        content = data[position:position + size]
        position += size + 1  # the content, then one newline
        if header[1] != b'blob' or len(content) != size:
            continue
        try:
            out[path] = content.decode('utf-8')
        except UnicodeDecodeError:
            pass
    return out, True


def _first_heading(text: str | None) -> str | None:
    """The document's first ``#`` heading outside fenced code, without its
    comment markers, or None."""
    if text is None:
        return None
    fence = None
    for line in text.splitlines():
        marker = _FENCE.match(line)
        if marker:
            mark = marker.group(1)
            if fence is None:
                fence = mark
            elif mark[0] == fence[0] and len(mark) >= len(fence):
                fence = None
            continue
        if fence is None:
            heading = _HEADING.match(line)
            if heading:
                return strip_markers(heading.group(1)).strip() or None
    return None


def _file_name_in_words(path: str) -> str:
    """``features/story-gate.md`` as "Story gate"."""
    words = posixpath.basename(path).removesuffix('.md').replace('-', ' ')
    return words[:1].upper() + words[1:]


def _prd_title(text: str | None, name: str) -> str:
    heading = _first_heading(text)
    if heading is None:
        return name
    if heading.startswith('Vertair') and _TITLE_SEPARATOR in heading:
        return heading.split(_TITLE_SEPARATOR, 1)[1].strip() or name
    return heading


def _feature_name(text: str | None, path: str) -> str:
    heading = _first_heading(text)
    if heading is not None:
        heading = _FEATURE_PREFIX.sub('', heading).strip()
    return heading or _file_name_in_words(path)


# ------------------------------------------------------------------ state

def _counted(stories) -> list[str | None]:
    """The counted members of ``stories``: every baseline but
    ``cancelled``. A story whose status Core no longer knows (the baseline
    None) counts, is not done and has left ``proposed``."""
    return [baseline for baseline in stories if baseline != 'cancelled']


def story_counts(stories) -> dict:
    """``{'done', 'total'}`` of REQ-08 over the same ``stories`` as
    ``feature_state``: ``total`` counts the counted stories."""
    counted = _counted(stories)
    return {'done': sum(1 for baseline in counted if baseline == 'done'), 'total': len(counted)}


def started(stories) -> bool:
    """Whether one of ``stories`` (the members that ``feature_state`` takes)
    is a started story: its baseline is neither ``proposed`` nor
    ``cancelled``. A story whose baseline Core no longer knows has started."""
    return any(baseline not in ('proposed', 'cancelled') for baseline in stories)


def _stories_word(count: int) -> str:
    return 'story' if count == 1 else 'stories'


def feature_state(stories, status, has_document) -> tuple[str | None, str]:
    """A feature's ``state`` and ``stateReason`` (REQ-09); the first row of
    REQ-09's table that applies decides.

    - ``stories`` holds one member for each story that names the feature by
      its feature link and is not deleted: the baseline of that story's
      status (``status_vocabulary.baseline_of``), such as ``'done'`` for a
      custom status whose baseline is ``done``. A story of the baseline
      ``cancelled`` is not counted, so a feature whose stories are all
      cancelled has no stories. A story whose status has no baseline (None)
      is counted as a story that has started and is not done. A task or
      a bug is never a member: the caller passes stories only.
    - ``status`` is the document's status, or None when it is empty.
    - ``has_document`` is false for a planned row of a capability table.
    """
    counted = _counted(stories)
    total = len(counted)
    if total:
        done = sum(1 for baseline in counted if baseline == 'done')
        word = _stories_word(total)
        if done == total:
            reason = 'The 1 story is done.' if total == 1 else f'All {total} stories are done.'
            return STATE_DELIVERED, reason
        if any(baseline != 'proposed' for baseline in counted):
            verb = 'is' if total == 1 else 'are'
            return STATE_IN_PROGRESS, f'{done} of {total} {word} {verb} done.'
        return STATE_PLANNED, f'None of its {total} {word} has started.'
    if not has_document:
        return STATE_PLANNED, "It is a row of its PRD's capability table. It has no specification yet."
    if not status:
        return None, 'It has no stories, and its document has no status.'
    reason = f"It has no stories. Its document's status is {status}."
    if status == STATUS_DELIVERED:
        return STATE_DELIVERED, reason
    if status == STATUS_IN_PROGRESS:
        return STATE_IN_PROGRESS, reason
    return STATE_PLANNED, reason


def _story_baselines(feature_ids) -> dict:
    """Each feature's ``stories`` for ``feature_state``: the baselines of
    the stories, of any project, whose specification link names it. Two
    statements: the stories, and the custom statuses of their projects."""
    if not feature_ids:
        return {}
    rows = list(WorkItem.objects.filter(type='story', specification_link__artifact_id__in=feature_ids)
                .values_list('specification_link__artifact_id', 'status', 'project'))
    projects = {project for _, _, project in rows}
    custom = {}
    if projects:
        for row in ProjectStatusConfig.objects.filter(project__in=projects).values(
                'project', 'status', 'baseline_status'):
            custom.setdefault(row['project'], []).append(row)
    out = {}
    for artifact_id, status, project in rows:
        out.setdefault(artifact_id, []).append(baseline_of(status, custom.get(project, [])))
    return out


def _stories_without_feature(project: str) -> int:
    """The project's stories that the task view shows for Type "story" and
    Feature "none": the task view's own selection (the project's stories
    that are not deleted, ``readstore.list_work_items``) and its own rule of
    the governing feature (``work_items._governing_documents``)."""
    stories = list(WorkItem.objects.filter(project=project, type='story'))
    if not stories:
        return 0
    governing = _governing_documents(stories)
    return sum(1 for story in stories if governing[story.id]['feature'] is None)


# ------------------------------------------------------------------ marks

CAUSE_OPEN_DECISION = 'open-decision'
CAUSE_BLOCKED = 'blocked'
CAUSE_FAILED_CHECK = 'failed-check'
_CAUSE_ORDER = (CAUSE_OPEN_DECISION, CAUSE_BLOCKED, CAUSE_FAILED_CHECK)
# Core has no status named "blocked" (REQ-10): these baselines are blocked.
_BLOCKED_BASELINES = ('needs-clarification', 'failed')


def counted_stories(feature_ids) -> dict:
    """Each feature's counted stories, by feature id, an empty list for a
    feature without one: the stories, of any project and not deleted, whose
    specification link names it and whose status's baseline is not
    ``cancelled``, as ``feature_state`` counts them; a status without a
    baseline counts, with the baseline None. Each story is ``{'id', 'name', 'project', 'baseline'}``,
    oldest first. Two statements: the stories, and the custom statuses of
    their projects."""
    if not feature_ids:
        return {}
    rows = list(WorkItem.objects.filter(type='story', specification_link__artifact_id__in=feature_ids)
                .order_by('created_at', 'id')
                .values_list('specification_link__artifact_id', 'id', 'display_name', 'status', 'project'))
    custom = _custom_statuses({project for *_, project in rows})
    out = {feature_id: [] for feature_id in feature_ids}
    for artifact_id, item_id, name, status, project in rows:
        baseline = baseline_of(status, custom.get(project, []))
        if _counted([baseline]):
            out[artifact_id].append(
                {'id': item_id, 'name': name, 'project': project, 'baseline': baseline})
    return out


def _custom_statuses(projects) -> dict:
    custom = {}
    if projects:
        for row in ProjectStatusConfig.objects.filter(project__in=list(projects)).values(
                'project', 'status', 'baseline_status'):
            custom.setdefault(row['project'], []).append(row)
    return custom


def feature_causes(stories_of: dict) -> dict:
    """Why each feature needs attention (REQ-10), by feature id: a list of
    ``{'kind', 'item': {'id', 'name'}}``, empty when nothing does.
    ``stories_of`` is what ``counted_stories`` gives. The item is the story
    or the subtask the cause holds for; the causes come story by story,
    oldest first, the story before its subtasks, and in the order
    open decision, blocked, failed check for one item.

    - ``open-decision``: an open decision (``decision_state.open_decisions``)
      has a link of a type in ``AFFECTS_LINKS`` to the item.
    - ``blocked``: the item's parked marker is open
      (``parking.open_markers``), or its status's baseline is
      ``needs-clarification`` or ``failed``.
    - ``failed-check``: a story that is not done, whose current check
      (``acceptance.current_checks``) has a verdict in ``UNSETTLED``.

    A subtask that is deleted or whose baseline is ``cancelled`` has no
    cause. The statements are the same for one feature and for many: the
    subtasks, the custom statuses of their projects, the open markers, the
    links of open decisions, and those of ``acceptance.current_checks``."""
    stories = [story for each in stories_of.values() for story in each]
    out = {feature_id: [] for feature_id in stories_of}
    if not stories:
        return out
    story_ids = list(dict.fromkeys(story['id'] for story in stories))
    subtasks = list(WorkItem.objects.filter(parent_id__in=story_ids).order_by('created_at', 'id'))
    custom = _custom_statuses({item.project for item in subtasks})
    children = {}
    for item in subtasks:
        baseline = baseline_of(item.status, custom.get(item.project, []))
        if baseline != 'cancelled':
            children.setdefault(item.parent_id, []).append(
                {'id': item.id, 'name': item.display_name, 'baseline': baseline})
    items = [*story_ids, *(child['id'] for each in children.values() for child in each)]
    parked = set(parking.open_markers([WorkItem(id=item_id) for item_id in items]))
    decided = set(WorkItemLink.objects.filter(
        to_work_item_id__in=items, link_type__in=AFFECTS_LINKS,
        from_work_item_id__in=open_decisions().values('id')).values_list('to_work_item_id', flat=True))
    checks = acceptance.current_checks(story_ids)

    def causes_of(item_id, name, baseline, story: bool) -> list[dict]:
        kinds = set()
        if item_id in decided:
            kinds.add(CAUSE_OPEN_DECISION)
        if item_id in parked or baseline in _BLOCKED_BASELINES:
            kinds.add(CAUSE_BLOCKED)
        if story and baseline != 'done':
            check = checks.get(item_id)
            if check is not None and check.verdict in UNSETTLED:
                kinds.add(CAUSE_FAILED_CHECK)
        return [{'kind': kind, 'item': {'id': str(item_id), 'name': name}} for kind in _CAUSE_ORDER if kind in kinds]

    for feature_id, each in stories_of.items():
        for story in each:
            out[feature_id] += causes_of(story['id'], story['name'], story['baseline'], True)
            for child in children.get(story['id'], []):
                out[feature_id] += causes_of(child['id'], child['name'], child['baseline'], False)
    return out


def _runs_here(version: str | None, project: str) -> bool | None:
    """Whether this install runs ``version`` of ``project`` or a later one
    (REQ-10), or None when Core cannot tell: the project is not the setting
    ``VERTAIR_RELEASES_PROJECT``, or a version cannot be read."""
    releases_project = getattr(settings, 'VERTAIR_RELEASES_PROJECT', '') or ''
    if not releases_project or releases_project != project:
        return None
    named = parse_version(version) if version else None
    running = parse_version(getattr(settings, 'VERTAIR_RELEASE', '') or '')
    if named is None or running is None:
        return None
    return running >= named


def shipped_in(stories_of: dict) -> dict:
    """Each feature's ``shippedIn`` (REQ-10), by feature id: the release that
    shipped the last of its counted stories, or None. A story ships in the
    earliest release that names its id in ``contents.stories``, has a
    ``deployed_at`` and is not deleted; the mark names the latest of those,
    and only when every counted story shipped. One statement for the
    releases, whatever the number of features."""
    out = {feature_id: None for feature_id in stories_of}
    if not any(stories_of.values()):
        return out
    releases = (WorkItemReleaseDetail.objects
                .filter(deployed_at__isnull=False, work_item__deleted_at__isnull=True)
                .order_by('deployed_at', 'work_item_id')
                .values_list('work_item_id', 'work_item__project', 'tag', 'version', 'deployed_at', 'contents'))
    first = {}
    for release in releases:
        contents = release[5]
        entries = contents.get('stories') if isinstance(contents, dict) else None
        for entry in entries if isinstance(entries, list) else []:
            if isinstance(entry, dict) and isinstance(entry.get('id'), str):
                first.setdefault(entry['id'], release)
    for feature_id, each in stories_of.items():
        found = [first.get(str(story['id'])) for story in each]
        if not found or any(release is None for release in found):
            continue
        latest = max(found, key=lambda release: (release[4], str(release[0])))
        release_id, project, tag, version = latest[:4]
        named = tag or version or None
        out[feature_id] = {'version': named, 'releaseId': str(release_id), 'runsHere': _runs_here(named, project)}
    return out


def read_marks(feature_ids) -> dict:
    """What ``_marks`` needs for all of ``feature_ids``, read at once, by
    the text of each feature's id, which is its ``key``."""
    stories_of = counted_stories(feature_ids)
    causes, shipped = feature_causes(stories_of), shipped_in(stories_of)
    return {'causes': {str(key): value for key, value in causes.items()},
            'shippedIn': {str(key): value for key, value in shipped.items()}}


def _marks(feature: dict, marks: dict) -> dict:
    """``needsAttention`` and ``shippedIn`` of one feature (REQ-10), from
    ``read_marks``. A planned row of a capability table has no stories, so
    it needs no attention and has shipped in no release."""
    key = feature['key'] if feature['document'] is not None else None
    return {'needsAttention': bool(marks['causes'].get(key)), 'shippedIn': marks['shippedIn'].get(key)}


# ------------------------------------------------------------------- list

def library_projects() -> list[str]:
    """Every connected project (``document_projects.is_connected``): each
    registered project that has a library repository, sorted by name."""
    return [name for name in sorted(registry.get_project_names()) if project_repository(name) is not None]


def _relative(record: Artifact, repo: gitrepo.Repo) -> str | None:
    parts = gitrepo.split_record_path(record.path)
    if parts is None or parts[0] != repo.name:
        return None
    return parts[1]


def _sort_key(title: str | None, name: str, key: str) -> tuple:
    return (title is None, (title or '').casefold(), title or '', name.casefold(), name, key)


def features_of(project: str) -> dict:
    """The body of REQ-08's list for a project that has a library repository,
    without ``projects`` and ``project``."""
    return _features_of(project)[0]


def _answers(records: list[Artifact], prds: dict) -> dict:
    """Each record's answer (``document_projects.of``), by id. ``prds`` holds
    every governing PRD of the records by id, so that no record costs a
    query."""
    return {record.id: document_projects.of(record, prds.get(record.governing_prd_id)) for record in records}


def _features_of(project: str, also=()) -> tuple[dict, dict]:
    """``features_of``'s body, and what the single read adds to one of its
    features, by key: ``reasons``, each feature's ``stateReason``, and
    ``causes``, each Feature Specification's causes (``feature_causes``).

    The body holds what belongs to ``project`` (Shared Library REQ-12): each
    specification whose answer names it, each PRD whose answer names it,
    and the planned rows of such a PRD. The capability table is given every
    specification of the repository, so that a row whose specification
    belongs to another project is not planned here. A PRD that cannot be
    read from ``main`` is reported only under its own projects. ``also``
    holds ids of specifications without a project (``_reading_of``) that
    are added to the features; no list passes it.

    For the read of Documents by Status (``documents_by_status``) the second
    value also holds ``documents``, each PRD and Feature Specification record
    of the repository by id, replaced ones included, of every project:
    ``record``, ``title`` (as the list names it), ``status``, ``state``
    (``feature_state``'s, None for a PRD), ``started`` (whether it has a
    started story) and ``replaced``; and ``gitFailed``, whether the run of
    git that read the files ended with an error. The body does not change
    with them."""
    repo = project_repository(project)
    records = list(Artifact.objects.filter(file__startswith=repo.record_path(''),
                                           document_type_id__in=(PRD_TYPE, FEATURE_TYPE))
                   .order_by('file', 'id'))
    relative = {record.id: _relative(record, repo) for record in records}
    records = [record for record in records if relative[record.id] is not None]
    replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=[r.id for r in records])
                   .values_list('superseded_id', flat=True)) if records else set()
    prds = [r for r in records if r.document_type_id == PRD_TYPE]
    specifications = [r for r in records if r.document_type_id == FEATURE_TYPE]

    texts, git_ok = read_main_checked(repo, [relative[r.id] for r in records])

    known_prds = {r.id: r for r in prds}
    outside = {s.governing_prd_id for s in specifications
               if s.governing_prd_id is not None and s.governing_prd_id not in known_prds}
    outside_prds = {r.id: r for r in Artifact.objects.filter(id__in=outside)} if outside else {}

    answers = _answers(records, {**known_prds, **outside_prds})
    added = {str(key) for key in also}
    mine_prds = [p for p in prds if project in answers[p.id].names]
    mine_specifications = [s for s in specifications
                           if project in answers[s.id].names or str(s.id) in added]

    def prd_entry(record: Artifact) -> dict:
        label = _document(record)['name']
        text = texts.get(relative.get(record.id)) if record.id in known_prds else None
        return {'id': str(record.id), 'name': label, 'title': _prd_title(text, label)}

    baselines = _story_baselines([s.id for s in specifications])
    marks = read_marks([s.id for s in specifications])
    features = []
    reasons = {}
    documents = {}
    mine = {s.id for s in mine_specifications}
    for prd in prds:
        label = _document(prd)['name']
        documents[str(prd.id)] = {'record': prd, 'title': _prd_title(texts.get(relative[prd.id]), label),
                                  'status': prd.status, 'state': None, 'started': False,
                                  'replaced': prd.id in replaced}
    for spec in specifications:
        stories = baselines.get(spec.id, [])
        state, reason = feature_state(stories, spec.status, True)
        documents[str(spec.id)] = {'record': spec, 'title': _feature_name(texts.get(relative[spec.id]),
                                                                          relative[spec.id]),
                                   'status': spec.status, 'state': state, 'started': started(stories),
                                   'replaced': spec.id in replaced}
        if spec.id not in mine:
            continue
        reasons[str(spec.id)] = reason
        feature = {
            'key': str(spec.id),
            'name': _feature_name(texts.get(relative[spec.id]), relative[spec.id]),
            'document': _document(spec),
            'prd': str(spec.governing_prd_id) if spec.governing_prd_id is not None else None,
            'state': state,
            'stories': story_counts(stories),
        }
        feature.update(_marks(feature, marks))
        feature['replaced'] = spec.id in replaced
        features.append(feature)

    unreadable = []
    table_features = [{'path': relative[s.id], 'governed': None} for s in specifications]
    live_prds = [p for p in mine_prds if p.id not in replaced]
    for prd in live_prds:
        path = relative[prd.id]
        text = texts.get(path)
        if text is None:
            unreadable.append({'prd': str(prd.id), 'reason': 'it cannot be read from main'})
            continue
        for entry, spec in zip(table_features, specifications):
            entry['governed'] = spec.governing_prd_id == prd.id
        table = capability_table.read(text, path, table_features)
        if table['unreadable'] is not None:
            unreadable.append({'prd': str(prd.id), 'reason': table['unreadable']})
            continue
        for planned in table['planned']:
            state, reason = feature_state([], None, False)
            feature = {'key': f'{prd.id}:{planned["key_name"]}', 'name': planned['name'], 'document': None,
                       'prd': str(prd.id), 'state': state, 'stories': story_counts([])}
            reasons[feature['key']] = reason
            feature.update(_marks(feature, marks))
            feature['replaced'] = False
            features.append(feature)

    governing = {f['prd'] for f in features if f['prd'] is not None}
    listed = [p for p in mine_prds if p.id not in replaced or str(p.id) in governing]
    listed += [outside_prds[i] for i in sorted(outside_prds, key=str) if str(i) in governing]
    prd_entries = [prd_entry(p) for p in listed]
    prd_entries.sort(key=lambda p: _sort_key(p['title'], p['name'], p['id']))
    titles = {p['id']: p['title'] for p in prd_entries}
    features.sort(key=lambda f: _sort_key(titles.get(f['prd']) if f['prd'] else None, f['name'], f['key']))

    body = {'prds': prd_entries, 'features': features, 'unreadable': unreadable,
            'storiesWithoutFeature': _stories_without_feature(project)}
    return body, {'reasons': reasons, 'causes': marks['causes'], 'documents': documents, 'gitFailed': not git_ok}


def _default_project(projects: list[str]) -> str | None:
    """The project of the list without ``project`` in the address (REQ-12):
    the one that the one library is named after when it is registered, and
    otherwise the first of ``projects``. ``document_projects._named`` is the
    one place where a repository's name names a project."""
    repos = gitrepo.list_repos()
    if len(repos) == 1:
        named = document_projects._named(repos[0]).names
        if named and named[0] in projects:
            return named[0]
    return projects[0] if projects else None


@library_view(['GET'], read_scope=SCOPE_READ)
def list_features(request, caller):
    projects = library_projects()
    asked = request.GET.get('project')
    if asked is None:
        project = _default_project(projects)
    elif asked in projects:
        project = asked
    else:
        return JsonResponse({'error': f'no project {asked!r} with a library repository'}, status=404)
    if project is None:
        return JsonResponse({'projects': projects, 'project': None, 'prds': [], 'features': [], 'unreadable': [],
                             'storiesWithoutFeature': 0})
    return JsonResponse({'projects': projects, 'project': project, **features_of(project)})


# ------------------------------------------------------------ single read

def _story_list(document_id) -> list[dict]:
    """``storyList`` of REQ-08: each story, of any project and not deleted,
    whose specification link names the document, cancelled ones included,
    oldest first. A subtask is a live work item whose parent is the story;
    a cancelled one shows with its status. ``decisions`` are the open
    decisions with a link of a type in ``AFFECTS_LINKS`` to the story.
    ``pullRequests`` are the ``pull_request`` associations of the story and
    of its subtasks, each address once (``store.normalize_reference``), in
    the order they were recorded. ``check`` is the story's current check
    (``acceptance.current_checks``). The statements are the same for any
    number of stories and subtasks."""
    stories = list(WorkItem.objects.filter(type='story', specification_link__artifact_id=document_id)
                   .order_by('created_at', 'id').values_list('id', 'display_name', 'status'))
    if not stories:
        return []
    story_ids = [item_id for item_id, _, _ in stories]
    subtasks = {}
    parent_of = {item_id: item_id for item_id in story_ids}
    for item_id, parent_id, name, status in (WorkItem.objects.filter(parent_id__in=story_ids)
                                             .order_by('created_at', 'id')
                                             .values_list('id', 'parent_id', 'display_name', 'status')):
        subtasks.setdefault(parent_id, []).append({'id': str(item_id), 'name': name, 'status': status})
        parent_of.setdefault(item_id, parent_id)
    decisions = {}
    for story_id, decision_id, name in (WorkItemLink.objects
                                        .filter(to_work_item_id__in=story_ids, link_type__in=AFFECTS_LINKS,
                                                from_work_item_id__in=open_decisions().values('id'))
                                        .order_by('from_work_item__created_at', 'from_work_item_id')
                                        .values_list('to_work_item_id', 'from_work_item_id',
                                                     'from_work_item__display_name')):
        entries = decisions.setdefault(story_id, {})
        entries.setdefault(str(decision_id), {'id': str(decision_id), 'name': name})
    pull_requests = {}
    for item_id, reference in (WorkItemArtifact.objects
                               .filter(work_item_id__in=list(parent_of), artifact_type='pull_request')
                               .order_by('created_at', 'id').values_list('work_item_id', 'reference')):
        entries = pull_requests.setdefault(parent_of[item_id], {})
        entries.setdefault(normalize_reference(reference), {'url': reference})
    checks = acceptance.current_checks(story_ids)

    def check_of(story_id):
        check = checks.get(story_id)
        return None if check is None else {'id': str(check.id), 'verdict': check.verdict}

    return [{'id': str(item_id), 'name': name, 'status': status, 'subtasks': subtasks.get(item_id, []),
             'decisions': list(decisions.get(item_id, {}).values()),
             'pullRequests': list(pull_requests.get(item_id, {}).values()), 'check': check_of(item_id)}
            for item_id, name, status in stories]


def _supersessions(document_id, listed: dict) -> tuple[list[dict], list[dict]]:
    """``replaces`` and ``replacedBy``: the documents that the supersession
    links name on either side of this one, as ``key`` and ``name``, and only
    those that ``listed``, the list's features by key, holds. One
    statement."""
    replaces, replaced_by = [], []
    for superseding, superseded in (ArtifactSupersession.objects
                                    .filter(Q(superseding_id=document_id) | Q(superseded_id=document_id))
                                    .order_by('id').values_list('superseding_id', 'superseded_id')):
        if superseding == superseded:
            continue
        mine = superseding == document_id
        other = listed.get(str(superseded if mine else superseding))
        if other is None:
            continue
        entry = {'key': other['key'], 'name': other['name']}
        target = replaces if mine else replaced_by
        if entry not in target:
            target.append(entry)
    return replaces, replaced_by


def feature_details(feature: dict, listed: dict, extra: dict) -> dict:
    """What the single read adds to ``feature``, one of the list's features
    (REQ-08). ``listed`` is the list's features by key, and ``extra`` what
    ``_features_of`` gives beside the body. A planned row has no stories,
    no causes, no tokens and no supersession links."""
    key = feature['key']
    details = {'stateReason': extra['reasons'][key], 'causes': [], 'storyList': [], 'tokens': None,
               'replaces': [], 'replacedBy': []}
    if feature['document'] is None:
        return details
    document_id = uuid.UUID(key)
    story_list = _story_list(document_id)
    replaces, replaced_by = _supersessions(document_id, listed)
    details.update({
        'causes': extra['causes'].get(key, []),
        'storyList': story_list,
        'tokens': token_totals.stories_total([uuid.UUID(story['id']) for story in story_list]),
        'replaces': replaces,
        'replacedBy': replaced_by,
    })
    return details


def _key_record(key: str) -> tuple[Artifact | None, bool]:
    """The document of the key, with its governing PRD, and whether the key
    is that of a planned row (``<PRD id>:<name>``)."""
    head, planned, _ = key.partition(':')
    try:
        document_id = uuid.UUID(head)
    except ValueError:
        return None, bool(planned)
    return Artifact.objects.select_related('governing_prd').filter(id=document_id).first(), bool(planned)


def _connected(project: str, record: Artifact) -> bool:
    parts = gitrepo.split_record_path(record.path)
    return parts is not None and document_projects.is_connected(project, parts[0])


def _project_of(key: str) -> str | None:
    """The project of the key's answer (``document_projects.of``), or None
    when the project is missing or the key names nothing. A planned row, or
    a PRD, of several projects gives the first project of the PRD.

    A key whose document is neither a PRD nor a Feature Specification (a
    build brief, for ``feature_start``) gives the project that its library
    repository is named after, as before the shared library: REQ-02's
    answer has no project for such a document. One statement."""
    return _project_of_record(*_key_record(key))


def _project_of_record(record: Artifact | None, planned: bool) -> str | None:
    if record is None:
        return None
    if planned and record.document_type_id != PRD_TYPE:
        return None
    if record.document_type_id in (PRD_TYPE, FEATURE_TYPE):
        names = document_projects.of(record).names
    else:
        parts = gitrepo.split_record_path(record.path)
        names = document_projects._named(parts[0]).names if parts is not None else ()
    if not names or not _connected(names[0], record):
        return None
    return names[0]


def _reading_of(key: str) -> tuple[str | None, str | None]:
    """The project whose list is read for the feature of ``key``, and the id
    of a specification without a project that this read must add
    (``_features_of``'s ``also``). For a specification whose project is
    missing, the first project of its PRD and the specification's id. One
    statement."""
    record, planned = _key_record(key)
    project = _project_of_record(record, planned)
    if project is not None:
        return project, None
    if record is None or planned or record.document_type_id != FEATURE_TYPE:
        return None, None
    answer = document_projects.of(record)
    if not answer.missing or not answer.choices or not _connected(answer.choices[0], record):
        return None, None
    return answer.choices[0], str(record.id)


@library_view(['GET'], read_scope=SCOPE_READ)
def read_feature(request, caller, key: str):
    project, also = _reading_of(key)
    if project is not None:
        body, extra = _features_of(project, also=(also,) if also else ())
        listed = {feature['key']: feature for feature in body['features']}
        feature = listed.get(key)
        if feature is not None:
            return JsonResponse({**feature, **feature_details(feature, listed, extra),
                                 'briefs': feature_start.briefs_of(feature)})
    return JsonResponse({'error': f'no feature {key!r}'}, status=404)

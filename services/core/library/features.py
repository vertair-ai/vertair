"""
The features of a project — Features View REQ-08 (the list), REQ-09.

  GET /api/features?project=<name>   the list

A *feature* is a document of the type Feature Specification in the
project's library repository, replaced ones included, or a planned row of a
PRD's capability table that has no document (REQ-07,
``library.capability_table``). The project's library repository is the one
of the project's name with a working tree (``prd_requests.project_repository``).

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

**The marks.** ``needsAttention`` is false and ``shippedIn`` null for every
feature in this version; ``_marks`` is where track B3 fills them.

The access rule is that of every library read (``library_view``): a
signed-in library account, else 401; any method but GET answers 405.
"""

from __future__ import annotations

import posixpath
import re

from django.http import JsonResponse

from artifacts.models import FEATURE_TYPE, PRD_TYPE, STATUS_DELIVERED, Artifact, ArtifactSupersession
from workitems import registry
from workitems.models import ProjectStatusConfig, WorkItem
from workitems.status_vocabulary import baseline_of

from . import capability_table, gitrepo
from .prd_requests import project_repository
from .views import library_view
from .work_items import _document, _governing_documents

__all__ = ['read_main', 'feature_state', 'story_counts', 'list_features']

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
    of its answer are counted in bytes."""
    paths = list(dict.fromkeys(paths))
    out = {path: None for path in paths}
    asked = [path for path in paths if '\n' not in path and '\r' not in path]
    if not asked:
        return out
    request = b''.join(f'{gitrepo.MAIN_BRANCH}:{path}\n'.encode('utf-8') for path in asked)
    result = repo.git('cat-file', '--batch', stdin=request, check=False)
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
    return out


def _first_heading(text: str | None) -> str | None:
    """The document's first ``#`` heading outside fenced code, or None."""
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
                return heading.group(1).strip() or None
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

def _counted(stories) -> list[str]:
    return [baseline for baseline in stories if baseline is not None and baseline != 'cancelled']


def story_counts(stories) -> dict:
    """``{'done', 'total'}`` of REQ-08 over the same ``stories`` as
    ``feature_state``: ``total`` counts the counted stories."""
    counted = _counted(stories)
    return {'done': sum(1 for baseline in counted if baseline == 'done'), 'total': len(counted)}


def _stories_word(count: int) -> str:
    return 'story' if count == 1 else 'stories'


def feature_state(stories, status, has_document) -> tuple[str | None, str]:
    """A feature's ``state`` and ``stateReason`` (REQ-09); the first row of
    REQ-09's table that applies decides.

    - ``stories`` holds one member for each story that names the feature by
      its feature link and is not deleted: the baseline of that story's
      status (``status_vocabulary.baseline_of``), such as ``'done'`` for a
      custom status whose baseline is ``done``. A story of the baseline
      ``cancelled``, or whose status has no baseline (None), is not counted,
      so a feature whose stories are all cancelled has no stories. A task or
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

def _marks(feature: dict) -> dict:
    """``needsAttention`` and ``shippedIn`` of one feature. Track B3 (REQ-10)
    fills them here; until then a feature needs no attention and has shipped
    in no release."""
    return {'needsAttention': False, 'shippedIn': None}


# ------------------------------------------------------------------- list

def library_projects() -> list[str]:
    """The projects of the registry that have a library repository, by name."""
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

    texts = read_main(repo, [relative[r.id] for r in records])

    known_prds = {r.id: r for r in prds}
    outside = {s.governing_prd_id for s in specifications
               if s.governing_prd_id is not None and s.governing_prd_id not in known_prds}
    outside_prds = {r.id: r for r in Artifact.objects.filter(id__in=outside)} if outside else {}

    def prd_entry(record: Artifact) -> dict:
        label = _document(record)['name']
        text = texts.get(relative.get(record.id)) if record.id in known_prds else None
        return {'id': str(record.id), 'name': label, 'title': _prd_title(text, label)}

    baselines = _story_baselines([s.id for s in specifications])
    features = []
    for spec in specifications:
        stories = baselines.get(spec.id, [])
        state, _reason = feature_state(stories, spec.status, True)
        feature = {
            'key': str(spec.id),
            'name': _feature_name(texts.get(relative[spec.id]), relative[spec.id]),
            'document': _document(spec),
            'prd': str(spec.governing_prd_id) if spec.governing_prd_id is not None else None,
            'state': state,
            'stories': story_counts(stories),
        }
        feature.update(_marks(feature))
        feature['replaced'] = spec.id in replaced
        features.append(feature)

    unreadable = []
    table_features = [{'path': relative[s.id], 'governed': None} for s in specifications]
    live_prds = [p for p in prds if p.id not in replaced]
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
            state, _reason = feature_state([], None, False)
            feature = {'key': f'{prd.id}:{planned["key_name"]}', 'name': planned['name'], 'document': None,
                       'prd': str(prd.id), 'state': state, 'stories': story_counts([])}
            feature.update(_marks(feature))
            feature['replaced'] = False
            features.append(feature)

    governing = {f['prd'] for f in features if f['prd'] is not None}
    listed = [p for p in prds if p.id not in replaced or str(p.id) in governing]
    listed += [outside_prds[i] for i in sorted(outside_prds, key=str)]
    prd_entries = [prd_entry(p) for p in listed]
    prd_entries.sort(key=lambda p: _sort_key(p['title'], p['name'], p['id']))
    titles = {p['id']: p['title'] for p in prd_entries}
    features.sort(key=lambda f: _sort_key(titles.get(f['prd']) if f['prd'] else None, f['name'], f['key']))

    return {'prds': prd_entries, 'features': features, 'unreadable': unreadable,
            'storiesWithoutFeature': _stories_without_feature(project)}


@library_view(['GET'])
def list_features(request, caller):
    projects = library_projects()
    asked = request.GET.get('project')
    if asked is None:
        project = projects[0] if projects else None
    elif asked in projects:
        project = asked
    else:
        return JsonResponse({'error': f'no project {asked!r} with a library repository'}, status=404)
    if project is None:
        return JsonResponse({'projects': projects, 'project': None, 'prds': [], 'features': [], 'unreadable': [],
                             'storiesWithoutFeature': 0})
    return JsonResponse({'projects': projects, 'project': project, **features_of(project)})

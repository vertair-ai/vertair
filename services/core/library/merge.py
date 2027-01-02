"""
Merge to ``main`` — Agent Document Access REQ-16, REQ-17, REQ-18, REQ-19.

One merge, under ``gitrepo.git_lock``:

1. **Snapshot.** ``git add -A`` in the working tree and ``git write-tree``
   give the tree everyone has saved. If it differs from ``work``'s commit,
   a commit of it, ``C``, is made with ``work`` as its parent; it is on no
   branch yet.
2. **Merge.** ``git merge-tree --write-tree main C`` merges it with
   ``main`` without touching either checkout. If ``main`` moved since
   ``work`` was last made equal to it (a commit that did not pass through
   this merge, REQ-19), the snapshot applies on top of it; a content
   conflict refuses the merge with 409 and the paths, and neither branch
   changes. A result equal to ``main`` is ``nothing to merge``: no commit.
3. **Checks before the commit.** A ``documentType`` that is not one of
   Core's valid types, or that names a file the merge does not add, is
   refused with 400 (it is checked before anything, then against the
   merge's added files). A file whose record path ``git/<repo>/<path>`` is
   longer than the record's 255 characters is refused with 400 (I-36).
   A file on ``main`` that the merge would turn into a link or any other
   non-file (git mode other than ``100644``/``100755``), or a directory on
   ``main`` it would replace with one, is refused with 400 (REQ-17,
   REQ-18; §4 Security): ``main`` takes no link where a document was, as
   REQ-17 registers no added link. A Feature Specification this call types
   names its governing PRD in ``governingPrds``, by path or artifact id; the
   four refusals are ``_governing_prds``'s (Governing PRD Link REQ-03). They
   are decided from the call alone, so an added file the call gives no type
   holds nobody's merge up (REQ-09). ``documentProjects`` names the projects
   of an added PRD or Feature Specification; its five refusals are
   ``_document_projects``'s (Shared Library REQ-04). A specification whose
   PRD this merge adds is judged by the projects the call gives that PRD.
   ``documentIdentifiers`` and ``targetVersions`` give an added file its
   Document ID and its target version (Facts about a Document REQ-05): a
   bad value is refused with 400, a path the merge does not add with 400,
   and a Document ID named for two paths, or held by the record of another
   path, with 409 ``DOCUMENT_ID_IN_USE``.
4. **Commit.** One commit on ``main`` with the merged tree and ``main`` as
   its only parent (a squash), the actor in its ``Actor:`` trailer;
   ``main``'s checkout fast-forwards to it.
5. **work = main.** ``work`` moves to ``C`` and then, with
   ``git reset --keep``, to the new ``main``: the working tree takes what
   ``main`` gained from elsewhere and keeps any edit saved since the
   snapshot.
6. **Core learns it** (REQ-17, REQ-18), in one transaction after the
   commit: each added file is registered with the merge's actor (a path
   that already has a record keeps it, its type and its governing PRD, and is
   announced instead), the added PRDs before the documents they govern, and each
   changed registered document is announced with the commit. Each new
   specification's project is judged again under the PRDs' locks (Shared
   Library REQ-04): when it no longer fits, the specification is registered
   without a project and named in ``failed``. A new record takes the call's
   Document ID and target version through ``apply_metadata``, with the
   merge's actor; when that refuses (a Document ID taken in between), the
   record stays without them and is named in ``failed``. A record that
   existed already keeps its facts, and is named in ``failed`` when the call
   gave it one. If that
   transaction fails the merge stands, the response says ``coreNotified``
   ``no``, and the next reconcile pass makes the announcements (REQ-19).
7. **Automatic collaboration** (Automatic Collaboration REQ-01), still under
   the lock, in a transaction of its own: ``collaboration.after_merge``
   creates a task for a waiting comment thread when its conditions hold. It
   never raises, so it cannot change the response.
"""

from __future__ import annotations

import contextlib
import logging
import os
import stat
import uuid

from django.db import transaction
from django.db.models import Q

from artifacts.models import (ERROR_DOCUMENT_ID_IN_USE, FACT_DOCUMENT_IDENTIFIER, FACT_TARGET_VERSION, FEATURE_TYPE,
                              PRD_NO_RECORD, PRD_ONLY_FOR_FEATURE, PRD_REQUIRED, PRD_TYPE, PRD_WRONG_TYPE, Artifact,
                              DocumentType, MetadataRefused, _document_id_in_use, apply_metadata, clean_fact,
                              document_id_holder, lock_records, require_prd)

from . import announce, collaboration, document_projects as projects_of, gitrepo

logger = logging.getLogger(__name__)

SNAPSHOT_SUBJECT = 'Library working tree'
MERGE_SUBJECT = 'Merge the library working tree to main'


class MergeRefused(Exception):
    """Nothing was committed. ``status`` is the HTTP status to answer."""

    def __init__(self, status: int, body: dict):
        super().__init__(body.get('error'))
        self.status = status
        self.body = body


def _merge_tree(repo: gitrepo.Repo, ours: str, theirs: str) -> tuple[str, list[str]]:
    """The merged tree and the conflicted paths (none on a clean merge)."""
    result = repo.git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs,
                      check=False)
    if result.returncode not in (0, 1):
        raise gitrepo.GitError(('merge-tree',), result.returncode, result.stderr.decode('utf-8', 'replace'))
    fields = [f for f in result.stdout.decode('utf-8').split('\x00') if f]
    return fields[0], sorted(set(fields[1:])) if result.returncode == 1 else []


# Governing PRD Link REQ-03: why an added path that already had a record is in
# ``failed`` when the call typed it otherwise. The caller may not have the
# right to set metadata, so the merge never applies them.
KEPT_RECORD = ('the document already had a record: the type and the governing PRD were not applied; '
               'the metadata call sets them')

# Shared Library REQ-04: the same for the projects the call names.
KEPT_PROJECTS = ('the document already had a record: the projects were not applied; the metadata call sets them')
KEPT_RECORD_AND_PROJECTS = ('the document already had a record: the type, the governing PRD and the projects were '
                            'not applied; the metadata call sets them')

# Shared Library REQ-04: the reasons ``_document_projects`` refuses a merge.
PROJECTS_ONLY_FOR_NEW = f'only a new {PRD_TYPE} or a new {FEATURE_TYPE} of this merge has projects in documentProjects'
ONE_PROJECT_ONLY = f'a {FEATURE_TYPE} belongs to one project'

# Facts about a Document REQ-05: an added path whose record existed already
# keeps its facts, as it keeps its type; the call's values are not applied.
KEPT_FACTS = 'the record existed already, so its facts were not changed'

# Facts about a Document REQ-05: the new record is registered, but
# ``apply_metadata`` refused its facts (a Document ID taken in between).
FACTS_NOT_SET = 'registered without its Document ID and target version: {reason}. Set them with the metadata call'

# The call's keys for the two facts, by the fact's name.
FACT_KEYS = {FACT_DOCUMENT_IDENTIFIER: 'documentIdentifiers', FACT_TARGET_VERSION: 'targetVersions'}

REGULAR_FILE_MODES = ('100644', '100755')


def _changes(repo: gitrepo.Repo, old: str, new: str) -> tuple[list[str], list[str], list[str]]:
    """The paths a tree change adds, the paths it changes in place, and the
    paths on ``old`` it would make a link or other non-file: a file whose
    new mode is not a regular file's, or a removed file under a path the
    change makes a link or other non-file (a directory replaced by one)."""
    raw = repo.git('diff-tree', '-r', '--no-renames', '-z', old, new).stdout.decode('utf-8')
    fields = raw.split('\x00')
    added, changed, removed, non_files, linked = [], [], [], set(), []
    for i in range(0, len(fields) - 1, 2):
        new_mode, status = fields[i].split(' ')[1], fields[i][-1]
        path = fields[i + 1]
        if status == 'A':
            added.append(path)
            if new_mode not in REGULAR_FILE_MODES:
                non_files.add(path)
        elif status in ('M', 'T'):
            changed.append(path)
            if new_mode not in REGULAR_FILE_MODES:
                linked.append(path)
        elif status == 'D':
            removed.append(path)
    for path in removed:
        parts = path.split('/')
        ancestors = ('/'.join(parts[:n]) for n in range(1, len(parts)))
        linked.extend(a for a in ancestors if a in non_files)
    return added, changed, sorted(set(linked))


def _catch_up(repo: gitrepo.Repo, *, work_before: str, snapshot: str, target: str) -> bool:
    """Make ``work`` equal ``target``, keeping edits saved after the
    snapshot. Returns whether it did."""
    if snapshot != work_before:
        repo.git('update-ref', f'refs/heads/{gitrepo.WORK_BRANCH}', snapshot, work_before)
    if target == snapshot:
        return True
    try:
        result = repo.git('reset', '--quiet', '--keep', target, work_tree=True, check=False)
    except gitrepo.WorkTreeRefused as err:
        logger.error('library merge: work could not be moved to %s: %s', target, err)
        return False
    if result.returncode != 0:
        logger.error('library merge: work could not be moved to %s: %s', target,
                     result.stderr.decode('utf-8', 'replace').strip())
        return False
    return True


def _unregistrable(repo: gitrepo.Repo, relative: str) -> str | None:
    """Why a merged file cannot be registered, or None. Its path on ``main``
    must resolve under ``git/<repo>/`` to a regular file (§4, Security)."""
    full = os.path.join(repo.main_dir, relative)
    if os.path.realpath(full) != full:
        return 'resolves through a symbolic link'
    try:
        if not stat.S_ISREG(os.lstat(full).st_mode):
            return 'is not a regular file'
    except FileNotFoundError:
        return 'is missing from main'
    return None


def _notify_core(repo: gitrepo.Repo, *, commit: str, actor: str, added: list[str], changed: list[str],
                 document_types: dict[str, str], prds: dict[str, uuid.UUID | str],
                 document_projects: dict[str, list[str]] | None = None,
                 document_identifiers: dict[str, str] | None = None,
                 target_versions: dict[str, str] | None = None) -> dict:
    """REQ-17's registration and REQ-18's announcement, in one transaction.
    Never raises: a failure is ``coreNotified`` ``no``. ``prds`` is what
    ``_governing_prds`` returned: each added specification's PRD, by id, or by
    path when this merge registers it. ``document_projects`` is the call's
    ``documentProjects``, which ``_document_projects`` has checked.
    ``document_identifiers`` and ``target_versions`` are what
    ``validate_facts`` returned, which ``_facts`` has checked."""
    document_projects = document_projects or {}
    document_identifiers, target_versions = document_identifiers or {}, target_versions or {}
    registered, announced, failed = [], [], []
    try:
        with transaction.atomic():
            # The PRDs' rows stay locked until the records are written, so a PRD
            # cannot be retyped in between (REQ-03). They and the documents this
            # merge announces are locked together, in ``lock_records``'s order.
            existing = announce.records_by_path(repo.record_path(p) for p in added + changed)
            prd_ids = [prd for prd in prds.values() if isinstance(prd, uuid.UUID)]
            locked = lock_records([*(record.pk for record in existing.values()), *prd_ids]) if prd_ids else {}
            existing = {path: locked.get(record.pk, record) for path, record in existing.items()}
            # A PRD this merge adds is registered before the documents it governs.
            new_prds: dict[str, Artifact] = {}
            for relative in sorted(added, key=lambda path: document_types.get(path) != PRD_TYPE):
                record = existing.get(repo.record_path(relative))
                document_type, prd = document_types.get(relative), None
                if document_type == FEATURE_TYPE:
                    named = prds[relative]
                    prd = locked.get(named) if isinstance(named, uuid.UUID) else new_prds.get(named)
                if record is not None:
                    kept_link = document_type == FEATURE_TYPE and (
                        record.document_type_id != FEATURE_TYPE or prd is None or record.governing_prd_id != prd.pk)
                    # Shared Library REQ-04: an entry for a path with a record
                    # changes nothing, as for its type and its PRD.
                    kept_projects = relative in document_projects
                    if kept_link or kept_projects:
                        reason = (KEPT_RECORD_AND_PROJECTS if kept_link and kept_projects
                                  else KEPT_RECORD if kept_link else KEPT_PROJECTS)
                        failed.append({'path': relative, 'reason': reason})
                    # Facts about a Document REQ-05: an existing record keeps
                    # its facts, as it keeps its type.
                    if relative in document_identifiers or relative in target_versions:
                        failed.append({'path': relative, 'reason': KEPT_FACTS})
                    announce.announce_change(record, commit=commit)
                    announced.append({'path': relative, 'id': str(record.id)})
                    continue
                reason = _unregistrable(repo, relative)
                if reason is not None:
                    failed.append({'path': relative, 'reason': f'not registered: the file {reason}'})
                    continue
                if document_type == FEATURE_TYPE:
                    try:
                        require_prd(prd)
                    except MetadataRefused as err:
                        failed.append({'path': relative, 'reason': f'registered with no type and no governing PRD: '
                                                                   f'{err}. Set both with the metadata call'})
                        document_type = prd = None
                projects = list(document_projects.get(relative, ()))
                if document_type == FEATURE_TYPE:
                    projects, reason = _project_under_lock(repo, relative, prd, projects)
                    if reason is not None:
                        failed.append({'path': relative, 'reason': reason})
                elif document_type != PRD_TYPE:
                    projects = []
                artifact = announce.register_git_file(repo.record_path(relative), commit=commit, actor=actor,
                                                      document_type=document_type, governing_prd=prd,
                                                      projects=projects)
                if document_type == PRD_TYPE:
                    new_prds[relative] = artifact
                facts = {}
                if relative in document_identifiers:
                    facts['document_identifier'] = document_identifiers[relative]
                if relative in target_versions:
                    facts['target_version'] = target_versions[relative]
                if facts:
                    # The one function that writes a document's facts, with
                    # their history and their event (REQ-05). A Document ID
                    # taken since ``_facts`` is its refusal; the savepoint
                    # keeps the record and the rest of the merge's writes.
                    try:
                        with transaction.atomic():
                            apply_metadata(artifact.pk, actor=actor, **facts)
                    except MetadataRefused as err:
                        failed.append({'path': relative, 'reason': FACTS_NOT_SET.format(reason=err)})
                registered.append({'path': relative, 'id': str(artifact.id)})
            for relative in changed:
                record = existing.get(repo.record_path(relative))
                if record is not None:
                    announce.announce_change(record, commit=commit)
                    announced.append({'path': relative, 'id': str(record.id)})
    except Exception:  # noqa: BLE001 — the merge stands whatever failed (REQ-19)
        logger.exception('library merge %s: Core was not notified; the next reconcile pass announces it', commit)
        return {'coreNotified': 'no', 'registered': [], 'announced': [], 'failed': []}
    return {'coreNotified': 'yes', 'registered': registered, 'announced': announced, 'failed': failed}


def _project_under_lock(repo: gitrepo.Repo, relative: str, prd: Artifact,
                        named: list[str]) -> tuple[list[str], str | None]:
    """The project a new specification stores, judged again with its PRD's
    row locked (Shared Library REQ-04), and why it lost the one the call
    named, or None. ``prd`` is the PRD as it is now: a record this merge
    locked, or one it has just registered."""
    answer = projects_of.of(_will_be(repo, relative, FEATURE_TYPE, []), prd=prd)
    if not answer.choices:
        # A PRD of one project, or none: the specification stores nothing.
        if named and tuple(named) != answer.names:
            return [], (f'registered without a project: the project {named[0]} is no longer one of its {PRD_TYPE}, '
                        f'whose projects are: {", ".join(answer.names) or "none"}. Set it with the metadata call')
        return [], None
    if named and named[0] in answer.choices:
        return named[:1], None
    if named:
        why = f'the project {named[0]} is no longer one of its {PRD_TYPE}'
    else:
        why = f'its {PRD_TYPE} has become shared and documentProjects named no project for it'
    return [], (f'registered without a project: {why}; the projects of its {PRD_TYPE}: '
                f'{", ".join(answer.choices)}. Set it with the metadata call')


def _will_be(repo: gitrepo.Repo, relative: str, type_name: str | None, projects) -> Artifact:
    """An unsaved record of an added file as it will be registered, for
    ``document_projects.of``."""
    return Artifact(file=repo.record_path(relative), document_type_id=type_name, projects=list(projects or ()))


def validate_document_projects(document_projects) -> dict[str, list[str]]:
    """``{path: [project, ...]}``, each list of different, non-empty names
    (Shared Library REQ-04). What each names is checked against the merge
    (``_document_projects``)."""
    if document_projects is None:
        return {}
    if not isinstance(document_projects, dict) or not all(
            isinstance(path, str) and isinstance(names, list) and names
            and all(isinstance(name, str) and name for name in names) and len(set(names)) == len(names)
            for path, names in document_projects.items()):
        raise MergeRefused(400, {'error': 'documentProjects must map a path to a list of different, non-empty '
                                          'project names'})
    return {path: list(names) for path, names in document_projects.items()}


def _document_projects(repo: gitrepo.Repo, *, added: list[str], document_types: dict[str, str],
                       prds: dict[str, uuid.UUID | str],
                       document_projects: dict[str, list[str]]) -> None:
    """REQ-04's five refusals (Shared Library), each with every path it
    concerns, decided from the call and the records before anything is
    committed. ``prds`` is what ``_governing_prds`` returned. A specification
    whose PRD this merge adds is judged by the projects the call gives that
    PRD; a PRD without an entry belongs to its present answer."""
    def refuse(error: str, paths):
        if paths:
            raise MergeRefused(400, {'error': error, 'paths': sorted(paths)})

    if not document_projects and not any(name == FEATURE_TYPE for name in document_types.values()):
        return
    # 5. Only a new PRD or a new specification of this request.
    refuse(PROJECTS_ONLY_FOR_NEW, [path for path in document_projects
                                   if path not in added or document_types.get(path) not in (PRD_TYPE, FEATURE_TYPE)])
    # 4. Every name is registered and connected to this repository.
    unknown = sorted({name for names in document_projects.values() for name in names
                      if not projects_of.is_connected(name, repo.name)})
    refuse(f'not a project connected to the library repository {repo.name}: {", ".join(unknown)}',
           [path for path, names in document_projects.items() if set(names) & set(unknown)])
    # 3. A specification belongs to one project.
    refuse(ONE_PROJECT_ONLY, [path for path, names in document_projects.items()
                              if document_types.get(path) == FEATURE_TYPE and len(names) > 1])

    existing = {named for named in prds.values() if isinstance(named, uuid.UUID)}
    records = {row.pk: row for row in Artifact.objects.filter(pk__in=existing)}
    new_prds = {path: _will_be(repo, path, PRD_TYPE, document_projects.get(path))
                for path, name in document_types.items() if name == PRD_TYPE}
    wrong, missing = {}, {}
    for path, name in document_types.items():
        if name != FEATURE_TYPE:
            continue
        named = prds.get(path)
        prd = records.get(named) if isinstance(named, uuid.UUID) else new_prds.get(named)
        answer = projects_of.of(_will_be(repo, path, FEATURE_TYPE, []), prd=prd)
        given = document_projects.get(path)
        prd_names = answer.choices or answer.names
        if answer.choices and not given:
            missing[path] = prd_names
        elif given and given[0] not in prd_names:
            wrong[path] = (given[0], prd_names)
    # 2. A specification names a project that its PRD does not have.
    if wrong:
        refuse('; '.join(sorted({f'the project {project} is not one of its {PRD_TYPE}, whose projects are: '
                                 f'{", ".join(names) or "none"}' for project, names in wrong.values()})), wrong)
    # 1. A specification of a shared PRD names no project.
    if missing:
        refuse('; '.join(sorted({f'a project is missing in documentProjects; the projects of its {PRD_TYPE}: '
                                 f'{", ".join(names)}' for names in missing.values()})), missing)


def validate_facts(document_identifiers, target_versions) -> tuple[dict[str, str], dict[str, str]]:
    """``({path: Document ID}, {path: target version})``, each value as
    ``clean_fact`` stores it (Facts about a Document REQ-05). An empty value
    is dropped: a new record has no facts to clear. A bad value is refused
    with ``clean_fact``'s status and code, and every path that has one. What
    each path names is checked against the merge (``_facts``)."""
    maps = []
    for fact, given in ((FACT_DOCUMENT_IDENTIFIER, document_identifiers), (FACT_TARGET_VERSION, target_versions)):
        if given is None:
            maps.append({})
            continue
        key = FACT_KEYS[fact]
        if not isinstance(given, dict) or not all(isinstance(path, str) for path in given):
            raise MergeRefused(400, {'error': f'{key} must map a path to a text'})
        cleaned, refused, bad = {}, None, []
        for path, value in given.items():
            try:
                value = clean_fact(fact, value)
            except MetadataRefused as err:
                refused = refused or err
                bad.append(path)
                continue
            if value:
                cleaned[path] = value
        if refused is not None:
            raise MergeRefused(refused.http_status, {'error': refused.code, 'message': str(refused),
                                                     'paths': sorted(bad)})
        maps.append(cleaned)
    return maps[0], maps[1]


def _facts(repo: gitrepo.Repo, *, added: list[str], document_identifiers: dict[str, str],
           target_versions: dict[str, str]) -> None:
    """Facts about a Document REQ-05's refusals, decided before anything is
    committed: a path the merge does not add (400), one Document ID for two
    paths, and a Document ID that the record of another path holds (409)."""
    for fact, given in ((FACT_DOCUMENT_IDENTIFIER, document_identifiers), (FACT_TARGET_VERSION, target_versions)):
        strays = sorted(set(given) - set(added))
        if strays:
            raise MergeRefused(400, {'error': f'{FACT_KEYS[fact]} names files this merge does not add',
                                     'paths': strays})
    if not document_identifiers:
        return

    def in_use(message: str, paths) -> MergeRefused:
        return MergeRefused(409, {'error': ERROR_DOCUMENT_ID_IN_USE, 'message': message, 'paths': sorted(paths)})

    by_value: dict[str, list[str]] = {}
    for path, value in document_identifiers.items():
        by_value.setdefault(value, []).append(path)
    for value, paths in sorted(by_value.items()):
        if len(paths) > 1:
            paths = sorted(paths)
            raise in_use(f'The Document ID {value} is already used by {paths[0]}.', paths)
    existing = announce.records_by_path(repo.record_path(path) for path in document_identifiers)
    for path, value in sorted(document_identifiers.items()):
        own = existing.get(repo.record_path(path))
        holder = document_id_holder(value, besides=own.pk if own is not None else None)
        if holder is not None:
            raise in_use(str(_document_id_in_use(value, holder)), [path])


def validate_document_types(document_types) -> dict[str, str]:
    """``{path: type}``; every type one of Core's valid types (REQ-17)."""
    if document_types is None:
        return {}
    if not isinstance(document_types, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in document_types.items()):
        raise MergeRefused(400, {'error': 'documentTypes must map a path to a type name'})
    known = set(DocumentType.objects.filter(pk__in=list(document_types.values())).values_list('name', flat=True))
    invalid = sorted({v for v in document_types.values() if v not in known})
    if invalid:
        raise MergeRefused(400, {'error': f'not a valid document type: {", ".join(map(repr, invalid))}'})
    return document_types


def validate_governing_prds(governing_prds) -> dict[str, str]:
    """``{path: PRD}``, each PRD a path or an artifact id (Governing PRD Link
    REQ-03). What each names is checked against the merge
    (``_governing_prds``)."""
    if governing_prds is None:
        return {}
    if not isinstance(governing_prds, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in governing_prds.items()):
        raise MergeRefused(400, {'error': "governingPrds must map a path to the PRD's path or artifact id"})
    return governing_prds


def _governing_prds(repo: gitrepo.Repo, *, added: list[str], document_types: dict[str, str],
                    governing_prds: dict[str, str]) -> dict[str, uuid.UUID | str]:
    """The PRD of each Feature Specification the call types, or REQ-03's
    refusal with every path it concerns. A PRD with a record is its id; one
    this merge adds, and types as a PRD in the same call, is its path."""
    def refuse(error: str, paths: list[str]):
        if paths:
            raise MergeRefused(400, {'error': error, 'paths': sorted(paths)})

    specifications = {path for path, name in document_types.items() if name == FEATURE_TYPE}
    refuse(f'{PRD_REQUIRED} in governingPrds', list(specifications - set(governing_prds)))
    refuse(PRD_ONLY_FOR_FEATURE, list(set(governing_prds) - specifications))

    ids = {}
    for named in governing_prds.values():
        with contextlib.suppress(ValueError):
            ids[named] = uuid.UUID(named)
    rows = Artifact.objects.filter(
        Q(file__in=[repo.record_path(named) for named in governing_prds.values()]) | Q(pk__in=ids.values()),
    ).only('id', 'file', 'document_type')
    by_path, by_id = {row.path: row for row in rows}, {row.pk: row for row in rows}

    prds, unknown, wrong = {}, [], []
    for path, named in governing_prds.items():
        record = by_path.get(repo.record_path(named)) or by_id.get(ids.get(named))
        if record is not None:
            prds[path] = record.pk
            is_prd = record.document_type_id == PRD_TYPE
        elif named in added:
            prds[path] = named
            is_prd = document_types.get(named) == PRD_TYPE
        else:
            unknown.append(path)
            continue
        if not is_prd:
            wrong.append(path)
    refuse(PRD_NO_RECORD, unknown)
    refuse(PRD_WRONG_TYPE, wrong)
    return prds


def merge(repo: gitrepo.Repo, *, actor: str, document_types: dict[str, str],
          governing_prds: dict[str, str] | None = None, on_behalf_of: str | None = None,
          document_projects: dict[str, list[str]] | None = None,
          document_identifiers: dict[str, str] | None = None, target_versions: dict[str, str] | None = None) -> dict:
    """Squash-merge the working tree into ``main``. Returns the response
    body; raises ``MergeRefused`` when nothing was committed for a reason
    the caller answers. ``on_behalf_of``, given only for a chat session's
    merge, is the person both commits name in an ``On-behalf-of:`` trailer
    (Chat Panel REQ-05). ``document_identifiers`` and ``target_versions``
    are the call's ``documentIdentifiers`` and ``targetVersions``, judged
    again by ``validate_facts`` (Facts about a Document REQ-05)."""
    document_identifiers, target_versions = validate_facts(document_identifiers, target_versions)
    with gitrepo.git_lock():
        if not repo.exists() or not repo.has_work_tree():
            raise MergeRefused(404, {'error': f'no library repository {repo.name!r} with a working tree'})
        main_before = repo.rev(gitrepo.MAIN_BRANCH)
        work_before = repo.rev(gitrepo.WORK_BRANCH)
        repo.git('add', '--all', work_tree=True)
        try:
            tree = repo.out('write-tree', work_tree=True)
            if tree == repo.tree_of(work_before):
                snapshot = work_before
            else:
                snapshot = repo.out('commit-tree', tree, '-p', work_before, '-m',
                                    gitrepo.commit_message(SNAPSHOT_SUBJECT, actor, on_behalf_of=on_behalf_of))
            merged_tree, conflicts = _merge_tree(repo, main_before, snapshot)
            if conflicts:
                raise MergeRefused(409, {'error': 'the working tree conflicts with main', 'paths': conflicts})
            if merged_tree == repo.tree_of(main_before):
                nothing = True
            else:
                nothing = False
                added, changed, linked = _changes(repo, main_before, merged_tree)
                if linked:
                    raise MergeRefused(400, {'error': 'the merge would replace a file or directory on main with '
                                                      'a link or other non-file; restore it as a file',
                                             'paths': linked})
                strays = sorted(set(document_types) - set(added))
                if strays:
                    raise MergeRefused(400, {'error': 'documentTypes names files this merge does not add',
                                             'paths': strays})
                too_long = [p for p in added if len(repo.record_path(p)) > gitrepo.MAX_RECORD_PATH]
                if too_long:
                    raise MergeRefused(400, {
                        'error': f'a record path git/{repo.name}/<path> is at most {gitrepo.MAX_RECORD_PATH} '
                                 'characters; rename these files',
                        'paths': too_long})
                prds = _governing_prds(repo, added=added, document_types=document_types,
                                       governing_prds=governing_prds or {})
                _document_projects(repo, added=added, document_types=document_types, prds=prds,
                                   document_projects=document_projects or {})
                _facts(repo, added=added, document_identifiers=document_identifiers,
                       target_versions=target_versions)
        except BaseException:
            # The index goes back to work's commit; the files are untouched.
            with contextlib.suppress(gitrepo.WorkTreeRefused):
                repo.git('reset', '--quiet', work_tree=True, check=False)
            raise

        if nothing:
            _catch_up(repo, work_before=work_before, snapshot=snapshot, target=main_before)
            return {'result': 'nothing to merge'}

        commit = repo.out('commit-tree', merged_tree, '-p', main_before, '-m',
                          gitrepo.commit_message(MERGE_SUBJECT, actor, on_behalf_of=on_behalf_of))
        repo.git('merge', '--quiet', '--ff-only', commit)
        work_equals_main = _catch_up(repo, work_before=work_before, snapshot=snapshot, target=commit)
        body = {'result': 'merged', 'commit': commit, 'actor': actor, 'workEqualsMain': work_equals_main}
        body.update(_notify_core(repo, commit=commit, actor=actor, added=added, changed=changed,
                                 document_types=document_types, prds=prds, document_projects=document_projects,
                                 document_identifiers=document_identifiers, target_versions=target_versions))
        collaboration.after_merge(repo, commit=commit, added=added, changed=changed)
        return body

"""
The acceptance of a reshape draft (Reshape Features REQ-08 to REQ-10): the
checks that an ``accept`` of a feature review task makes, under the locks,
and the four writes that follow them.

- ``gate_refusal(project)`` makes the check of row 5, the write gate's.
  The acceptance and the read of a review task both call it, so that the
  rows 5 to 12 are the same checks in both (REQ-07).
- ``judge(drafting, request)`` makes the checks of rows 6 to 12 of REQ-08's
  table, in their order, and returns a ``Judgement``: the first refusal, or
  None, and ``reshape_draft.compare``'s result. It takes no lock and writes
  nothing, so the read of a review task can call it outside a transaction
  (REQ-07's ``mayAccept`` and ``problem``).
- ``accept(review_id, caller)`` makes the whole acceptance. It raises each
  refusal of rows 3 to 12 as ``prd_reviews.Refused``, so the transaction it
  is raised in rolls back, and it returns without a write for row 2.
  ``prd_reviews.py`` calls it for the action ``accept``. That module imports
  this one, so this one imports ``prd_reviews`` inside the functions that
  use it.

**The order of the locks.** First the library's lock
(``gitrepo.git_lock``), then one ``transaction.atomic`` inside it, and in
that transaction the row locks: the drafting task, the review task, the
stories that link an old specification in the order of their ids, and then,
with one call of ``lock_records``, the PRD, the old and the new documents.
The link between the review task and the drafting task, the assignee and
everything that rows 2 to 12 decide are read after these locks.

**The writes** (REQ-09), with the person as actor, after the last check and
in the same transaction:

1. ``_write``: the metadata of each new document,
2. the stories' links of REQ-11,
3. the review task to ``done``;
4. ``_commit``: one commit on ``main`` that changes only the cells
   "Detailed specification" of the request's capability rows
   (``capability_table.replace_files``), built from ``main``'s tree with a
   temporary index, so that no saved work of another person goes in. Then,
   in the same transaction, the PRD's change is announced
   (``announce.announce_change``), and ``work`` moves on to ``main`` when it
   has no commit that ``main`` lacks (``merge._catch_up``).

The rows of the request are looked up in the PRD's table before write 1
(``_prd_plan``): after it, a new document that has the path of a missing
file that a row named is a Feature Specification, and the reader no longer
returns that row. Write 4 comes after the database writes, so that a failure
of one of them leaves ``main`` unchanged. When no cell has to change, no
commit is made and nothing is announced.

**A repeated acceptance** (REQ-10). A failure after the commit rolls the
transaction back and leaves the commit on ``main``. The next ``accept`` runs
every check again, finds the cells already rewritten, so makes no second
commit, and makes writes 1 to 3. No record of the interruption is stored;
the reconcile pass announces a commit that the acceptance did not.

Every text that is compared is read from ``main`` with ``features.read_main``.
Core does not ask Memory here: the library is locked in that time.
"""

from __future__ import annotations

import os
import posixpath
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field

from django.db import transaction

from artifacts.models import (
    CALLER_PERSON, FEATURE_TYPE, Artifact, ArtifactSupersession, apply_metadata, lock_records,
)
from workitems import store, write_gate
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemSpecificationLink
from workitems.prd_review import STOPPED_BASELINES

from . import announce, capability_table, feature_requests, gitrepo, merge, reshape_draft
from .capability_table import _capability_table, _named_files
from .features import STATE_DELIVERED, STATE_IN_PROGRESS, STATE_PLANNED, _feature_name, read_main
from .prd_requests import project_repository

__all__ = ['Refusal', 'Judgement', 'gate_refusal', 'judge', 'accept']

ORIGIN = write_gate.Origins.ADMIN_UI
DONE = 'done'
MARKDOWN = '.md'
DRAFT = 'Draft'
STORY = 'story'
# REQ-11, word for word: the comment on a story of a split without one target.
SPLIT_COMMENT = "This story's feature was split. Choose its new feature."

# Row 8: its codes in the order of the row. When features fail with
# different codes, the one that stands first answers.
FEATURE_CODES = ('FEATURE_REPLACED', 'UNKNOWN_FEATURE', 'FEATURE_NOT_PLANNED', 'FEATURES_OF_TWO_PRDS')
_STATE_WORDS = {STATE_PLANNED: 'Planned', STATE_IN_PROGRESS: 'In Progress', STATE_DELIVERED: 'Delivered'}


@dataclass(frozen=True)
class Refusal:
    """One refusal of REQ-08's table: its status, its code and its
    sentence."""
    status: int
    code: str
    sentence: str

    def refused(self):
        from .prd_reviews import Refused  # that module will import this one
        return Refused(self.status, self.code, self.sentence)


@dataclass(frozen=True)
class Judgement:
    """What ``judge`` finds. ``refusal`` is the first refusal of rows 6 to
    12, or None. ``comparison`` is ``reshape_draft.compare``'s result, or
    None when a refusal came before row 11 or an old specification cannot
    be read from ``main`` (row 11's first part). ``documents`` are the step
    item's artifact records in the order of its links, and ``old`` the old
    specifications' records by their key, for the writes that follow."""
    refusal: Refusal | None
    comparison: reshape_draft.Comparison | None = None
    documents: list = field(default_factory=list)
    old: dict = field(default_factory=dict)


# -------------------------------------------------------------------- reads

def _uuid_or_none(value):
    try:
        return uuid.UUID(str(value))
    except (TypeError, ValueError):
        return None


def _step_documents(step_id) -> list:
    """The artifact records that the step item links, in the order of its
    links."""
    links = (WorkItemArtifactLink.objects.filter(work_item_id=step_id).select_related('artifact')
             .order_by('position', 'id'))
    return [link.artifact for link in links]


def _old_ids(request) -> list:
    """The ids of the old specifications: the keys of the request's
    features that have a document."""
    ids = [_uuid_or_none(feature.key) for feature in request.features if feature.path is not None]
    return [i for i in ids if i is not None]


def _relative(artifact, repo) -> str | None:
    """The document's path in the project's repository, without the
    repository's name; None for a document that is no file of it."""
    parts = gitrepo.split_record_path(artifact.path or '')
    if parts is None or repo is None or parts[0] != repo.name:
        return None
    return parts[1]


def _library_path(artifact) -> str:
    """The path the library shows: ``<repo>/<path>``."""
    return (artifact.path or '').removeprefix('git/')


def _prd_relative(request, repo) -> str | None:
    """The PRD's path in the repository, from the request's ``<repo>/<path>``."""
    if repo is None:
        return None
    prefix = f'{repo.name}/'
    return request.prd_path[len(prefix):] if request.prd_path.startswith(prefix) else None


# ------------------------------------------------------------------- row 7

def _incomplete(request, documents, repo, texts, prd_relative) -> Refusal | None:
    """Row 7: the count of the step item's documents, and each document on
    ``main``, without a type, in the request's folder, ending in ``.md``,
    with a file name that the reader of the capability table can read in a
    link (``capability_table.link_reads_back``). The last is checked only
    for a document that breaks no other rule of the row, because
    ``link_reads_back`` is False for those too, and only when the PRD's
    path in the repository is known: when it is not, row 9 answers. Every
    document that fails is named."""
    problems = []
    count = len(documents)
    if request.action == feature_requests.MERGE and count != 1:
        problems.append(f'A merge needs exactly one new document, and the step item links {count}.')
    if request.action == feature_requests.SPLIT and count < 2:
        problems.append(f'A split needs two or more new documents, and the step item links {count}.')
    for document in documents:
        shown = _library_path(document)
        relative = _relative(document, repo)
        found = []
        if relative is None or texts.get(relative) is None:
            found.append(f'{shown} is not on main.')
        if document.document_type_id is not None:
            found.append(f'{shown} has the type {document.document_type_id} already.')
        if posixpath.dirname(shown) != request.folder:
            found.append(f'{shown} is not in the folder {request.folder}.')
        if not shown.endswith(MARKDOWN):
            found.append(f'{shown} does not end in {MARKDOWN}.')
        if not found and prd_relative is not None and not capability_table.link_reads_back(prd_relative, relative):
            found.append(f"The file name of {shown} cannot stand in a link of the PRD's capability table. "
                         f'Use a file name without spaces, round brackets or other characters that a link '
                         f'cannot hold.')
        problems.extend(found)
    if not problems:
        return None
    return Refusal(409, 'DRAFT_INCOMPLETE', 'The draft is not complete. ' + ' '.join(problems))


# ------------------------------------------------------------------- row 8

def _named_by_one_row(prd_text, prd_relative, new_paths) -> bool:
    """True when one row of the PRD's capability table names every new
    document. An interrupted acceptance leaves the row of a feature without
    a document so (REQ-10), and its key, which ends with the row's old name,
    is then unknown."""
    if not new_paths or prd_text is None:
        return False
    table, reason = _capability_table(prd_text)
    if reason is not None:
        return False
    _header, rows = table
    folder = posixpath.dirname(prd_relative or '')
    for _number, row in rows:
        named = set()
        for cell in row:
            named.update(_named_files(cell, folder))
        if set(new_paths) <= named:
            return True
    return False


def _state_word(state) -> str:
    return _STATE_WORDS.get(state, state) if state else 'without a state'


def _features_refusal(request, listing, prd_text, prd_relative, prd_readable, new_paths) -> Refusal | None:
    """Row 8 on ``listing``, which was read once after the locks. Every
    feature that fails is named, with its state now."""
    project = request.step.project
    keys = [feature.key for feature in request.features]
    without_document = {feature.key for feature in request.features if feature.path is None}
    refusals = feature_requests.feature_refusals(project, keys, listing)
    refused_keys = {refusal.key for refusal in refusals}
    found = []
    for refusal in refusals:
        if refusal.code == 'UNKNOWN_FEATURE' and refusal.key in without_document:
            if not prd_readable:
                continue  # row 9 answers: the table that holds its row cannot be read
            if _named_by_one_row(prd_text, prd_relative, new_paths):
                continue  # not gone: an interrupted acceptance named the new documents in its row
        found.append((refusal.code, refusal.message))
    for key in keys:
        feature = listing.features.get(key)
        if feature is None or key in refused_keys or feature['prd'] == request.prd_id:
            continue
        prd = listing.prds.get(feature['prd']) if feature['prd'] else None
        label = prd['name'] if prd else (feature['prd'] or 'no PRD')
        found.append(('FEATURES_OF_TWO_PRDS',
                      f'The feature {feature["name"]} is {_state_word(feature["state"])} and belongs to '
                      f'{label} now, not to the PRD {request.prd_path} of the request.'))
    if not found:
        return None
    code = min((code for code, _ in found), key=FEATURE_CODES.index)
    return Refusal(409, code, ' '.join(message for _, message in found))


# ------------------------------------------------------------------ row 11

def _unreadable_old(request, old_records, repo, texts) -> Refusal | None:
    """Row 11's first part: each old specification, that is each feature of
    the request with a document, whose text cannot be read from ``main``.
    That is one whose record is gone, one whose record is no file of the
    project's repository, and one without a text in ``texts``, because it is
    missing on ``main`` or is not UTF-8 text. Each is named with the path
    that the library shows, the request's own path for a record that is
    gone. Without this check such a specification would count as one
    without numbered requirements, and a requirement could be lost without
    a word."""
    unreadable = []
    for feature in request.features:
        if feature.path is None:
            continue
        key = _uuid_or_none(feature.key)
        record = old_records.get(str(key)) if key is not None else None
        if record is None:
            unreadable.append(feature.path)
            continue
        relative = _relative(record, repo)
        if relative is None or texts.get(relative) is None:
            unreadable.append(_library_path(record))
    if not unreadable:
        return None
    unreadable = list(dict.fromkeys(unreadable))
    if len(unreadable) == 1:
        named = f'The old specification {unreadable[0]} cannot be read from main'
    else:
        named = f'The old specifications {", ".join(unreadable)} cannot be read from main'
    return Refusal(409, 'REQUIREMENTS_NOT_LISTED',
                   f'{named}, so Core cannot compare their requirements with the draft. '
                   f'Restore them on main, then accept.')


# ------------------------------------------------------------------ row 10

def _blob_ids(repo, asked) -> list:
    """The blob id of each ``(revision, path)``, or None for one that is
    absent or no file, with one run of ``git cat-file --batch-check``."""
    if not asked:
        return []
    request = ''.join(f'{revision}:{path}\n' for revision, path in asked).encode('utf-8')
    result = repo.git('cat-file', '--batch-check', stdin=request, check=False)
    lines = (result.stdout or b'').decode('utf-8', 'replace').split('\n')
    out = []
    for index in range(len(asked)):
        parts = lines[index].split(' ') if index < len(lines) else []
        out.append(parts[0] if len(parts) == 3 and parts[1] == 'blob' else None)
    return out


def _working_blob_id(repo, path) -> str | None:
    """The blob id of the file in the library's working copy, as ``git add``
    would store it, or None when the working copy has no such file."""
    result = repo.git('hash-object', '--', path, work_tree=True, check=False)
    if result.returncode != 0:
        return None
    return (result.stdout or b'').decode('utf-8').strip() or None


def _unmerged(repo, paths) -> list:
    """The paths whose file in the working copy differs from the file on
    ``main`` and also from the file in the newest commit that ``main`` and
    ``work`` have in common. An absent file is a version too. A working
    copy that is only behind ``main`` equals that commit's file, and a file
    equal to ``main``'s holds no edit even when ``work`` stayed behind."""
    if repo is None or not paths or not repo.has_work_tree():
        return []
    found = repo.git('merge-base', gitrepo.MAIN_BRANCH, gitrepo.WORK_BRANCH, check=False)
    base = (found.stdout or b'').decode('utf-8').strip() if found.returncode == 0 else ''
    on_main = _blob_ids(repo, [(gitrepo.MAIN_BRANCH, path) for path in paths])
    in_base = _blob_ids(repo, [(base, path) for path in paths]) if base else [None] * len(paths)
    edited = []
    for path, main_blob, base_blob in zip(paths, on_main, in_base):
        working = _working_blob_id(repo, path)
        if working != main_blob and working != base_blob:
            edited.append(path)
    return edited


# ------------------------------------------------------------------- row 5

def gate_refusal(project) -> Refusal | None:
    """Row 5: the write gate's refusal of an acceptance in ``project``, with
    its code and its sentence, or None when the gate records the write."""
    if write_gate.route(project, ORIGIN) == write_gate.RECORD:
        return None
    try:
        write_gate.refuse(ORIGIN, 'accepting a feature draft')
    except write_gate.WriteGateRejectedError as err:
        return Refusal(409, err.code, str(err))
    return None


# -------------------------------------------------------------------- judge

def judge(drafting: WorkItem, request) -> Judgement:
    """Rows 6 to 12 of REQ-08, in their order.

    It takes the drafting task ``drafting`` and its ``request``, the
    ``feature_requests.reshape_request`` of that task. From these it reads
    the drafting task's status, the step item's documents from the step
    item's artifact links, the features from one ``_listing`` of the
    project, the PRD's, the old and the new texts from ``main``, and the
    library's working copy. It takes no lock and writes nothing: inside
    ``accept`` the caller holds the locks, and the read of a review task
    calls it without them."""
    from .prd_reviews import _baseline  # that module will import this one

    documents = _step_documents(request.step.id)
    baseline = _baseline(drafting)
    if baseline != DONE:
        return Judgement(Refusal(409, 'DRAFT_NOT_DONE',
                                 f'The drafting task stopped as {baseline} without a finished draft, '
                                 f'so there is no draft to accept.'), documents=documents)

    repo = project_repository(drafting.project)
    old_ids = _old_ids(request)
    old_records = ({str(record.id): record for record in Artifact.objects.filter(id__in=old_ids)}
                   if old_ids else {})
    prd_relative = _prd_relative(request, repo)
    new_paths = [path for path in (_relative(document, repo) for document in documents) if path is not None]
    old_paths = [path for path in (_relative(record, repo) for record in old_records.values()) if path]
    wanted = [*new_paths, *old_paths, *([prd_relative] if prd_relative else [])]
    texts = read_main(repo, wanted) if repo is not None else {}

    refusal = _incomplete(request, documents, repo, texts, prd_relative)
    if refusal is not None:
        return Judgement(refusal, documents=documents, old=old_records)

    listing = feature_requests._listing(drafting.project)
    prd_text = texts.get(prd_relative) if prd_relative else None
    if prd_text is None:
        reason = 'it cannot be read from main'
    elif request.prd_id in listing.unreadable:
        reason = listing.unreadable[request.prd_id]
    else:
        reason = _capability_table(prd_text)[1]
    refusal = _features_refusal(request, listing, prd_text, prd_relative, reason is None, new_paths)
    if refusal is not None:
        return Judgement(refusal, documents=documents, old=old_records)
    if reason is not None:
        return Judgement(Refusal(409, 'PRD_NOT_READABLE',
                                 f'The capability table of the PRD {request.prd_path} cannot be read: {reason}.'),
                         documents=documents, old=old_records)

    edited = _unmerged(repo, [prd_relative, *new_paths])
    if edited:
        shown = ', '.join(f'{repo.name}/{path}' for path in edited)
        return Judgement(Refusal(409, 'UNMERGED_EDITS',
                                 f"The library's working copy holds edits that are not merged: {shown}. "
                                 f'Merge them or undo them first.'), documents=documents, old=old_records)

    refusal = _unreadable_old(request, old_records, repo, texts)
    if refusal is not None:
        return Judgement(refusal, documents=documents, old=old_records)

    old = {path: texts.get(path) for path in old_paths}
    new = {path: texts.get(path) for path in new_paths}
    # A request without any old document has nothing to compare.
    comparison = reshape_draft.compare(old, new) if old else reshape_draft.Comparison([], {}, [], [])
    if comparison.problems:
        return Judgement(Refusal(409, 'REQUIREMENTS_NOT_LISTED', ' '.join(comparison.problems)),
                         comparison, documents, old_records)
    problems = reshape_draft.prd_problems(prd_text, old, new, comparison.left_out)
    if problems:
        return Judgement(Refusal(409, 'PRD_REQUIREMENT_LEFT_OUT', ' '.join(problems)),
                         comparison, documents, old_records)
    return Judgement(None, comparison, documents, old_records)


# ------------------------------------------------------------------- accept

def _accepted(request, documents) -> bool:
    """Row 2: a closed review task counts as accepted when each old
    specification is replaced by a new document of the step item, or, when
    no feature has a document, when each new document has the type Feature
    Specification."""
    old_ids = _old_ids(request)
    if any(feature.path is not None for feature in request.features):
        new_ids = [document.id for document in documents]
        replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=old_ids, superseding_id__in=new_ids)
                       .values_list('superseded_id', flat=True))
        return bool(old_ids) and set(old_ids) <= replaced
    return bool(documents) and all(document.document_type_id == FEATURE_TYPE for document in documents)


@dataclass(frozen=True)
class Passed:
    """What ``_checks`` hands to the writes, read under its locks: the
    drafting task, the review task, the request, the locked stories that
    link an old specification (deleted ones and other types included), and
    the ``Judgement``."""
    drafting: WorkItem
    review: WorkItem
    request: object
    linked_items: list
    judgement: Judgement


def _checks(review_id, caller) -> Passed | None:
    """The row locks in the order of REQ-08, then rows 2 to 12. Returns
    None for row 2, else what a draft that passes gives the writes."""
    from . import prd_reviews  # that module will import this one

    if _uuid_or_none(review_id) is None:
        raise prd_reviews._not_a_review()
    # The drafting task, then the review task; the link is read again under
    # both locks.
    drafting, review = prd_reviews._lock(str(review_id))
    request = feature_requests.reshape_request(drafting)
    if request is None:
        raise prd_reviews._malformed('The action accept is only for the review of a feature draft.')
    old_ids = _old_ids(request)
    # The stories that link an old specification, in the order of their ids.
    linked_items = list(WorkItem.all_objects.select_for_update(of=('self',))
                        .filter(specification_link__artifact_id__in=old_ids).order_by('id')
                        .only('id', 'type', 'deleted_at'))
    linked = [document.id for document in _step_documents(request.step.id)]
    # The PRD, the old and the new documents, with one call.
    lock_records([_uuid_or_none(request.prd_id), *old_ids, *linked])

    if caller.username != prd_reviews._assignee(review):
        raise prd_reviews.Refused(403, 'NOT_THE_ASSIGNEE',
                                  'Only the person this review task is assigned to can accept its draft.')
    documents = _step_documents(request.step.id)
    if not prd_reviews._is_open(review):
        if _accepted(request, documents):
            return None
        raise prd_reviews.Refused(409, 'REVIEW_CLOSED',
                                  'This review is closed without an acceptance, so the draft can no longer be '
                                  'accepted.')
    if prd_reviews._baseline(drafting) not in STOPPED_BASELINES:
        raise prd_reviews.Refused(409, 'DRAFT_RUNNING',
                                  'The agent is still working on this draft, so it cannot be accepted yet.')
    refusal = gate_refusal(review.project)
    if refusal is not None:
        raise refusal.refused()
    if [document.id for document in documents] != linked:
        raise prd_reviews.Refused(409, 'DRAFT_INCOMPLETE',
                                  "The step item's documents changed while the acceptance waited for its "
                                  'locks. Try again.')
    judgement = judge(drafting, request)
    if judgement.refusal is not None:
        raise judgement.refusal.refused()
    return Passed(drafting, review, request, linked_items, judgement)


def _target(request, story_link, old_paths, new_ids, comparison):
    """REQ-11: the new document of one story, or None for a story of a
    split whose old requirement did not go to exactly one new document.
    ``old_paths`` gives each old specification's path by its id, and
    ``new_ids`` each new document's id by its path. A merge has one new
    document (row 7)."""
    if request.action == feature_requests.MERGE:
        [only] = new_ids.values()
        return only
    match = reshape_draft._REQ_ID.match((story_link.requirement_id or '').strip())
    old_path = old_paths.get(story_link.artifact_id)
    if match is None or old_path is None:
        return None
    paths = (comparison.targets if comparison is not None else {}).get((old_path, int(match.group(1))), [])
    return new_ids.get(paths[0]) if len(paths) == 1 else None


def _write(passed: Passed, caller) -> None:
    """Writes 1 to 3 of REQ-09, in the caller's transaction, with the
    person as actor. A ``MetadataRefused`` is not caught: the checks have
    excluded it, so it is a fault and rolls everything back."""
    request, judgement = passed.request, passed.judgement
    actor = caller.username
    repo = project_repository(passed.drafting.project)
    old_ids = _old_ids(request)

    # Write 1: the documents.
    for document in judgement.documents:
        apply_metadata(document.id, actor=actor, caller=CALLER_PERSON, document_type=FEATURE_TYPE, status=DRAFT,
                       governing_prd=request.prd_id, supersedes=old_ids)

    # Write 2: the stories. A deleted story and an item that is no story
    # keep their link; the old requirement is read before the change.
    stories = [item.id for item in passed.linked_items if item.deleted_at is None and item.type == STORY]
    links = {link.work_item_id: link for link in WorkItemSpecificationLink.objects.filter(work_item_id__in=stories)}
    old_paths = {record.id: _relative(record, repo) for record in judgement.old.values()}
    new_ids = {_relative(document, repo): document.id for document in judgement.documents}
    for story_id in stories:
        link = links.get(story_id)
        if link is None:
            continue
        target = _target(request, link, old_paths, new_ids, judgement.comparison)
        store.set_story_feature(story_id, target, actor=actor, origin=ORIGIN)
        if target is None:
            store.append_comment(story_id, actor, SPLIT_COMMENT, origin=ORIGIN)

    # Write 3: the review task. The step item closes by Core's parent rule.
    store.transition_status(passed.review.id, DONE, actor=actor, origin=ORIGIN)


@dataclass(frozen=True)
class PrdPlan:
    """What write 4 needs, read before write 1: the PRD's path in the
    repository, its text on ``main`` and its new text."""
    path: str
    text: str
    new_text: str


def _table_features(repo, prd_id) -> list:
    """The list of the project's Feature Specifications that
    ``features._features_of`` gives ``capability_table.read`` for this PRD:
    each one's path in the repository and whether this PRD governs it."""
    records = (Artifact.objects.filter(file__startswith=repo.record_path(''), document_type_id=FEATURE_TYPE)
               .order_by('file', 'id'))
    prd_uuid = _uuid_or_none(prd_id)
    found = []
    for record in records:
        relative = _relative(record, repo)
        if relative is not None:
            found.append({'path': relative, 'governed': record.governing_prd_id == prd_uuid})
    return found


def _rows(request, judgement, repo, prd_text, prd_relative) -> list:
    """The ``rows`` of ``capability_table.replace_files``: a feature with a
    document by its path, a feature without one by the paths its row names
    when it names files, else by its key name. A key name that the table no
    longer has is given as it is; ``replace_files`` then finds no row."""
    rows = []
    planned = None
    for feature in request.features:
        if feature.path is not None:
            record = judgement.old.get(str(_uuid_or_none(feature.key)))
            relative = _relative(record, repo) if record is not None else None
            if relative is not None:
                rows.append({'path': relative})
            continue
        key_name = feature.key.split(':', 1)[1] if ':' in feature.key else feature.key
        if planned is None:
            read = capability_table.read(prd_text, prd_relative, _table_features(repo, request.prd_id))
            planned = {entry['key_name']: entry for entry in read['planned']}
        entry = planned.get(key_name)
        if entry is not None and entry['paths']:
            rows.extend({'path': path} for path in entry['paths'])
        else:
            rows.append({'key_name': key_name})
    return rows


def _prd_plan(passed: Passed) -> PrdPlan | None:
    """The PRD's text on ``main`` and its new text, read before write 1;
    None when the PRD is no file of the project's repository."""
    request, judgement = passed.request, passed.judgement
    repo = project_repository(passed.drafting.project)
    prd_relative = _prd_relative(request, repo)
    if prd_relative is None:
        return None
    new_paths = [path for path in (_relative(document, repo) for document in judgement.documents) if path]
    texts = read_main(repo, [prd_relative, *new_paths])
    text = texts.get(prd_relative)
    if text is None:
        return None
    rows = _rows(request, judgement, repo, text, prd_relative)
    links = [{'title': _feature_name(texts.get(path), path), 'path': path} for path in new_paths]
    new_text = capability_table.replace_files(text, prd_relative, rows, links)
    return PrdPlan(prd_relative, text, new_text)


def _commit(passed: Passed, plan: PrdPlan | None, caller) -> str | None:
    """Write 4 of REQ-09: the commit on ``main``, then the announcement of
    the PRD's change, then ``work`` on to ``main`` when it is only behind.
    Returns the commit, or None when no cell changes. Nothing here is
    caught: a failure rolls the database writes back, and a commit that is
    on ``main`` already is found again by a repeated acceptance."""
    if plan is None or plan.new_text == plan.text:
        return None
    request = passed.request
    repo = project_repository(passed.drafting.project)
    main_before = repo.rev(gitrepo.MAIN_BRANCH)
    work_before = None
    if repo.has_work_tree():
        behind = repo.git('merge-base', '--is-ancestor', gitrepo.WORK_BRANCH, main_before, check=False)
        if behind.returncode == 0:
            work_before = repo.rev(gitrepo.WORK_BRANCH)

    blob = repo.git('hash-object', '-w', '--stdin', stdin=plan.new_text.encode('utf-8')).stdout
    blob = blob.decode('utf-8').strip()
    listed = repo.out('ls-tree', main_before, '--', plan.path)
    mode = listed.split()[0]
    folder = tempfile.mkdtemp(prefix='reshape-accept-')
    try:
        env = {'GIT_INDEX_FILE': os.path.join(folder, 'index')}
        repo.git('read-tree', main_before, env=env)
        repo.git('update-index', '--cacheinfo', f'{mode},{blob},{plan.path}', env=env)
        tree = repo.git('write-tree', env=env).stdout.decode('utf-8').strip()
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    commit = repo.out('commit-tree', tree, '-p', main_before, '-m',
                      gitrepo.commit_message('Accept ' + request.title, caller.username))
    repo.git('merge', '--quiet', '--ff-only', commit)

    # The PRD's record as it is after the locks.
    prd = Artifact.objects.get(id=_uuid_or_none(request.prd_id))
    announce.announce_change(prd, commit=commit)

    if work_before is not None:
        # False when the working copy could not move without touching an
        # edit: the next merge joins the two sides.
        merge._catch_up(repo, work_before=work_before, snapshot=work_before, target=commit)
    return commit


def accept(review_id, caller) -> None:
    """REQ-08 to REQ-10: the library's lock, one transaction inside it, the
    row locks, then rows 2 to 12, then writes 1 to 4 of REQ-09 in the same
    transaction. ``caller`` is the person, with a ``username``. A refusal is
    raised as ``prd_reviews.Refused`` and rolls the transaction back. Row 2
    returns without a write."""
    with gitrepo.git_lock():
        with transaction.atomic():
            passed = _checks(review_id, caller)
            if passed is None:
                return
            plan = _prd_plan(passed)
            _write(passed, caller)
            _commit(passed, plan, caller)

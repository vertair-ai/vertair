"""
Decision and Approval Types REQ-04, REQ-05 and REQ-08: the version of a
document, a session's request for an approval, and the assignee's answer.

  POST /api/approvals                    ask for an approval (REQ-05)
  POST /api/work-items/<id>/approval     approve it, or send it back (REQ-08)

Both are ``library_view``s, so an agent token gets 403. Every refusal is
``library.decisions.Refused``, whose body is ``{"error", "message"}``.

**Locks.** Each write takes ``gitrepo.git_lock()`` first and then opens one
transaction, never the other way round: a merge takes the same lock and then
waits for rows. What a check decides (the repeat, the version, the assignee
and the state) is read after both locks.

**The version** of a document is the pair of the last commit on ``main`` that
changed its file and the SHA-256 of its bytes. An approval never writes to its
document, its status or the library.

``library.work_items`` imports this module at its top, so this module imports
``library.work_items`` inside its functions, as ``prd_reviews.py`` does.
"""

from __future__ import annotations

import hashlib
import re

from django.db import transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.models import SOURCE_GIT, Artifact
from workitems import approvals as approval_writes
from workitems import project_config, status_vocabulary, store, write_gate
from workitems.models import WorkItem, WorkItemApproval, WorkItemHistory

# ``decisions`` imports ``work_items``, which imports this module: so the
# module is bound here and its names are read at the time of a call.
from . import decisions, documents, gitrepo
from .views import _is_storable, _json_object, library_view

# The permission that a put needs (``decisions.PUT_PERMISSION``).
ASK_PERMISSION = 'workitems.add_workitem'
REQUEST_KEYS = ('id', 'project', 'assignee', 'document', 'title', 'allows', 'doesNotAllow')
REQUEST_TEXTS = ('project', 'assignee', 'title', 'allows', 'doesNotAllow')
APPROVE = 'approve'
SEND_BACK = 'send-back'
ANSWER_KEYS = {APPROVE: {'action'}, SEND_BACK: {'action', 'text'}}
OUTCOME_OF_ACTION = {APPROVE: WorkItemApproval.APPROVED, SEND_BACK: WorkItemApproval.SENT_BACK}


# ------------------------------------------------------------ the version

def sha256_of(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def main_bytes(repo: gitrepo.Repo, relative: str) -> bytes | None:
    """The bytes of ``relative`` on ``main``, as git stores them: ``git
    cat-file blob`` applies no change of line ends or encoding. None when the
    path is no file on ``main``. The tree is asked first, because ``cat-file``
    ends with the same code for a missing path and for a damaged repository:
    a git that fails raises ``GitError``, which is a 500 and no answer about
    the document."""
    entry = repo.git('ls-tree', '-z', gitrepo.MAIN_BRANCH, '--', relative).stdout
    if entry.split(b'\t', 1)[0].split(b' ')[1:2] != [b'blob']:
        return None
    return repo.git('cat-file', 'blob', f'{gitrepo.MAIN_BRANCH}:{relative}').stdout


def _located(artifact: Artifact | None) -> tuple[documents.Document, gitrepo.Repo, str] | None:
    """The document of a git-portion record at its present path, its
    repository and its path inside it; or None when the record is not a file
    path in a library repository with a working tree."""
    if artifact is None or artifact.source != SOURCE_GIT:
        return None
    parts = gitrepo.split_record_path(artifact.path)
    if parts is None:
        return None
    try:
        repo = gitrepo.Repo(parts[0])
        relative = gitrepo.clean_relative_path(parts[1])
        document = documents.resolve(str(artifact.id))
    except (gitrepo.BadPath, documents.DocumentError):
        return None
    if not repo.exists():
        return None
    return document, repo, relative


def version(artifact: Artifact) -> tuple[str, str] | None:
    """REQ-04: the document's version, ``(commit, sha256)``, when the file
    that the library shows now is also on ``main`` with the same bytes; else
    None. The commit is the last commit on ``main`` that changed the file."""
    located = _located(artifact)
    if located is None:
        return None
    document, repo, relative = located
    shown = documents.read_bytes(document)
    merged = main_bytes(repo, relative)
    if shown is None or merged is None or sha256_of(shown) != sha256_of(merged):
        return None
    return repo.latest_commit(relative), sha256_of(merged)


def document_exists(approval: WorkItemApproval) -> bool:
    """Whether the approval's document still has a file at its present path."""
    located = _located(Artifact.objects.filter(pk=approval.artifact_id).first())
    return located is not None and documents.read_bytes(located[0]) is not None


def has_changed(approval: WorkItemApproval) -> bool:
    """REQ-04: the document has changed since the request when its file no
    longer exists, or when the bytes that the library shows now, or the bytes
    of the same path on ``main``, have another SHA-256. The path is the
    document's present path, so a move with the same content is no change."""
    located = _located(Artifact.objects.filter(pk=approval.artifact_id).first())
    if located is None:
        return True
    document, repo, relative = located
    shown = documents.read_bytes(document)
    merged = main_bytes(repo, relative)
    return (shown is None or merged is None
            or sha256_of(shown) != approval.sha256 or sha256_of(merged) != approval.sha256)


# ------------------------------------------------------------ the request

def _request_values(values) -> dict:
    """REQ-05's seven keys, each required, each text more than spaces."""
    if not isinstance(values, dict):
        raise decisions._malformed('The request must be a JSON object.')
    unknown = sorted(set(values) - set(REQUEST_KEYS))
    if unknown:
        raise decisions._malformed(f'The request has unknown keys: {unknown}.')
    missing = [key for key in REQUEST_KEYS if key not in values]
    if missing:
        raise decisions._malformed(f'The request is missing the keys: {missing}.')
    checked = {}
    for key in ('id', 'document'):
        value = values[key]
        if not isinstance(value, str) or not re.fullmatch(UUIDConverter.regex, value.lower()):
            raise decisions._malformed(f'The key {key} must be a UUID.')
        checked[key] = value.lower()
    for key in REQUEST_TEXTS:
        value = values[key]
        if not isinstance(value, str) or not value.strip() or not _is_storable(value):
            raise decisions._malformed(f'The key {key} must be text that is not blank.')
        checked[key] = value
    if '\n' in checked['title'] or '\r' in checked['title']:
        raise decisions._malformed('The key title must be one line.')
    return checked


def _first_assignee(item_id) -> str | None:
    return (WorkItemHistory.objects.filter(work_item_id=item_id, field='assignee_user')
            .order_by('occurred_at', 'id').values_list('new_value', flat=True).first())


def _repeat(values: dict, caller: str) -> WorkItem | None:
    """The item of a repeat: the same id, asked by the same caller with the
    same seven values. None when the id is free; ``APPROVAL_EXISTS`` when it
    is taken otherwise. Compared with the stored row, the item's project and
    name, and the first assignee in the history."""
    item = WorkItem.all_objects.filter(id=values['id']).first()
    if item is None:
        return None
    if item.deleted_at is not None:
        raise decisions.Refused(409, 'APPROVAL_EXISTS', 'This id belongs to a deleted work item. Use another id.')
    row = WorkItemApproval.objects.filter(work_item_id=item.id).first()
    same = row is not None and (
        (row.requested_by, item.project, _first_assignee(item.id), str(row.artifact_id), item.display_name,
         row.allows, row.does_not_allow)
        == (caller, values['project'], values['assignee'], values['document'], values['title'],
            values['allows'], values['doesNotAllow']))
    if not same:
        raise decisions.Refused(409, 'APPROVAL_EXISTS',
                                'This id already belongs to a different approval or work item.')
    return item


def _merged_version(values: dict) -> tuple[str, str, str]:
    """The checks of the document, in the order of REQ-05's table. Returns
    the document's path in the library, its commit and its SHA-256."""
    document_id = values['document']
    artifact = Artifact.objects.filter(pk=document_id).first()
    located = _located(artifact)
    if located is None:
        raise decisions.Refused(400, 'UNKNOWN_DOCUMENT', f'The document {document_id} is not in the library.')
    _document, repo, relative = located
    if repo.name != values['project']:
        raise decisions.Refused(
            400, 'DOCUMENT_IN_ANOTHER_PROJECT',
            f'The document {document_id} belongs to the project {repo.name}, not to {values["project"]}.')
    present = version(artifact)
    if present is None:
        raise decisions.Refused(409, 'DOCUMENT_NOT_MERGED', 'The document has changes that are not merged. '
                                                            'Merge them, then ask for the approval.')
    commit, sha256 = present
    return f'{repo.name}/{relative}', commit, sha256


def request_approval(values, *, caller, origin) -> tuple[WorkItem, bool]:
    """REQ-05 without its permission, which is the route's. ``caller`` is the
    asker's username, or the actor of an agent's command; a caller object
    with a ``username`` is read as that username. Returns ``(item, created)``;
    ``created`` is False for a repeat, which writes nothing. Raises
    ``decisions.Refused`` for every other row of REQ-05's table."""
    caller = getattr(caller, 'username', caller)
    values = _request_values(values)
    if values['assignee'] == caller:
        raise decisions.Refused(400, 'ASSIGNEE_IS_CALLER', 'You cannot ask yourself for an approval.')
    try:
        with gitrepo.git_lock(), transaction.atomic():
            repeated = _repeat(values, caller)
            if repeated is not None:
                return repeated, False
            path, commit, sha256 = _merged_version(values)
            item = approval_writes.create(
                item_id=values['id'], project=values['project'], assignee=values['assignee'],
                title=values['title'], artifact_id=values['document'], document_path=path, commit=commit,
                sha256=sha256, allows=values['allows'], does_not_allow=values['doesNotAllow'], actor=caller,
                origin=origin)
            return item, True
    except store.AssignmentRejectedError as err:
        raise decisions.Refused(400, err.result['code'], str(err)) from err
    except write_gate.WriteGateRejectedError as err:
        raise decisions.Refused(409, err.code, str(err)) from err


@library_view(['POST'])
def approvals(request, caller):
    """REQ-05: ``POST /api/approvals``. 201 with the item's single read, or
    200 with it for a repeat."""
    from .work_items import work_item_body  # that module imports this one

    try:
        if not request.user.has_perm(ASK_PERMISSION):
            raise decisions.Refused(403, 'MAY_NOT_ASK',
                                    f'Asking for an approval needs the permission {ASK_PERMISSION}.')
        try:
            values = _json_object(request)
        except ValueError as err:
            raise decisions._malformed(f'The request body could not be read: {err}.') from err
        item, created = request_approval(values, caller=caller.username, origin=write_gate.Origins.ADMIN_UI)
    except decisions.Refused as refusal:
        return refusal.response
    return JsonResponse(work_item_body(WorkItem.objects.get(id=item.id), caller), status=201 if created else 200)


# ------------------------------------------------------------- the answer

def _answer_values(request) -> tuple[str, str | None]:
    """The action and, for ``send-back``, its text as written. Read before
    any lock is taken."""
    try:
        body = _json_object(request)
    except ValueError as err:
        raise decisions._malformed(f'The request body could not be read: {err}.') from err
    action = body.get('action')
    if not isinstance(action, str) or action not in ANSWER_KEYS:
        raise decisions._malformed(f'The key action takes only these values: {list(ANSWER_KEYS)}.')
    unknown = sorted(set(body) - ANSWER_KEYS[action])
    if unknown:
        raise decisions._malformed(f'The request has unknown keys: {unknown}.')
    if action == APPROVE:
        return action, None
    text = body.get('text')
    if not isinstance(text, str) or not text.strip():
        raise decisions._malformed('Write what is wrong.')
    if not _is_storable(text):
        raise decisions._malformed('The key text holds a character that cannot be stored.')
    return action, text


def _not_an_approval() -> decisions.Refused:
    return decisions.Refused(404, 'NOT_AN_APPROVAL', 'There is no approval with this id.')


def _is_closed(item: WorkItem, approval: WorkItemApproval) -> bool:
    if approval.outcome is not None:
        return True
    baseline = status_vocabulary.baseline_of(item.status, project_config.get_custom_statuses(item.project))
    return baseline in status_vocabulary.TERMINAL_STATUSES


def _answer(work_item_id: str, username: str, action: str, text: str | None) -> None:
    """REQ-08's checks after the body's, in the order of its table, then the
    write. The caller holds the git lock and the transaction; the item's row
    is locked here before anything that a check decides is read."""
    if not re.fullmatch(UUIDConverter.regex, work_item_id.lower()):
        raise _not_an_approval()
    item = WorkItem.objects.select_for_update().filter(id=work_item_id.lower()).first()
    approval = item and WorkItemApproval.objects.select_for_update().filter(work_item_id=item.id).first()
    if approval is None:
        raise _not_an_approval()
    assignee = item.assignee_user.get_username() if item.assignee_user_id is not None else None
    if username != assignee:
        raise decisions.Refused(403, 'NOT_THE_ASSIGNEE',
                                'Only the person this approval is assigned to can answer it.')
    if _is_closed(item, approval):
        raise decisions.Refused(409, 'APPROVAL_CLOSED', 'This approval is closed. Nothing was changed.')
    if action == APPROVE and has_changed(approval):
        raise decisions.Refused(409, 'DOCUMENT_CHANGED', 'The document has changed since this approval was requested, '
                                                         'so it cannot be approved. Send it back, and ask for a new '
                                                         'approval.')
    origin = write_gate.Origins.ADMIN_UI
    if write_gate.route(item.project, origin) != write_gate.RECORD:
        write_gate.refuse(origin, 'answering an approval')
    approval_writes.answer(approval, OUTCOME_OF_ACTION[action], actor=username, origin=origin, sentence=text)


@library_view(['POST'])
def answer(request, caller, work_item_id):
    """REQ-08: ``POST /api/work-items/<id>/approval``. 200 with the item's
    single read. The route takes any id and this view refuses a malformed
    one, after the body. No permission replaces the assignment."""
    from .work_items import work_item_body  # that module imports this one

    try:
        action, text = _answer_values(request)
        with gitrepo.git_lock(), transaction.atomic():
            _answer(work_item_id, caller.username, action, text)
    except decisions.Refused as refusal:
        return refusal.response
    except (write_gate.WriteGateRejectedError, store.ValidationError, store.DependencyGateError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    return JsonResponse(work_item_body(WorkItem.objects.get(id=work_item_id.lower()), caller))

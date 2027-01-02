"""
A person's decision calls through the library API (Decision Card):

  GET  /api/decisions              the open decisions, or all of them (REQ-01)
  POST /api/decisions              put a decision (REQ-09), which may name
                                   the item it affects (Decision Affects
                                   REQ-01, REQ-02) and the documents it is
                                   about (Documents by Status REQ-09)
  GET  /api/decisions/<id>         one decision, open or closed (REQ-01)
  POST /api/decisions/<id>/answer  answer it, or relay the answer its User
                                   Assignee gave in chat (REQ-06, REQ-08,
                                   REQ-10)
  POST /api/decisions/<id>/done    close an answered decision, as its User
                                   Assignee (Decision Affects REQ-06)

Each is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the views name no agent
scope. The list and the single read name ``read_scope``: a chat's token may
``GET`` them as the chat's person (Chat on Every Page REQ-09), ``assignee``
filters by that person, and the reads are logged as ``caller.actor()``,
``library-chat:<chat id>``. A ``POST`` to the list, the put, takes the agent
path of ``library.auth`` and is refused 403 for the token.
Every refusal made here carries ``error``, a fixed code, and ``message``, a
sentence for the person: the UI replaces its whole page on a 403 without one.

A **decision** is what ``library.decision_state`` says it is. Who **put** it is
the actor of its first status history row. An agent's actor has the form
``<agentId>:<sessionId>``, so it never equals a username.

Every write uses the origin ``ADMIN_UI``, under which the write gate records
the write or refuses it, and never forwards it.
"""

from __future__ import annotations

import posixpath
import re
import uuid

from django.db import IntegrityError, connection, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.models import SCOPE_READ, SOURCE_GIT, Artifact
from workitems import readstore, status_vocabulary, store, write_gate
from workitems.models import (
    DecisionOption, DecisionWorkItem, ProjectStatusConfig, WorkItem, WorkItemArtifactLink, WorkItemComment,
    WorkItemHistory, WorkItemLink,
)
from workitems.serializers import serialize_comment

from . import decision_state, document_projects, documents, gitrepo
from .decision_state import OWN_ANSWER_START, RE_PRESENTS_LINE, re_presenters
from .views import _is_storable, _json_object, library_view
from .work_items import library_work_items

RECORDED = 'recorded'
RE_PRESENTED = 're-presented'
# decision-status.md REQ-07: the decision went back to the asker.
WITH_THE_ASKER = 'with-the-asker'
ANSWER_TAKEN = 'answer-taken'
OPEN = 'open'

LIST_PARAMETERS = ('project', 'assignee', 'state')
LIST_VALUES = {'assignee': ('me',), 'state': ('open', 'all')}
ANSWER_KEYS = {'option', 'own', 'reason', 'relay'}
PUT_TEXTS = ('project', 'assignee', 'question', 'block')
PUT_KEYS = {'id', 'rePresents', 'affects', 'documents', 'settlesNothing', *PUT_TEXTS}
# Documents by Status REQ-09: the most documents that the key names. Copied
# links are not counted.
DOCUMENTS_LIMIT = 20
PUT_PERMISSION = 'workitems.add_workitem'
RECORD_AGENT = 'pm-adjudicating-agent'
# Decision Affects REQ-01: the link types from a decision to the item it
# affects. The first is the default.
AFFECTS_LINKS = ('blocks', 'relates-to')
AFFECTS_KEYS = {'id', 'link'}


class Refused(Exception):
    """A refusal by a write's own checks. Raised, so that it also rolls back
    the transaction it is raised in."""

    def __init__(self, status: int, error: str, message: str):
        super().__init__(message)
        self.response = JsonResponse({'error': error, 'message': message}, status=status)


def _malformed(message: str) -> Refused:
    return Refused(400, 'INVALID_REQUEST', message)


def _not_a_decision() -> Refused:
    return Refused(404, 'NOT_A_DECISION', 'There is no decision with this id.')


def _body(request, keys: set[str]) -> dict:
    try:
        body = _json_object(request)
    except ValueError as err:
        raise _malformed(f'The request body could not be read: {err}.') from err
    unknown = sorted(set(body) - keys)
    if unknown:
        raise _malformed(f'The request has unknown keys: {unknown}.')
    return body


# ------------------------------------------------------ the checks of a document

def located_document(artifact: Artifact | None) -> tuple[documents.Document, gitrepo.Repo, str] | None:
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


def checked_document(document_id: str, project: str) -> tuple[Artifact, documents.Document, gitrepo.Repo, str]:
    """The two checks of a document that an approval (Decision and Approval
    Types REQ-05) and a decision (Documents by Status REQ-09) share, in this
    order: the document is in a library repository, and ``project`` is
    connected to that repository (Shared Library REQ-10). The document's own
    projects do not matter. Returns the record, its document, its repository
    and its path inside it."""
    artifact = Artifact.objects.filter(pk=document_id).first()
    located = located_document(artifact)
    if located is None:
        raise Refused(400, 'UNKNOWN_DOCUMENT', f'The document {document_id} is not in the library.')
    document, repo, relative = located
    if not document_projects.is_connected(project, repo.name):
        raise Refused(400, 'DOCUMENT_IN_ANOTHER_PROJECT',
                      f'The document {document_id} belongs to the project {repo.name}, not to {project}.')
    return artifact, document, repo, relative


# -------------------------------------------------------------------- reads

def _first_moves(history) -> dict:
    """Each task's first move from ``proposed`` to ``ready``. ``history`` is
    in order of time."""
    moves = {}
    for row in history:
        if (row.old_value, row.new_value) == ('proposed', 'ready'):
            moves.setdefault(row.work_item_id, row.occurred_at)
    return moves


def _records(ids) -> dict:
    """The first decision record that links each of ``ids``, in the order of
    the decision-record read, as REQ-01 returns it."""
    first = {}
    for link in (DecisionWorkItem.objects.filter(work_item_id__in=ids).select_related('record')
                 .order_by('record__decided_at', 'record__recorded_at', 'record_id')):
        first.setdefault(link.work_item_id, link.record)
    options = {(option.record_id, option.number): option.what_happens
               for option in DecisionOption.objects.filter(record__in=set(first.values()))}
    return {item_id: {'id': str(record.id), 'chosenOptionNumber': record.chosen_option_number,
                      'whatHappens': options.get((record.id, record.chosen_option_number)),
                      'reason': record.reason}
            for item_id, record in first.items()}


def _affects(ids) -> dict:
    """Decision Affects REQ-04: each decision's affected items that are not
    deleted, oldest link first, whoever wrote the link. One query."""
    affects = {}
    for link in (WorkItemLink.objects
                 .filter(from_work_item_id__in=ids, link_type__in=AFFECTS_LINKS,
                         to_work_item__deleted_at__isnull=True)
                 .select_related('to_work_item').order_by('created_at', 'id')):
        item = link.to_work_item
        affects.setdefault(link.from_work_item_id, []).append({
            'id': str(item.id), 'name': item.display_name, 'type': item.type, 'status': item.status,
            'link': link.link_type})
    return affects


def _document_name(artifact: Artifact) -> str:
    """The original filename, else the last part of the path."""
    return artifact.original_filename or posixpath.basename(artifact.path or '')


def _documents(ids) -> dict:
    """Documents by Status REQ-09: each decision's linked documents, in the
    order of the links. One query."""
    linked = {}
    for link in (WorkItemArtifactLink.objects.filter(work_item_id__in=ids).select_related('artifact')
                 .order_by('position', 'id')):
        linked.setdefault(link.work_item_id, []).append(
            {'id': str(link.artifact_id), 'name': _document_name(link.artifact)})
    return linked


def _decision_bodies(items: list[WorkItem]) -> list[dict]:
    """Each decision as REQ-01 returns it. The number of queries is the same
    for any number of decisions."""
    ids = [item.id for item in items]
    # Every record task of each decision, the first created first, then the
    # lower id. The first is the one the body reports; "went back" asks all.
    tasks_of = {}
    for link in (WorkItemLink.objects
                 .filter(to_work_item_id__in=ids, link_type=store.RECORDS_LINK_TYPE,
                         from_work_item__deleted_at__isnull=True)  # BF-042: no link from a deleted item
                 .select_related('from_work_item').order_by('from_work_item__created_at', 'from_work_item_id')):
        tasks_of.setdefault(link.to_work_item_id, []).append(link.from_work_item)
    task_of = {item_id: tasks[0] for item_id, tasks in tasks_of.items()}
    # The tasks are read before their history and the comments, so an answer
    # that commits in between is never reported as taken and missing.
    history = list(WorkItemHistory.objects.filter(
        work_item_id__in=[task.id for task in task_of.values()], field='status').order_by('occurred_at'))
    status_since = {row.work_item_id: row.occurred_at for row in history}
    answered_at = _first_moves(history)
    comments = {}
    for comment in WorkItemComment.objects.filter(work_item_id__in=ids).order_by('created_at', 'id'):
        comments.setdefault(comment.work_item_id, []).append(comment)
    re_presenter_of = re_presenters(ids)
    records = _records(ids)
    affects = _affects(ids)
    linked_documents = _documents(ids)
    # The projects of the tasks and of the decisions, in the one query.
    custom_statuses = {}
    projects = {task.project for task in task_of.values()} | {item.project for item in items}
    for row in ProjectStatusConfig.objects.filter(project__in=projects):
        custom_statuses.setdefault(row.project, []).append(row)

    bodies = []
    for item, shared in zip(items, library_work_items(items)):
        task = task_of.get(item.id)
        if task is None:
            continue  # BF-042: every record task of this decision is deleted, so it is no decision now.
        moved = answered_at.get(task.id)
        answers = [] if moved is None else [
            comment for comment in comments.get(item.id, [])
            if comment.author == item.assignee_user.get_username() and comment.created_at <= moved]
        record, re_presenter = records.get(item.id), re_presenter_of.get(item.id)
        if record is not None:
            outcome = RECORDED
        elif re_presenter is not None:
            outcome = RE_PRESENTED
        elif decision_state.went_back(item, tasks_of[item.id], custom_statuses.get(item.project, [])):
            outcome = WITH_THE_ASKER
        else:
            outcome = OPEN if task.status == 'proposed' else ANSWER_TAKEN
        since = status_since.get(task.id)
        bodies.append({
            **shared,
            'decisionNumber': item.decision_number,
            'settlesNothing': item.settles_nothing,
            'comments': [serialize_comment(comment) for comment in comments.get(item.id, [])],
            'outcome': outcome,
            'answer': None if not answers else {
                'body': answers[-1].body, 'author': answers[-1].author,
                'createdAt': answers[-1].created_at.isoformat(), 'relayedBy': answers[-1].relayed_by},
            'recordTask': {
                'id': str(task.id),
                'status': status_vocabulary.baseline_of(task.status, custom_statuses.get(task.project)),
                'statusSince': since and since.isoformat()},
            'record': record,
            'rePresentedBy': re_presenter and str(re_presenter),
            'affects': affects.get(item.id, []),
            'documents': linked_documents.get(item.id, []),
        })
    return bodies


def _decision_body(decision_id) -> dict | None:
    items = list(decision_state.decisions().select_related('assignee_user').filter(id=decision_id))
    bodies = _decision_bodies(items) if items else []
    return bodies[0] if bodies else None


def _selection(request) -> dict:
    """The list's parameters, or the refusal."""
    unknown = sorted(set(request.GET) - set(LIST_PARAMETERS))
    if unknown:
        raise _malformed(f'The list has no parameters named {unknown}.')
    selection = {}
    for name in request.GET:
        values = request.GET.getlist(name)
        if len(values) != 1 or values[0] == '' or not _is_storable(values[0]):
            raise _malformed(f'The parameter {name} takes one non-empty value.')
        if name in LIST_VALUES and values[0] not in LIST_VALUES[name]:
            raise _malformed(f'The parameter {name} takes only these values: {list(LIST_VALUES[name])}.')
        selection[name] = values[0]
    return selection


def _listed(request, caller) -> JsonResponse:
    try:
        selection = _selection(request)
    except Refused:
        # REQ-01: each call writes its row, and so does a refused one.
        readstore.log_access('listDecisions', actor=caller.actor())
        raise
    rows = decision_state.decisions() if selection.get('state') == 'all' else decision_state.open_decisions()
    if 'project' in selection:
        rows = rows.filter(project=selection['project'])
    if 'assignee' in selection:
        rows = rows.filter(assignee_user__username=caller.reader_name)
    items = list(rows.select_related('assignee_user').order_by('created_at', 'id'))
    readstore.log_access('listDecisions', project=selection.get('project'), actor=caller.actor())
    return JsonResponse(_decision_bodies(items), safe=False)


@library_view(['GET', 'POST'], read_scope=SCOPE_READ)
def decisions(request, caller):
    try:
        return _listed(request, caller) if request.method == 'GET' else _put(request, caller)
    except Refused as refusal:
        return refusal.response


@library_view(['GET'], read_scope=SCOPE_READ)
def decision(request, caller, decision_id):
    body = _decision_body(decision_id)
    readstore.log_access('getDecision', work_item_id=decision_id, project=body and body['project'],
                         actor=caller.actor())
    return _not_a_decision().response if body is None else JsonResponse(body)


# ------------------------------------------------------------------- answer

def _put_by(decision_id) -> str | None:
    return (WorkItemHistory.objects.filter(work_item_id=decision_id, field='status')
            .order_by('occurred_at').values_list('actor', flat=True).first())


def _own_answer(own) -> str:
    """REQ-14: the comment of an own answer."""
    if not isinstance(own, str) or not own.strip() or not _is_storable(own):
        raise _malformed('Your own answer must be text that is not blank.')
    if store._is_need_more_info(own):
        # Core refuses a record of this text, so the decision would be stuck.
        raise _malformed('To ask for more information, choose the Need more info option instead.')
    return OWN_ANSWER_START + own.strip()


def _answer_body(request) -> tuple[str, bool]:
    """The comment's text and whether the answer is relayed (REQ-06, REQ-14).
    The body holds exactly one of ``option`` and ``own``."""
    body = _body(request, ANSWER_KEYS)
    relay = body.get('relay', False)
    if ('option' in body) == ('own' in body):
        raise _malformed('The answer must hold exactly one of option and own.')
    if 'own' in body and 'reason' in body:
        raise _malformed('An own answer takes no reason. Put your words in own.')
    if not isinstance(relay, bool):
        raise _malformed('The key relay takes only true or false.')
    if 'own' in body:
        return _own_answer(body['own']), relay
    option, reason = body['option'], body.get('reason', '')
    if isinstance(option, bool) or not isinstance(option, int) or option < 1:
        raise _malformed('The option must be a whole number above zero.')
    if not isinstance(reason, str) or not _is_storable(reason):
        raise _malformed('The reason must be text.')
    reason = reason.strip()
    return f'{option}. {reason}' if reason else str(option), relay


@library_view(['POST'])
def answer(request, caller, decision_id):
    """REQ-06 and REQ-08: the checks that can change run under the locks of
    ``decision_state.lock_with_record_tasks``, and the comment and the record
    task's move to ``ready`` commit with them or not at all."""
    try:
        text, relay = _answer_body(request)
        with transaction.atomic():
            item, tasks = decision_state.lock_with_record_tasks(decision_id)
            state = item and decision_state.decision_state(item, tasks)
            if state is None:
                raise _not_a_decision()
            assignee = item.assignee_user.get_username()
            if relay:
                if caller.username == assignee or caller.username != _put_by(item.id):
                    raise Refused(403, 'MAY_NOT_RELAY', 'Only the person who put this decision to someone else '
                                                        'can relay an answer to it.')
            elif caller.username != assignee:
                raise Refused(403, 'NOT_THE_ASSIGNEE', f'Only {assignee} can answer this decision.')
            if any(task.status != 'proposed' for task in tasks):
                raise Refused(409, 'ALREADY_ANSWERED', 'An answer to this decision was already taken.')
            if state != decision_state.OPEN:
                raise Refused(404, 'DECISION_CLOSED', 'This decision is closed, so it takes no answer.')
            if write_gate.route(item.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
                write_gate.refuse(write_gate.Origins.ADMIN_UI, 'answering a decision')
            store.append_comment(item.id, assignee, text, origin=write_gate.Origins.ADMIN_UI,
                                 relayed_by=caller.username if relay else None)
            return JsonResponse(_decision_body(item.id))
    except Refused as refusal:
        return refusal.response
    except write_gate.WriteGateRejectedError as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)


# --------------------------------------------------------------------- done

def _empty_body(request) -> None:
    """Decision Affects REQ-06: the close's body is ``{}``. An empty body is
    not a JSON object, so it is refused too."""
    if not request.body:
        raise _malformed('The request body must be the JSON object {}.')
    _body(request, set())


@library_view(['POST'])
def done(request, caller, decision_id):
    """Decision Affects REQ-06: the User Assignee closes an answered decision.
    The checks after the body's run under the locks the answer takes
    (``decision_state.lock_with_record_tasks``), in the order of REQ-06's
    table, and the move to ``done`` commits with them. A second close, also
    one that waited for the first, finds the decision closed and writes
    nothing.

    The close never reads the menu or the answer's text: an answer, or a
    record, is enough (REQ-07 keeps the record task's own close, which then
    changes nothing)."""
    try:
        _empty_body(request)
        with transaction.atomic():
            item, tasks = decision_state.lock_with_record_tasks(decision_id)
            state = item and decision_state.decision_state(item, tasks)
            if state is None:
                raise _not_a_decision()
            assignee = item.assignee_user.get_username()
            if caller.username != assignee:
                raise Refused(403, 'NOT_THE_ASSIGNEE', f'Only {assignee} can mark this decision done.')
            body = _decision_body(item.id)
            if body is None:
                raise _not_a_decision()
            if state == decision_state.CLOSED:
                return JsonResponse(body)
            # decision-status.md REQ-05: a decision that went back is with
            # its asker, so nobody closes it.
            if decision_state.went_back(item, tasks):
                raise Refused(409, 'WITH_THE_ASKER', decision_state.WENT_BACK_TEXT)
            if body['answer'] is None and body['record'] is None:
                raise Refused(409, 'NOT_ANSWERED_YET', 'This decision has no answer yet, so it cannot be '
                                                       'marked done.')
            if write_gate.route(item.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
                write_gate.refuse(write_gate.Origins.ADMIN_UI, 'closing a decision')
            store.transition_status(item.id, 'done', actor=caller.username, origin=write_gate.Origins.ADMIN_UI)
            return JsonResponse(_decision_body(item.id))
    except Refused as refusal:
        return refusal.response
    except (write_gate.WriteGateRejectedError, store.ValidationError, store.DependencyGateError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)


# ---------------------------------------------------------------------- put

def _uuid(body: dict, key: str) -> str:
    value = body.get(key)
    if not isinstance(value, str) or not re.fullmatch(UUIDConverter.regex, value.lower()):
        raise _malformed(f'The key {key} must be a UUID.')
    return value.lower()


def _affects_body(affects) -> dict:
    """Decision Affects REQ-01: the item the put names, and the link's type."""
    if not isinstance(affects, dict):
        raise _malformed('The key affects must be an object with the keys id and, optionally, link.')
    unknown = sorted(set(affects) - AFFECTS_KEYS)
    if unknown:
        raise _malformed(f'The key affects has unknown keys: {unknown}.')
    item_id = affects.get('id')
    if not isinstance(item_id, str) or not re.fullmatch(UUIDConverter.regex, item_id.lower()):
        raise _malformed('The key id of affects must be a UUID.')
    link = affects.get('link', AFFECTS_LINKS[0])
    if link not in AFFECTS_LINKS:
        raise _malformed(f'The key link of affects takes only these values: {list(AFFECTS_LINKS)}.')
    return {'id': item_id.lower(), 'link': link}


def _documents_body(value) -> list[str]:
    """Documents by Status REQ-09: 1 to 20 document ids, each named once, in
    the order given."""
    if not isinstance(value, list) or not 1 <= len(value) <= DOCUMENTS_LIMIT:
        raise _malformed(f'The key documents must be a list of 1 to {DOCUMENTS_LIMIT} document ids.')
    ids = []
    for entry in value:
        if not isinstance(entry, str) or not re.fullmatch(UUIDConverter.regex, entry.lower()):
            raise _malformed('Each entry of the key documents must be a UUID.')
        ids.append(entry.lower())
    if len(set(ids)) != len(ids):
        raise _malformed('The key documents names a document twice.')
    return ids


def _settles_nothing_body(value) -> list[int]:
    """decision-status.md REQ-01: the options that settle nothing, by the
    store's one rule."""
    try:
        return store.check_settles_nothing(value)
    except store.ValidationError as err:
        raise _malformed(f'The key settlesNothing is refused: {err}.') from err


def _put_body(request, caller) -> dict:
    body = _body(request, PUT_KEYS)
    put = {'id': _uuid(body, 'id'), 'rePresents': _uuid(body, 'rePresents') if 'rePresents' in body else None,
           'affects': _affects_body(body['affects']) if 'affects' in body else None,
           'documents': _documents_body(body['documents']) if 'documents' in body else None,
           'settlesNothing': _settles_nothing_body(body['settlesNothing']) if 'settlesNothing' in body else None}
    for key in PUT_TEXTS:
        value = body.get(key)
        if not isinstance(value, str) or not value.strip() or not _is_storable(value):
            raise _malformed(f'The key {key} must be text that is not blank.')
        put[key] = value
    if put['rePresents'] is None and re.match(RE_PRESENTS_LINE, put['block'], re.IGNORECASE):
        # The block follows the marker lines, so this line would be read as
        # one, past the checks that ``rePresents`` gets.
        raise _malformed('The block must not start with a Re-presents line. Use the key rePresents.')
    if put['assignee'] == caller.username:
        raise Refused(400, 'ASSIGNEE_IS_CALLER', 'You cannot put a decision to yourself.')
    return put


def _description(put: dict) -> str:
    lines = [f'Question key: {put["id"]}']
    if put['rePresents'] is not None:
        lines.append(f'Re-presents: {put["rePresents"]}')
    return '\n'.join([*lines, put['block']])


def _repeated(put: dict, caller) -> JsonResponse | None:
    """The answer to a put whose id is already a work item's: 200 when the
    same caller put the same content, else 409. None when the id is free. The
    assignee compared is the one the decision was put to, so a reassignment
    since then does not turn a repeat into a conflict."""
    item = WorkItem.all_objects.filter(id=put['id']).first()
    if item is None:
        return None
    if item.deleted_at is not None:
        # BF-042: a deleted item keeps its row, so its id stays taken.
        raise Refused(409, 'DECISION_EXISTS', 'This id belongs to a deleted work item. '
                                              'Restore it in the admin, or use another id.')
    first_assignee = (WorkItemHistory.objects.filter(work_item_id=item.id, field='assignee_user')
                      .order_by('occurred_at').values_list('new_value', flat=True).first())
    same = ((_put_by(item.id), item.project, first_assignee, item.display_name, item.description)
            == (caller.username, put['project'], put['assignee'], put['question'], _description(put))
            and _same_affects(put, item.id) and _same_documents(put, item.id) and _same_marks(put, item))
    body = _decision_body(item.id) if same else None
    if body is None:
        raise Refused(409, 'DECISION_EXISTS', 'This id already belongs to a different decision or work item.')
    return JsonResponse(body)


def _same_affects(put: dict, decision_id) -> bool:
    """Decision Affects REQ-01: whether the stored links agree with a
    repeated put. The stored links count whether or not their item is
    deleted since, so a repeat stays a repeat."""
    if put['affects'] is not None:
        return WorkItemLink.objects.filter(
            from_work_item_id=decision_id, to_work_item_id=put['affects']['id'],
            link_type=put['affects']['link']).exists()
    if put['rePresents'] is not None:
        return True  # REQ-02 chose the links.
    return not WorkItemLink.objects.filter(from_work_item_id=decision_id, link_type__in=AFFECTS_LINKS).exists()


def _same_documents(put: dict, decision_id) -> bool:
    """Documents by Status REQ-09: whether the stored documents agree with a
    repeated put. ``documents`` is compared as a set."""
    stored = WorkItemArtifactLink.objects.filter(work_item_id=decision_id)
    if put['documents'] is not None:
        return {str(one) for one in stored.values_list('artifact_id', flat=True)} == set(put['documents'])
    if put['rePresents'] is not None:
        return True  # The earlier decision chose the documents.
    return not stored.exists()


def _same_marks(put: dict, item: WorkItem) -> bool:
    """decision-status.md REQ-01: whether the stored marks agree with a
    repeated put, compared as sets. A put without the key agrees only with
    an empty column."""
    if put['settlesNothing'] is None:
        return item.settles_nothing is None
    return item.settles_nothing is not None and set(item.settles_nothing) == set(put['settlesNothing'])


def _documents_to_link(put: dict) -> list[str]:
    """Documents by Status REQ-09: the documents that the put names, else,
    for a put with ``rePresents``, the earlier decision's, in the order of
    its links. Each passes the two checks of a document."""
    if put['documents'] is not None:
        ids = put['documents']
    elif put['rePresents'] is not None:
        ids = [str(one) for one in WorkItemArtifactLink.objects.filter(work_item_id=put['rePresents'])
               .order_by('position', 'id').values_list('artifact_id', flat=True)]
    else:
        ids = []
    for document_id in ids:
        checked_document(document_id, put['project'])
    return ids


def _check_affects(put: dict) -> None:
    """Decision Affects REQ-01: the refusals that need the affected item."""
    item = WorkItem.objects.filter(id=put['affects']['id']).first()
    if item is None:
        raise Refused(400, 'UNKNOWN_AFFECTED_ITEM', 'The item that affects names does not exist or is deleted.')
    if item.project != put['project']:
        raise Refused(400, 'AFFECTED_ITEM_IN_ANOTHER_PROJECT',
                      f'The item that affects names belongs to the project {item.project}, '
                      f'not to {put["project"]}.')
    if (decision_state.decisions().filter(id=item.id).exists()
            or WorkItemLink.objects.filter(from_work_item_id=item.id, link_type=store.RECORDS_LINK_TYPE).exists()):
        raise Refused(400, 'AFFECTED_ITEM_IS_A_DECISION',
                      'The item that affects names is a decision or a record task, which a decision cannot affect.')


def _links_to_copy(put: dict) -> list[tuple[str, str]]:
    """Decision Affects REQ-02: the affected items of the earlier decision
    that are not deleted, oldest link first, for a put with ``rePresents``
    and no ``affects``. They are read before the create: decision-status.md
    REQ-06 then moves the ``blocks`` links, so their copy finds the moved
    link and adds nothing. ``_check_re_presents`` has refused an earlier
    decision of another project."""
    if put['affects'] is not None or put['rePresents'] is None:
        return []
    return [(str(to_id), link_type) for to_id, link_type in WorkItemLink.objects.filter(
        from_work_item_id=put['rePresents'], link_type__in=AFFECTS_LINKS, to_work_item__deleted_at__isnull=True,
    ).order_by('created_at', 'id').values_list('to_work_item_id', 'link_type')]


def _link_affected(decision_id: str, item_id: str, link_type: str, write: dict) -> None:
    """A link from the decision to an item it affects. The item can be
    deleted after the checks, and the store then refuses the link."""
    try:
        store.create_link(decision_id, item_id, link_type, **write)
    except store.ValidationError as err:
        raise Refused(400, 'UNKNOWN_AFFECTED_ITEM',
                      f'The affected item could not be linked, because it no longer exists or is deleted: {err}.'
                      ) from err


ANSWER_SETTLED_TEXT = 'This answer settled the decision. Put a new decision without rePresents.'


def _check_re_presents(put: dict, caller) -> None:
    """The refusals of a put with ``rePresents``, in the order of
    decision-status.md REQ-06. The earlier decision and its record tasks are
    locked first (``decision_state.lock_with_record_tasks``); the caller
    holds ``store.DECISION_NUMBER_LOCK_KEY`` already, so every fact is read
    under the locks."""
    earlier_id = put['rePresents']
    item, tasks = decision_state.lock_with_record_tasks(earlier_id)
    earlier = None if item is None else _decision_body(earlier_id)
    if earlier is None or _put_by(earlier_id) != caller.username:
        raise Refused(403, 'NOT_YOUR_DECISION', 'You can re-present only a decision that you put.')
    if item.project != put['project']:
        # REQ-06: the earlier decision would never be cancelled, and nobody
        # could close it.
        raise Refused(400, 'AFFECTED_ITEMS_IN_ANOTHER_PROJECT',
                      f'The decision to re-present belongs to the project {item.project}, not to '
                      f'{put["project"]}, so it cannot be put again here.')
    if earlier['answer'] is None:
        raise Refused(409, 'NOT_ANSWERED_YET', 'The decision to re-present has had no answer yet.')
    if decision_state.decision_state(item, tasks) == decision_state.OPEN and not decision_state.went_back(item, tasks):
        text = earlier['answer']['body']
        own = text.startswith(OWN_ANSWER_START)
        option = decision_state.named_option(text)
        unmarked = item.settles_nothing is not None and option is not None and option not in item.settles_nothing
        if own or unmarked:
            raise Refused(409, 'ANSWER_SETTLED', ANSWER_SETTLED_TEXT)


def _create(put: dict, caller, links: list[tuple[str, str]], document_ids: list[str]) -> None:
    """What the gateway creates when an agent puts a decision, with the
    documents it is about as its artifact links, then the links to the items
    it affects."""
    write = {'actor': caller.username, 'origin': write_gate.Origins.ADMIN_UI}
    decision = {
        'id': put['id'], 'project': put['project'], 'type': 'task', 'status': 'ready',
        'displayName': put['question'], 'assigneeUser': put['assignee'], 'description': _description(put),
    }
    if document_ids:
        decision['artifactLinks'] = document_ids
    if put['settlesNothing'] is not None:
        # The marks are the decision's own, never the record task's, and a
        # put again does not copy them.
        decision['settlesNothing'] = put['settlesNothing']
    try:
        store.create_work_item(decision, **write)
    except store.UnresolvedArtifactError as err:
        # A document removed after its checks.
        raise Refused(400, 'UNKNOWN_DOCUMENT', f'A document could not be linked, because it no longer exists: '
                                               f'{err}.') from err
    task_id = str(uuid.uuid4())
    store.create_work_item({
        'id': task_id, 'project': put['project'], 'type': 'task', 'status': 'proposed',
        'displayName': f'Record the answer: {put["question"]}', 'assigneeAgentId': RECORD_AGENT,
        'description': f'Question key: {put["id"]}\nPut by outside session: {caller.username}',
    }, **write)
    store.create_link(task_id, put['id'], store.RECORDS_LINK_TYPE, **write)
    for item_id, link_type in links:
        _link_affected(put['id'], item_id, link_type, write)


def _put(request, caller) -> JsonResponse:
    if not request.user.has_perm(PUT_PERMISSION):
        raise Refused(403, 'MAY_NOT_PUT', f'Putting a decision needs the permission {PUT_PERMISSION}.')
    put = _put_body(request, caller)
    repeated = _repeated(put, caller)
    if repeated is not None:
        return repeated
    try:
        with transaction.atomic():
            # decision-status.md REQ-06: the lock of the decision numbers
            # comes first, as the ``records`` link takes it, then the earlier
            # decision's row. A put that committed meanwhile is read again.
            with connection.cursor() as cursor:
                cursor.execute('SELECT pg_advisory_xact_lock(%s)', [store.DECISION_NUMBER_LOCK_KEY])
            repeated = _repeated(put, caller)
            if repeated is not None:
                return repeated
            if put['rePresents'] is not None:
                _check_re_presents(put, caller)
            if put['affects'] is not None:
                _check_affects(put)
                links = [(put['affects']['id'], put['affects']['link'])]
            else:
                links = _links_to_copy(put)
            document_ids = _documents_to_link(put)
            _create(put, caller, links, document_ids)
            return JsonResponse(_decision_body(put['id']), status=201)
    except store.AssignmentRejectedError as err:
        raise Refused(400, err.result['code'], str(err)) from err
    except write_gate.WriteGateRejectedError as err:
        raise Refused(409, err.code, str(err)) from err
    except IntegrityError:
        # Another put with this id committed first.
        repeated = _repeated(put, caller)
        if repeated is None:
            raise
        return repeated

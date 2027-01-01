"""
A person's work-item calls through the library API:

  GET  /api/work-items                the list (UI Core Views REQ-04)
  GET  /api/work-items/<id>           one item, with its comments (Work Item
                                      Modal REQ-03)
  POST /api/work-items/<id>/comments  a comment by the session's person (Work
                                      Item Modal REQ-05)
  POST /api/work-items/<id>/resume    a parked item, resumed by the session's
                                      person (Verdict Check and Rework REQ-10)
  POST /api/work-items/<id>/review    a PRD review task, finished or its draft
                                      sent back (New PRD REQ-06,
                                      ``library.prd_reviews``)

The single read also gives the item's ``storyDetail``, ``links``, ``history``
and ``choices`` (Act on a Work Item REQ-01, REQ-02), ``tokens`` (Build Cost
Telemetry REQ-03, ``workitems.token_totals``) and ``approval`` (Decision and
Approval Types REQ-11); the list does not, and it opens no document.

Each is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the views name no agent
scope; any other method answers 405.

The list's answer is the array ``GET /work-items`` returns for the same selection,
without the record tasks (``decision_state.all_record_tasks``, BF-126), so a
person sees one item for each decision; the single read still opens a record
task by its id, as the decision's card does. Each entry has
the same fields in the same order, then ``feature`` and ``prd`` (Work Item
Modal REQ-06) and ``parked`` (Verdict Check and Rework REQ-09): the read
store's ``list_work_items`` and the serializer are the same two functions ``workitems.views`` calls. Each read
is logged as every work-item read is, with ``caller.actor()`` as actor: the
person's username, or ``library-chat:<chat id>`` for a chat.

**A chat's read** (Chat on Every Page REQ-09). The list and the single read
name ``read_scope``, so a chat's token may ``GET`` them as the chat's person
(``library.auth``). Whatever depends on the reader, ``assignee=me``,
``mayApprove``, ``maySendBack`` and ``prdReview``, takes ``caller.reader_name``,
which for a person is the session's username. No other route here names the
scope.
"""

from __future__ import annotations

import re

from django.db import transaction
from django.db.models import Q
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SCOPE_READ, SOURCE_GIT, Artifact
from artifacts.storage import GIT_DIR
from workitems import parking, readstore, store, token_totals
from workitems.models import (
    WorkItem, WorkItemApproval, WorkItemComment, WorkItemHistory, WorkItemLink, WorkItemSpecificationLink,
    WorkItemStoryDetail,
)
from workitems.serializers import serialize_comment, serialize_history, serialize_story_detail, serialize_work_item
from workitems.write_gate import Origins, WriteGateRejectedError

from . import decision_state, prd_reviews
from .views import _is_storable, _json_object, library_view
from .work_item_choices import work_item_choices

# Query parameter -> the read store's keyword. ``assignee`` is handled apart.
FILTERS = {'project': 'project', 'type': 'type', 'status': 'status'}
ASSIGNEE_ME = 'me'
COMMENT_KEYS = {'body'}
# The states of an approval's card (Decision and Approval Types REQ-11); the
# other two are ``WorkItemApproval``'s outcomes.
APPROVAL_OPEN = 'open'
APPROVAL_CHANGED = 'changed'
APPROVAL_CLOSED = 'closed'


def _document(artifact: Artifact) -> dict:
    """A document as the UI lists it (``ui/src/views/ontology/sources.tsx``):
    its id, and for a name the recorded path of a library file without its
    leading ``git/``, else the original filename, else the id."""
    if artifact.source == SOURCE_GIT:
        name = artifact.path.removeprefix(f'{GIT_DIR}/')
    else:
        name = artifact.original_filename or str(artifact.id)
    return {'id': str(artifact.id), 'name': name}


def _governing_documents(items) -> dict:
    """Each item's ``feature`` and ``prd`` (Work Item Modal REQ-06), read for
    all the items together: one read for the parents that are not among the
    items, one for every specification link, one for the linked documents
    with their governing PRDs. The count does not depend on the number of
    items. An item's governing link is its own specification link, else its
    parent's when the parent is a story, and no further up."""
    types = {item.id: item.type for item in items}
    missing = {item.parent_id for item in items if item.parent_id and item.parent_id not in types}
    if missing:
        types.update(WorkItem.objects.filter(id__in=missing).values_list('id', 'type'))
    wanted = set(types) | missing
    links = dict(WorkItemSpecificationLink.objects.filter(work_item_id__in=wanted)
                 .values_list('work_item_id', 'artifact_id'))
    documents = Artifact.objects.filter(id__in=set(links.values())).select_related('governing_prd')
    documents = {document.id: document for document in documents}
    out = {}
    for item in items:
        linked = links.get(item.id)
        if linked is None and types.get(item.parent_id) == 'story':
            linked = links.get(item.parent_id)
        document = documents.get(linked)
        feature = prd = None
        if document is not None and document.document_type_id == FEATURE_TYPE:
            feature = _document(document)
            prd = _document(document.governing_prd) if document.governing_prd_id else None
        elif document is not None and document.document_type_id == PRD_TYPE:
            prd = _document(document)
        out[item.id] = {'feature': feature, 'prd': prd}
    return out


def _parked(marker) -> dict | None:
    if marker is None:
        return None
    verification = marker.verification
    return {
        'cause': marker.cause,
        'reason': marker.reason,
        'parkedAt': marker.parked_at.isoformat(),
        'verification': verification and {'id': str(verification.id), 'name': verification.display_name},
        'pullRequest': marker.pull_request,
    }


def library_work_items(items) -> list[dict]:
    """The one form every library API answer gives a work item. It takes the
    answer's items together, so that a field read from other rows costs the
    same queries for any number of items."""
    items = list(items)
    governing = _governing_documents(items) if items else {}
    markers = parking.open_markers(items) if items else {}
    return [{**serialize_work_item(item), **governing[item.id], 'parked': _parked(markers.get(item.id))}
            for item in items]


@library_view(['GET'], read_scope=SCOPE_READ)
def list_work_items(request, caller):
    unknown = sorted(set(request.GET) - set(FILTERS) - {'assignee'})
    if unknown:
        return JsonResponse({'error': f'unknown parameters: {unknown}'}, status=400)
    selection = {}
    for name in request.GET:
        values = request.GET.getlist(name)
        if len(values) != 1 or values[0] == '':
            return JsonResponse({'error': f'{name} takes one non-empty value'}, status=400)
        if not _is_storable(values[0]):
            return JsonResponse({'error': f'{name} holds a character that cannot be stored'}, status=400)
        selection[name] = values[0]
    if selection.get('assignee', ASSIGNEE_ME) != ASSIGNEE_ME:
        return JsonResponse({'error': f'assignee takes only the value {ASSIGNEE_ME!r}'}, status=400)
    keywords = {FILTERS[name]: value for name, value in selection.items() if name in FILTERS}
    if 'assignee' in selection:
        keywords['assignee_user'] = caller.reader_name
    rows = readstore.list_work_items(**keywords, actor=caller.actor())
    # One query for any number of rows, and none for an empty list.
    hidden = set(decision_state.all_record_tasks().filter(id__in=[row.id for row in rows])
                 .values_list('id', flat=True)) if rows else set()
    return JsonResponse(library_work_items([row for row in rows if row.id not in hidden]), safe=False)


def _not_found() -> JsonResponse:
    return JsonResponse({'error': 'no such work item'}, status=404)


@library_view(['GET'], read_scope=SCOPE_READ)
def work_item(request, caller, work_item_id):
    item = readstore.get_work_item(work_item_id, actor=caller.actor())
    if item is None:
        return _not_found()
    return JsonResponse(work_item_body(item, caller))


def _links(item) -> list[dict]:
    """Act on a Work Item REQ-01: each link in both directions, with the
    other item's id, name and status. A link whose other end is deleted is
    left out, as ``readstore.get_work_item_full`` leaves it out (BF-042)."""
    links = (WorkItemLink.objects.filter(Q(from_work_item_id=item.id) | Q(to_work_item_id=item.id))
             .filter(from_work_item__deleted_at__isnull=True, to_work_item__deleted_at__isnull=True)
             .select_related('from_work_item', 'to_work_item').order_by('created_at', 'id'))
    out = []
    for link in links:
        outgoing = link.from_work_item_id == item.id
        other = link.to_work_item if outgoing else link.from_work_item
        out.append({
            'id': str(link.id),
            'linkType': link.link_type,
            'direction': 'from' if outgoing else 'to',
            'item': {'id': str(other.id), 'display_name': other.display_name, 'status': other.status},
        })
    return out


def approval_body(item, caller) -> dict | None:
    """Decision and Approval Types REQ-11: the key ``approval`` of the single
    read, null for an item that is not an approval. Only an unanswered open
    approval computes whether its document has changed, so a later edit
    alters no answered card. Read without a lock: the answer decides again
    under its locks (REQ-08). The list read never calls this.

    ``library.approvals`` imports ``library.decisions``, which imports this
    module at its top, so it is imported here, at the time of a call."""
    if item.type != store.APPROVAL_TYPE:
        return None
    from . import approvals  # it reaches this module through ``decisions``

    record = WorkItemApproval.objects.filter(work_item_id=item.id).first()
    if record is None:
        return None
    if record.outcome is not None:
        state = record.outcome
    elif approvals._is_closed(item, record):
        state = APPROVAL_CLOSED
    else:
        state = APPROVAL_CHANGED if approvals.has_changed(record) else APPROVAL_OPEN
    assignee = item.assignee_user.get_username() if item.assignee_user_id is not None else None
    is_assignee = assignee is not None and caller.reader_name == assignee
    return {
        'document': {'id': str(record.artifact_id), 'path': record.document_path},
        'documentExists': approvals.document_exists(record),
        'version': {'commit': record.commit, 'sha256': record.sha256},
        'allows': record.allows,
        'doesNotAllow': record.does_not_allow,
        'requestedBy': record.requested_by,
        'requestedAt': record.requested_at.isoformat(),
        'state': state,
        'mayApprove': is_assignee and state == APPROVAL_OPEN,
        'maySendBack': is_assignee and state in (APPROVAL_OPEN, APPROVAL_CHANGED),
        'answeredBy': record.answered_by,
        'answeredAt': record.answered_at.isoformat() if record.answered_at is not None else None,
        'sentence': record.sentence,
    }


def work_item_body(item, caller) -> dict:
    """The single read's answer, also the answer of a PRD review
    (``library.prd_reviews``). ``prdReview`` is New PRD REQ-05's;
    ``storyDetail``, ``links``, ``history`` and ``choices`` are Act on a Work
    Item REQ-01's. They are read here from the item in hand and not through
    ``readstore.get_work_item_full``, which would log the read a second time.
    ``choices`` is null for an open decision. ``tokens`` is Build Cost
    Telemetry REQ-03's: the item's totals, and a story's, computed now
    (``workitems.token_totals.item_tokens``). The answers of a created,
    changed or reviewed item are this body too, so they carry it as well.
    ``approval`` is Decision and Approval Types REQ-11's (``approval_body``);
    an approval has no ``choices``."""
    tasks = decision_state.record_tasks(item.id)
    comments = WorkItemComment.objects.filter(work_item_id=item.id).order_by('created_at', 'id')
    story_detail = WorkItemStoryDetail.objects.filter(work_item_id=item.id).first()
    history = WorkItemHistory.objects.filter(work_item_id=item.id).order_by('occurred_at', 'id')
    decision = decision_state.decision_state(item, tasks)
    [body] = library_work_items([item])
    return {
        **body,
        'comments': [serialize_comment(comment) for comment in comments],
        'decision': decision,
        'commentable': decision_state.comment_refusal(item, tasks) is None,
        'prdReview': prd_reviews.prd_review(item, caller.reader_name),
        'storyDetail': serialize_story_detail(story_detail),
        'links': _links(item),
        'history': [serialize_history(row) for row in history],
        'choices': (None if decision == decision_state.OPEN or item.type == store.APPROVAL_TYPE
                    else work_item_choices(item.project, item.type, item=item)),
        'tokens': token_totals.item_tokens(item),
        'approval': approval_body(item, caller),
    }


@library_view(['POST'])
def comment_on_work_item(request, caller, work_item_id):
    """The body is checked before the id, as REQ-05 orders its answers, so the
    route takes any id and this view refuses a malformed one.

    The origin is a person's edit, ``ADMIN_UI``: the write gate then records
    the comment or refuses it, and never forwards it. The checks and the write
    share one transaction and its locks (``decision_state``)."""
    try:
        body = _json_object(request)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - COMMENT_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    text = body.get('body')
    if not isinstance(text, str) or not text.strip():
        return JsonResponse({'error': 'body (a string that is not blank) is required'}, status=400)
    if not _is_storable(text):
        return JsonResponse({'error': 'body holds a character that cannot be stored'}, status=400)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    try:
        with transaction.atomic():
            item, tasks = decision_state.lock_with_record_tasks(work_item_id)
            if item is None:
                return _not_found()
            refusal = decision_state.comment_refusal(item, tasks)
            if refusal is not None:
                return JsonResponse({'error': refusal.error, 'message': refusal.message}, status=409)
            written = store.append_comment(item.id, caller.username, text, origin=Origins.ADMIN_UI)
            comment = WorkItemComment.objects.get(pk=written['id'])
    except WriteGateRejectedError as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    return JsonResponse(serialize_comment(comment), status=201)


@library_view(['POST'])
def resume_work_item(request, caller, work_item_id):
    """Every refusal of the move itself is a conflict with the present state,
    so it answers 409 with its reason, and nothing is written."""
    try:
        unknown = set(_json_object(request))
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    try:
        with transaction.atomic():
            item = WorkItem.objects.select_for_update().filter(id=work_item_id).first()
            if item is None:
                return _not_found()
            parking.resume(item, username=caller.username)
    except (parking.ResumeRefusedError, WriteGateRejectedError, store.DependencyGateError,
            store.ValidationError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    [body] = library_work_items([WorkItem.objects.get(id=work_item_id)])
    return JsonResponse(body)

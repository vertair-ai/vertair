"""
A person's PRD review through the library API (New PRD REQ-05, REQ-06):

  GET  /api/work-items/<id>         carries ``prdReview`` (REQ-05), built here
                                    and added by ``library.work_items``
  POST /api/work-items/<id>/review  finish the review, or send the draft back
                                    (REQ-06)

A **review task** is a ``task`` with a ``reviews`` link to a drafting task
that is not deleted (``workitems.prd_review`` creates it, REQ-04). Its
drafting task is the target of the oldest such link. The **step item** is the
item named by the drafting task's ``drafts`` link. The draft's documents are
the step item's artifact links, because the drafting agent links the draft
there.

The review takes the locks of the drafting task and the review task, in that
order, and reads both statuses again under them, so two requests at once give
one result. ``send-back`` reopens the drafting task before it closes the
review task, so the step item never closes in between. Both moves go through
``store.transition_status``, so the store's own rules hold. Every write uses
the origin ``ADMIN_UI``. Under that origin the write gate records the write or
refuses it, and never forwards it.

A refusal with a code answers ``{"error": "<CODE>", "message": "<text>"}``,
as a decision's does.
"""

from __future__ import annotations

import posixpath
import re

from django.db import transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.definition_steps import DRAFTS_LINK_TYPE, REVIEWS_LINK_TYPE
from artifacts.models import SOURCE_GIT
from artifacts.storage import GIT_DIR
from workitems import project_config, status_vocabulary, store, write_gate
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemComment, WorkItemLink
from workitems.prd_review import STOPPED_BASELINES

from .views import _is_storable, _json_object, library_view

REVIEW_TYPE = 'task'
FINISH = 'finish'
SEND_BACK = 'send-back'
ACTION_KEYS = {FINISH: {'action'}, SEND_BACK: {'action', 'text'}}
REOPENED_STATUS = 'ready'
CLOSED_STATUS = 'done'


class Refused(Exception):
    """A refusal by the review's own checks. It is raised, so that it also
    rolls back the transaction it is raised in."""

    def __init__(self, status: int, error: str, message: str):
        super().__init__(message)
        self.response = JsonResponse({'error': error, 'message': message}, status=status)


def _malformed(message: str) -> Refused:
    return Refused(400, 'INVALID_REQUEST', message)


def _not_a_review() -> Refused:
    return Refused(404, 'NOT_A_REVIEW_TASK', 'There is no PRD review task with this id.')


# -------------------------------------------------------------------- reads

def drafting_task_id(item: WorkItem):
    """The id of the drafting task that a review task reviews, or None when
    the item is no review task by REQ-05's definition."""
    if item.type != REVIEW_TYPE:
        return None
    return (WorkItemLink.objects
            .filter(from_work_item_id=item.id, link_type=REVIEWS_LINK_TYPE, to_work_item__deleted_at__isnull=True)
            .order_by('created_at', 'id').values_list('to_work_item_id', flat=True).first())


def _baseline(item: WorkItem) -> str | None:
    """The baseline of the item's status, as a decision's record task has it."""
    return status_vocabulary.baseline_of(item.status, project_config.get_custom_statuses(item.project))


def _step_id(drafting: WorkItem):
    """The step item that the drafting task drafts, deleted or not."""
    return (WorkItemLink.objects.filter(from_work_item_id=drafting.id, link_type=DRAFTS_LINK_TYPE)
            .order_by('created_at', 'id').values_list('to_work_item_id', flat=True).first())


def _document_path(artifact) -> str:
    """The path the library shows: a library file's recorded path without its
    leading ``git/``, else the recorded storage path."""
    path = artifact.path or ''
    return path.removeprefix(f'{GIT_DIR}/') if artifact.source == SOURCE_GIT else path


def _documents(drafting: WorkItem) -> list[dict]:
    """Each document linked to the step item, in the order of the links. The
    title is the original filename, else the last part of the path."""
    step_id = _step_id(drafting)
    if step_id is None:
        return []
    documents = []
    for link in (WorkItemArtifactLink.objects.filter(work_item_id=step_id).select_related('artifact')
                 .order_by('position', 'id')):
        artifact = link.artifact
        path = _document_path(artifact)
        documents.append({'id': str(artifact.id), 'title': artifact.original_filename or posixpath.basename(path),
                          'path': path, 'status': artifact.status})
    return documents


def _last_comment(drafting: WorkItem) -> dict | None:
    comment = WorkItemComment.objects.filter(work_item_id=drafting.id).order_by('-created_at', '-id').first()
    if comment is None:
        return None
    return {'author': comment.author, 'body': comment.body, 'createdAt': comment.created_at.isoformat()}


def _is_open(review: WorkItem) -> bool:
    return _baseline(review) not in status_vocabulary.TERMINAL_STATUSES


def _assignee(review: WorkItem) -> str | None:
    return review.assignee_user.get_username() if review.assignee_user_id else None


def prd_review(item: WorkItem, username: str) -> dict | None:
    """REQ-05: ``prdReview`` for a review task, read when the request
    arrives, and None for any other item."""
    drafting_id = drafting_task_id(item)
    if drafting_id is None:
        return None
    drafting = WorkItem.objects.filter(id=drafting_id).first()
    if drafting is None:
        return None  # deleted after the link was read
    status = _baseline(drafting)
    return {
        'draftingTask': {'id': str(drafting.id), 'name': drafting.display_name, 'status': status},
        'lastComment': _last_comment(drafting),
        'documents': _documents(drafting),
        'mayAct': username == _assignee(item) and _is_open(item) and status in STOPPED_BASELINES,
    }


# ------------------------------------------------------------------- review

def _action(request) -> tuple[str, str | None]:
    """The action and, for ``send-back``, the person's text."""
    try:
        body = _json_object(request)
    except ValueError as err:
        raise _malformed(f'The request body could not be read: {err}.') from err
    action = body.get('action')
    if not isinstance(action, str) or action not in ACTION_KEYS:
        raise _malformed(f'The key action takes only these values: {list(ACTION_KEYS)}.')
    unknown = sorted(set(body) - ACTION_KEYS[action])
    if unknown:
        raise _malformed(f'The request has unknown keys: {unknown}.')
    if action == FINISH:
        return action, None
    text = body.get('text')
    if not isinstance(text, str) or not text.strip() or not _is_storable(text):
        raise _malformed('Sending a draft back needs a text that is not blank.')
    return action, text


def _lock(review_id) -> tuple[WorkItem, WorkItem]:
    """The drafting task and the review task, locked in that order and then
    read again under the locks. The link is read first, to know which
    drafting task to lock. It is read again afterwards, so that a link changed
    in between is never acted on."""
    item = WorkItem.objects.filter(id=review_id).first()
    drafting_id = item and drafting_task_id(item)
    if drafting_id is None:
        raise _not_a_review()
    drafting = WorkItem.objects.select_for_update().filter(id=drafting_id).first()
    review = WorkItem.objects.select_for_update().filter(id=review_id).first()
    if drafting is None or review is None or drafting_task_id(review) != drafting.id:
        raise _not_a_review()
    return drafting, review


def send_back_comment(username: str, documents: list[dict], text: str) -> str:
    """REQ-06: who sent it back, one line per document, then the text as it
    was written."""
    lines = [f'Sent back by {username}.']
    lines += [f'{document["path"]} ({document["id"]})' for document in documents]
    return '\n'.join([*lines, text])


def _review(request, caller, work_item_id) -> None:
    """The checks in the order of REQ-06's table, then the writes. A
    ``finish`` on a closed review task returns without writing."""
    action, text = _action(request)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        raise _not_a_review()
    drafting, review = _lock(work_item_id)
    if caller.username != _assignee(review):
        raise Refused(403, 'NOT_THE_ASSIGNEE', 'Only the person this review task is assigned to can act on it.')
    if not _is_open(review):
        if action == FINISH:
            return
        raise Refused(409, 'REVIEW_CLOSED', 'This review is closed, so the draft can no longer be sent back.')
    if _baseline(drafting) not in STOPPED_BASELINES:
        raise Refused(409, 'DRAFT_RUNNING', 'The agent is still working on this draft. Wait until it stops.')
    origin = write_gate.Origins.ADMIN_UI
    if write_gate.route(review.project, origin) != write_gate.RECORD:
        write_gate.refuse(origin, 'reviewing a PRD draft')
    if action == SEND_BACK:
        comment = send_back_comment(caller.username, _documents(drafting), text)
        store.append_comment(drafting.id, caller.username, comment, origin=origin)
        store.transition_status(drafting.id, REOPENED_STATUS, actor=caller.username, origin=origin)
    store.transition_status(review.id, CLOSED_STATUS, actor=caller.username, origin=origin)


@library_view(['POST'])
def review(request, caller, work_item_id):
    """REQ-06. The body is checked before the id, so the route takes any id
    and this view refuses a malformed one. A refusal writes nothing, because
    the checks and the writes share one transaction."""
    from .work_items import work_item_body  # that module imports this one

    try:
        with transaction.atomic():
            _review(request, caller, work_item_id)
            return JsonResponse(work_item_body(WorkItem.objects.get(id=work_item_id), caller))
    except Refused as refusal:
        return refusal.response
    except (write_gate.WriteGateRejectedError, store.ValidationError, store.DependencyGateError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)

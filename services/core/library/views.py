"""
The library API — Agent Document Access REQ-09, REQ-11, REQ-12, REQ-16,
REQ-23, REQ-24. JSON on Core's origin, under ``/api``.

  GET  /api/me                        the session's person and CSRF token (REQ-23)
  GET  /api/documents                 the git portion as a tree, each file with a
                                      record carrying its ``id``, ``documentType``
                                      and ``status``, a Feature Specification also
                                      its ``governingPrd`` (Governing PRD Link
                                      REQ-07), and each repository its
                                      ``unmerged`` count, and the other artifacts
                                      by original filename (REQ-09; UI Core Views
                                      REQ-05, ``library.documents.listing``)
  GET  /api/documents/<ref>           a document's bytes, with its ETag (REQ-09)
  PUT  /api/documents/<ref>           save; If-Match required (REQ-09, REQ-15)
  GET  /api/documents/<id>/status     status, type, ``governingPrd``, the projects,
                                      the history of status, PRD and projects, and
                                      content hint (REQ-24; Governing PRD Link
                                      REQ-07; Shared Library REQ-05)
  POST /api/documents/<id>/status     set a status, a governing PRD or the projects
                                      as the session's person (REQ-24; Governing PRD
                                      Link REQ-05; Shared Library REQ-05)
  POST /api/merge                     Merge to main (REQ-16, REQ-17)

``library/urls.py`` routes more groups, each listed in its own module:

  /api/semantics/...                  the relays to Memory: the graph query, the
                                      vocabulary and the assertion reads
                                      (Ontology View REQ-01 to REQ-03;
                                      ``library.semantics`` lists them)
  /api/projects/<project>/statuses... a project's statuses, read and edited
                                      (Workflow View REQ-02, REQ-03;
                                      ``library.statuses``); the lifecycle
                                      relay is ``/api/semantics/lifecycle``
  GET  /api/work-item-moves           every move of a work item, its starts and
                                      its six paths (Work-item paths REQ-12;
                                      ``library.moves``)
  GET  /api/projects/<project>/activity  a project's latest activity, newest
                                      first (Quota-Aware Dispatch REQ-07;
                                      ``library.activity``)
  GET  /api/projects/<project>/dispatch-pause  a project's present dispatch
                                      pause and its number of held items
                                      (Quota-Aware Dispatch REQ-07;
                                      ``library.dispatch_pause``)
  GET  /api/prototypes                a project's recorded beta and preview URLs
                                      (Prototype View REQ-01; ``library.prototypes``)
  GET  /api/work-items                work items, filtered by ``project``, ``type``,
                                      ``status`` and ``assignee=me`` (UI Core Views
                                      REQ-04; ``library.work_items``)
  GET  /api/work-items/new            what the form for a new work item offers:
                                      the types, and each project's statuses,
                                      agents, people and reason (Write a Story
                                      REQ-01; ``library.new_work_item``)
  POST /api/work-items/new            a new story, task or bug, as the session's
                                      person, or the same item for a repeated
                                      request (Write a Story REQ-02, REQ-03;
                                      Complete and File a Work Item REQ-08;
                                      ``library.new_work_item``)
  GET  /api/work-items/<id>           one work item, with its comments (Work Item
                                      Modal REQ-03; ``library.work_items``)
  POST /api/work-items/<id>/comments  a comment by the session's person (Work Item
                                      Modal REQ-05; ``library.work_items``)
  POST /api/work-items/<id>/resume    a parked item, resumed by the session's
                                      person (Verdict Check and Rework REQ-10;
                                      ``library.work_items``)
  POST /api/work-items/<id>/review    a PRD review task, finished or its draft
                                      sent back (New PRD REQ-06;
                                      ``library.prd_reviews``)
  POST /api/work-items/<id>/change    the status, the two assignees, a story's
                                      fields and the declared files and services,
                                      as the session's person (Act on a Work Item
                                      REQ-03, REQ-04; Complete and File a Work
                                      Item REQ-01 to REQ-04;
                                      ``library.work_item_changes``)
  POST /api/work-items/<id>/links     a link between this item and another, as
                                      the session's person (Act on a Work Item
                                      REQ-06; ``library.work_item_changes``)
  DELETE /api/work-items/<id>/links/<link id>  a link of this item removed, as
                                      the session's person (Act on a Work Item
                                      REQ-07; ``library.work_item_changes``)
  GET  /api/work-items/<id>/acceptance  what a person needs to accept a story
                                      (Story Acceptance REQ-07; ``library.acceptance``)
  POST /api/work-items/<id>/acceptance  accept a story or send it back, as a session's
                                      person who may accept (Story Acceptance REQ-03,
                                      REQ-05; ``library.acceptance``)
  POST /api/work-items/<id>/approval  an approval, approved or sent back by its
                                      assignee (Decision and Approval Types
                                      REQ-08; ``library.approvals``)
  POST /api/approvals                 ask a person for an approval of one
                                      version of a document (Decision and
                                      Approval Types REQ-05; ``library.approvals``)
  POST /api/releases                  create a release (Release in Vertair REQ-01;
                                      ``library.releases``)
  /api/work-items/<id>/release...     read, request, cancel and approve a release,
                                      and run its check again (Release in Vertair
                                      REQ-01, REQ-07;
                                      ``library.releases`` lists them)
  /api/decisions...                   the decisions: the list, one decision, a put,
                                      an answer and the close (Decision Card REQ-01,
                                      REQ-06, REQ-09; Decision Affects REQ-06;
                                      ``library.decisions`` lists them)
  /api/prd-requests...                request a new PRD: its step item, drafting task
                                      and link, and the projects the form offers
                                      (New PRD REQ-01 to REQ-03;
                                      ``library.prd_requests`` lists them)
  /api/chat/sessions...               the six chat routes (Chat Panel REQ-02;
                                      ``library.chat`` lists them)
  GET  /api/search                    decisions, work items and documents by the
                                      words they hold (Universal Search REQ-05;
                                      ``library.search``)

``<ref>`` is an artifact id or ``git/<repo>/<path>``. Every call needs a
person's session (``library.auth``) except the merge, which an agent token
with ``merge`` may also make, and a ``GET`` to a view that names
``read_scope``, which a chat's token with ``read`` may make as the chat's
person (Chat on Every Page REQ-09). Which views name ``read_scope`` is said
in their own modules; a view without it refuses a chat's token. Who is
calling is in ``library.auth``.

**Authentication comes first** (REQ-11). ``library_view`` authenticates
before it looks at the method, and every other path under ``/api`` reaches
``unknown``, which authenticates before it answers 404: a request with
neither a session nor a token gets 401 whatever its method or path.
"""

from __future__ import annotations

import functools
import json

from django.http import HttpResponse, JsonResponse
from django.middleware.csrf import get_token
from django.views.decorators.csrf import csrf_exempt

from artifacts import readstore
from artifacts.models import (CALLER_PERSON, PRD_TYPE, SCOPE_MERGE, UNSET, Artifact, MetadataRefused,
                              apply_metadata)
from artifacts.views import delivered_keys, governing_prd_key, projects_key, refusal_response

from . import auth, content_hints, document_projects, documents, gitrepo
from .merge import (MergeRefused, merge as merge_working_tree, validate_document_projects, validate_document_types,
                    validate_governing_prds)

# REQ-12: a body may name an actor; it is never read.
IGNORED_ACTOR_KEY = 'actor'
MERGE_KEYS = {'repo', 'documentTypes', 'governingPrds', 'documentProjects', 'sessionId', IGNORED_ACTOR_KEY}
STATUS_KEYS = {'status', 'governingPrd', 'projects', 'taskId', 'basis', IGNORED_ACTOR_KEY}
CONTENT_TYPE = 'application/octet-stream'


def _json_object(request) -> dict:
    body = json.loads(request.body or b'{}')
    if not isinstance(body, dict):
        raise ValueError('body must be a JSON object')
    return body


def _is_storable(text: str) -> bool:
    """False for text that PostgreSQL cannot hold: a NUL character, or half
    of a surrogate pair, which JSON can carry."""
    try:
        return b'\0' not in text.encode()
    except UnicodeEncodeError:
        return False


def _error(err) -> JsonResponse:
    return JsonResponse(err.body, status=err.status)


def library_view(methods: list[str], *, agent_scope: str | None = None, read_scope: str | None = None):
    """A library API view: authenticated first (``auth.authenticate``), then
    held to ``methods`` (405 otherwise). The view takes the caller after the
    request. CSRF is checked in ``auth.authenticate`` (see there).
    ``read_scope`` admits a chat's ``GET`` as its person, and nothing else
    (``auth.authenticate``)."""
    def decorate(view):
        @csrf_exempt
        @functools.wraps(view)
        def wrapped(request, *args, **kwargs):
            caller, refusal = auth.authenticate(request, agent_scope=agent_scope, read_scope=read_scope)
            if refusal is not None:
                return refusal
            if request.method not in methods:
                response = JsonResponse({'error': f'method {request.method} not allowed'}, status=405)
                response['Allow'] = ', '.join(methods)
                return response
            return view(request, caller, *args, **kwargs)
        return wrapped
    return decorate


@csrf_exempt
def unknown(request):
    """Every other path under ``/api``: 401 without a session or token
    (REQ-11), 404 with one."""
    _caller, refusal = auth.authenticate(request)
    if refusal is not None:
        return refusal
    return JsonResponse({'error': 'not found'}, status=404)


@library_view(['GET'])
def me(request, caller):
    """REQ-23: the username Core's session names, and the session's CSRF
    token (masked afresh on each read; its secret stays for the session)."""
    return JsonResponse({'username': caller.username, 'csrfToken': get_token(request)})


@library_view(['GET'])
def list_documents(request, caller):
    return JsonResponse(documents.listing())


@library_view(['GET', 'PUT'])
def document(request, caller, ref):
    try:
        doc = documents.resolve(ref)
        if request.method == 'PUT':
            body = documents.save(doc, request.body, request.headers.get('If-Match'))
            response = JsonResponse(body)
            response['ETag'] = body['etag']
            return response
    except documents.DocumentError as err:
        return _error(err)
    content = documents.read_bytes(doc)
    if content is None:
        return JsonResponse({'error': 'document file missing', 'ref': doc.ref}, status=404)
    response = HttpResponse(content, content_type=CONTENT_TYPE)
    response['ETag'] = documents.etag_of(content)
    return response


def _project_choices(artifact: Artifact, answer: document_projects.DocumentProjects) -> list[str] | None:
    """What a person may choose for the projects (Shared Library REQ-05):
    for a PRD in a library, the connected projects and the present ones that
    are not connected, sorted by name; for a specification of a shared PRD,
    the PRD's projects in their order; otherwise ``None``, which means that
    nobody can change the value."""
    if artifact.document_type_id == PRD_TYPE:
        repo_name = document_projects._library_repository_of(artifact)
        if repo_name is None:
            return None
        return sorted(set(document_projects.connected_projects(repo_name)) | set(answer.names))
    if answer.choices:
        return list(answer.choices)
    return None


def _status_body(artifact_id, *, with_hint: bool = False) -> dict:
    artifact = Artifact.objects.select_related('governing_prd').get(pk=artifact_id)
    metadata = readstore.artifact_metadata(artifact)
    answer = document_projects.of(artifact)
    body = {'id': str(artifact.id), 'documentType': metadata['documentType'], 'status': metadata['status'],
            'statusHistory': metadata['statusHistory'], 'governingPrd': metadata['governingPrd'],
            'governingPrdHistory': metadata['governingPrdHistory'],
            'severalProjects': documents.several_projects(), 'projects': list(answer.names),
            'projectMissing': answer.missing, 'projectChoices': _project_choices(artifact, answer),
            'projectsHistory': metadata['projectsHistory']}
    if with_hint:
        body['contentHint'] = content_hints.content_hint(artifact)
    return body


@library_view(['GET', 'POST'])
def document_status(request, caller, artifact_id):
    """REQ-24. The set is Core's status call made in-process, with the
    session's person as the actor and the caller class a person's (Definition
    Work Tracking REQ-10); Core's refusal is returned as it is, a coded
    refusal's ``error`` being its code (REQ-09, REQ-10). The set also takes
    ``governingPrd``, a PRD's artifact id, and ``projects``, a list of
    different project names, and with either ``status`` is optional
    (Governing PRD Link REQ-05; Shared Library REQ-05). The permission is the
    one a status needs.

    The read's body carries ``contentHint`` (REQ-13; the set's does not):
    ``null`` when there is nothing to show, else the status the content suggests with its reasons, or that
    the suggestion is unavailable. It is computed on this read and never
    stored."""
    if not Artifact.objects.filter(pk=artifact_id).exists():
        return JsonResponse({'error': 'not found'}, status=404)
    if request.method == 'POST':
        try:
            body = _json_object(request)
        except ValueError as err:
            return JsonResponse({'error': str(err)}, status=400)
        unknown = set(body) - STATUS_KEYS
        if unknown:
            return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
        # With a governing PRD or projects the status may be left out; one that
        # is given is a string either way.
        if not isinstance(body.get('status'), str) and (
                'status' in body or not ({'governingPrd', 'projects'} & set(body))):
            return JsonResponse({'error': 'status (a string) is required'}, status=400)
        try:
            task_id, basis = delivered_keys(body)
            governing_prd = governing_prd_key(body)
            projects = projects_key(body)
        except ValueError as err:
            return JsonResponse({'error': str(err)}, status=400)
        try:
            apply_metadata(artifact_id, actor=caller.actor(), caller=CALLER_PERSON,
                           status=body['status'] if 'status' in body else UNSET,
                           task_id=task_id, basis=basis, governing_prd=governing_prd, projects=projects)
        except MetadataRefused as err:
            return refusal_response(err)
    return JsonResponse(_status_body(artifact_id, with_hint=request.method == 'GET'))


@library_view(['POST'], agent_scope=SCOPE_MERGE)
def merge(request, caller):
    """REQ-16. Body: ``repo`` (optional when the library has one
    repository), ``documentTypes`` (optional ``{path: type}`` for files the
    merge adds), ``governingPrds`` (``{path: PRD}``, the PRD's path in the
    repository or its artifact id, required for each added Feature
    Specification; Governing PRD Link REQ-03), ``documentProjects``
    (optional ``{path: [project, ...]}`` for an added PRD or Feature
    Specification; Shared Library REQ-04), ``sessionId`` (an agent's session, required with an agent
    token), ``actor`` (ignored).

    A chat session's token (Chat Panel REQ-05) may omit ``sessionId``, and
    one it names is ignored: the actor's session id is the chat session's
    record's, and both commits name the record's person in an
    ``On-behalf-of:`` trailer."""
    try:
        body = _json_object(request)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - MERGE_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    session_id = body.get('sessionId')
    chat_session = caller.chat_session
    if caller.credential is not None and chat_session is None and not (
            isinstance(session_id, str) and session_id.strip()):
        return JsonResponse({'error': 'sessionId (a non-empty string) is required with an agent token'},
                            status=400)
    name = body.get('repo')
    if name is None:
        repos = gitrepo.list_repos()
        if len(repos) != 1:
            return JsonResponse({'error': 'name the repository to merge in repo', 'repos': repos}, status=400)
        name = repos[0]
    try:
        repo = gitrepo.Repo(name)
        document_types = validate_document_types(body.get('documentTypes'))
        governing_prds = validate_governing_prds(body.get('governingPrds'))
        document_projects = validate_document_projects(body.get('documentProjects'))
        result = merge_working_tree(repo, actor=caller.actor(session_id), document_types=document_types,
                                    governing_prds=governing_prds, document_projects=document_projects,
                                    on_behalf_of=chat_session['username'] if chat_session is not None else None)
    except gitrepo.BadPath as err:
        return JsonResponse({'error': str(err)}, status=400)
    except MergeRefused as err:
        return _error(err)
    except gitrepo.WorkTreeRefused as err:
        return JsonResponse({'error': err.stderr}, status=409)
    return JsonResponse(result)

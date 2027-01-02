"""
A person's request for a new PRD, through the library API (New PRD):

  POST /api/prd-requests    create the PRD step item, its drafting task and
                            the link between them (REQ-01), or refuse
                            (REQ-02)
  GET  /api/prd-requests/projects
                            every project, with its repository, the
                            proposed parent folder of a new PRD and the
                            reason a request would be refused, or null
                            (REQ-03)

Authenticated as every library API call is (``library.auth``): a person's
session holding ``artifacts.change_artifact``, else 401 with ``login``; an
agent token is refused 403 because the view names no scope. The caller must
also hold ``workitems.add_workitem``, as a person who puts a decision does.
Every refusal made here carries ``error``, a fixed code, and ``message``, a
sentence for the person, as a decision's does (``library.decisions``).

The request names its projects by ``projects``, an ordered list of
different names, or by ``project``, one name; never by both (Shared Library
REQ-06). The first project owns the step item, the drafting task and so the
review task (REQ-07); every project of a request with several must be
connected to the folder's repository.

The request names its own ``id``, so it can be sent again: the same five
values by the same person answer 200 with the same items and write nothing,
whatever their statuses are now. A repeat is looked for before the refusals
that depend on the project, the person or the folder, so a repeat after the
draft is registered still answers 200.

Every write uses the origin ``ADMIN_UI``, with the caller as the actor.
"""

from __future__ import annotations

import posixpath
import re
import uuid

from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.definition_steps import DRAFTS_LINK_TYPE, PRD_STEP_IRI, PRD_STEP_NAME_PREFIX
from artifacts.models import PRD_TYPE, Artifact
from workitems import assignment, registry, store, write_gate
from workitems.models import WorkItem, WorkItemHistory, WorkItemLink

from . import document_projects, gitrepo
from .decisions import Refused, _body, _malformed
from .views import _is_storable, library_view

PROJECT_KEYS = ('project', 'projects')
REQUEST_TEXTS = ('title', 'folder', 'brief')
REQUEST_KEYS = {'id', *REQUEST_TEXTS, *PROJECT_KEYS}
ONE_LINE_TEXTS = ('title', 'folder')
REQUEST_PERMISSION = 'workitems.add_workitem'
DRAFTING_AGENT = 'pm-drafting-agent'
DRAFTING_TASK_PREFIX = f'Draft {PRD_TYPE}: '
# The folder, inside a project's repository, proposed for the first PRD.
FIRST_PRD_FOLDER = 'prds'
# The drafting task's line that names the projects of the PRD (REQ-07).
PROJECTS_LINE = 'Projects: '
PROJECTS_SEPARATOR = ', '


# --------------------------------------------------------------------- body

def _is_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip()) and _is_storable(value)


def _projects_of(body: dict) -> tuple[str, ...]:
    """The projects in their order, from ``projects`` or ``project``: both
    keys, neither, an empty list or a name twice is malformed."""
    given = [key for key in PROJECT_KEYS if key in body]
    if len(given) != 1:
        raise _malformed('The request must have exactly one of the keys project and projects.')
    if given == ['project']:
        if not _is_text(body['project']):
            raise _malformed('The key project must be text that is not blank.')
        return (body['project'],)
    names = body['projects']
    if not isinstance(names, list) or not names:
        raise _malformed('The key projects must be a list of at least one name.')
    if not all(_is_text(name) for name in names):
        raise _malformed('Each name in the key projects must be text that is not blank.')
    if len(set(names)) != len(names):
        raise _malformed('The key projects names a project twice.')
    return tuple(names)


def _request_body(request) -> dict:
    """The keys, each checked. Text is kept as it was written. ``projects``
    holds the names in their order, whichever key gave them; ``project`` is
    the first of them."""
    body = _body(request, REQUEST_KEYS)
    missing = sorted({'id', *REQUEST_TEXTS} - set(body))
    if missing:
        raise _malformed(f'The request is missing the keys {missing}.')
    item_id = body['id']
    if not isinstance(item_id, str) or not re.fullmatch(UUIDConverter.regex, item_id.lower()):
        raise _malformed('The key id must be a UUID.')
    projects = _projects_of(body)
    asked = {'id': item_id.lower(), 'projects': projects, 'project': projects[0]}
    for key in REQUEST_TEXTS:
        value = body[key]
        if not _is_text(value):
            raise _malformed(f'The key {key} must be text that is not blank.')
        if key in ONE_LINE_TEXTS and value.splitlines() != [value]:
            raise _malformed(f'The key {key} must be one line.')
        asked[key] = value
    return asked


def _step_name(asked: dict) -> str:
    return PRD_STEP_NAME_PREFIX + asked['title']


def _task_name(asked: dict) -> str:
    return DRAFTING_TASK_PREFIX + asked['title']


def _names_projects(asked: dict) -> bool:
    """Whether the drafting task has the line ``Projects:`` (REQ-07). A
    request of one project leaves it out when that project is the one the
    folder's repository is named after, or is not connected to that
    repository: the PRD registered without projects then has its present
    answer, and the text is today's."""
    if len(asked['projects']) > 1:
        return True
    (project,) = asked['projects']
    repo_name = asked['folder'].partition('/')[0]
    if not document_projects.is_connected(project, repo_name):
        return False
    return document_projects._named(repo_name).names != (project,)


def _task_description(asked: dict, named: bool) -> str:
    """The three lines of the PM drafting agent's own drafting tasks, with
    the line ``Projects:`` after them when ``named``, an empty line, then the
    brief as it was written."""
    projects = f'{PROJECTS_LINE}{PROJECTS_SEPARATOR.join(asked["projects"])}\n' if named else ''
    return (f'Produced type: {PRD_TYPE}\nTitle: {asked["title"]}\nFolder: {asked["folder"]}\n{projects}\n'
            f'{asked["brief"]}')


def _named_projects(description: str) -> tuple[str, ...] | None:
    """The names of the line ``Projects:`` among the lines before the first
    empty one, in their order; or None when there is no such line."""
    for line in (description or '').split('\n'):
        if not line:
            break
        if line.startswith(PROJECTS_LINE):
            return tuple(line[len(PROJECTS_LINE):].split(PROJECTS_SEPARATOR))
    return None


def _answer(step_id, task_id, status: int) -> JsonResponse:
    return JsonResponse({'stepItem': str(step_id), 'draftingTask': str(task_id)}, status=status)


# ------------------------------------------------------------------- repeat

def _id_in_use(message: str) -> Refused:
    return Refused(409, 'ID_IN_USE', message)


def _requested_by(item_id) -> str | None:
    """The actor of the item's first history row: who created it."""
    return (WorkItemHistory.objects.filter(work_item_id=item_id)
            .order_by('occurred_at', 'id').values_list('actor', flat=True).first())


def _repeated(asked: dict, caller) -> JsonResponse | None:
    """200 with the same ids when the same person asked for the same five
    values, else 409 ``ID_IN_USE``. None when the id is free. Deleted items
    are read too: a deleted item keeps its id."""
    step = WorkItem.all_objects.filter(id=asked['id']).first()
    if step is None:
        return None
    if step.deleted_at is not None:
        raise _id_in_use('This id belongs to a deleted work item. Restore it in the admin, or use another id.')
    link = (WorkItemLink.objects.filter(to_work_item_id=step.id, link_type=DRAFTS_LINK_TYPE)
            .order_by('created_at', 'id').first())
    task = link and WorkItem.all_objects.filter(id=link.from_work_item_id).first()
    if task is None:
        raise _id_in_use('This id already belongs to a work item that is not a PRD request.')
    if task.deleted_at is not None:
        raise _id_in_use('The drafting task of the PRD request with this id was deleted, and a deleted item keeps '
                         'its id. Restore it in the admin, or use another id.')
    # The list and its order are part of the content (REQ-06): the earlier
    # ones are those of the task's line, or the task's own project.
    named = _named_projects(task.description)
    earlier = named if named is not None else (task.project,)
    same = ((_requested_by(step.id), earlier, step.project, step.display_name, task.display_name,
             task.description)
            == (caller.username, asked['projects'], asked['project'], _step_name(asked), _task_name(asked),
                _task_description(asked, named is not None)))
    if not same:
        raise _id_in_use('This id already belongs to a different PRD request or work item.')
    return _answer(step.id, task.id, 200)


# ----------------------------------------------------------------- refusals

def bad_folder(message: str) -> Refused:
    return Refused(400, 'BAD_FOLDER', message)


def library_repository(name: str) -> gitrepo.Repo:
    """The library repository of this name, or the ``BAD_FOLDER`` refusal.
    It must have a working tree, because the agent writes the document there
    and a merge refuses a repository without one."""
    try:
        repo = gitrepo.Repo(name)
    except gitrepo.BadPath as err:
        raise bad_folder(f'The folder must start with the name of a library repository: {err}.') from err
    if not repo.exists() or not repo.has_work_tree():
        raise bad_folder(f'{name} is not a library repository with a working tree.')
    return repo


def clean_folder_path(relative: str) -> str:
    """The path after the repository's name, or the ``BAD_FOLDER`` refusal
    when it is empty or no clean relative path."""
    if not relative:
        raise bad_folder('The folder must name a path inside the repository, after its name and a slash.')
    try:
        return gitrepo.clean_relative_path(relative)
    except gitrepo.BadPath as err:
        raise bad_folder(f'The folder is not a clean relative path: {err}.') from err


def folder_parts(folder: str) -> tuple[gitrepo.Repo, str]:
    """``<repository>/<path>`` as the repository and the clean relative path
    inside it, or the ``BAD_FOLDER`` refusal."""
    name, _, relative = folder.partition('/')
    repo = library_repository(name)
    return repo, clean_folder_path(relative)


def prd_in_folder(repo: gitrepo.Repo, relative: str) -> str | None:
    """The record path of a registered Major-version PRD that lies directly
    in the folder, not in a folder below it; or None."""
    prefix = repo.record_path(relative) + '/'
    paths = (Artifact.objects.filter(document_type_id=PRD_TYPE, file__startswith=prefix)
             .order_by('file').values_list('file', flat=True))
    return next((path for path in paths if '/' not in path[len(prefix):]), None)


def project_reason(project: str, doing: str = 'requesting a PRD') -> tuple[int, str, str] | None:
    """The refusals of a known project that do not depend on the person, as
    the status, the code and the message; or None: the drafting agent is not
    enabled in the project, or the project does not record writes in Core.
    ``doing`` names the request in the write gate's sentence."""
    if not assignment.validate_assignment(project, DRAFTING_AGENT)['ok']:
        return 409, 'AGENT_NOT_ENABLED', f'The agent {DRAFTING_AGENT} is not enabled in the project {project}.'
    if write_gate.route(project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
        try:
            write_gate.refuse(write_gate.Origins.ADMIN_UI, doing)
        except write_gate.WriteGateRejectedError as err:
            return 409, err.code, str(err)
    return None


def person_and_project_reason(project: str, username: str, asking: str = 'request a PRD',
                              doing: str = 'requesting a PRD') -> tuple[int, str, str] | None:
    """The first of REQ-02's three refusals that depend only on the person
    and a known project, as its status, code and message; or None. The
    request (``_check``) and the list of projects (REQ-03) both ask here,
    and so does a request to merge features
    (``library.feature_requests``), with its own words: ``asking`` follows
    "so you cannot", and ``doing`` is given to ``project_reason``."""
    if not assignment.validate_assignment(project, username=username)['ok']:
        return (409, 'REQUESTER_NOT_ASSIGNABLE',
                f'You cannot be assigned a work item, so you cannot {asking}. '
                f'An administrator can add you to the group {assignment.ASSIGNABLE_USERS_GROUP}.')
    return project_reason(project, doing)


def _check(asked: dict, caller) -> None:
    """REQ-02's refusals that depend on the project, the person or the
    folder, in the order of its table. Every name must be known. With
    several projects, the folder is read first, and each project must be
    connected to its repository (Shared Library REQ-06); the first project
    then passes the checks of today. A request of one project accepts a
    folder in any library repository."""
    for project in asked['projects']:
        if registry.get_project(project) is None:
            raise Refused(400, 'UNKNOWN_PROJECT', f'There is no project named {project}.')
    several = len(asked['projects']) > 1
    if several:
        repo, relative = folder_parts(asked['folder'])
        for project in asked['projects']:
            if not document_projects.is_connected(project, repo.name):
                raise Refused(400, 'PROJECT_NOT_CONNECTED',
                              f'The project {project} is not connected to the library repository {repo.name}.')
    reason = person_and_project_reason(asked['project'], caller.username)
    if reason is not None:
        raise Refused(*reason)
    if not several:
        repo, relative = folder_parts(asked['folder'])
    existing = prd_in_folder(repo, relative)
    if existing is not None:
        raise Refused(409, 'FOLDER_HAS_PRD', f'The folder already holds a {PRD_TYPE}: {existing}.')


# ------------------------------------------------------------------- create

def _create(asked: dict, caller) -> str:
    """The step item, its drafting task, then the link, all of the first
    project (REQ-07). Returns the task's id."""
    write = {'actor': caller.username, 'origin': write_gate.Origins.ADMIN_UI}
    store.create_work_item({
        'id': asked['id'], 'project': asked['project'], 'type': PRD_STEP_IRI, 'status': 'proposed',
        'displayName': _step_name(asked),
    }, **write)
    task_id = str(uuid.uuid4())
    store.create_work_item({
        'id': task_id, 'project': asked['project'], 'type': 'task', 'status': 'ready', 'parentId': asked['id'],
        'displayName': _task_name(asked), 'assigneeAgentId': DRAFTING_AGENT,
        'description': _task_description(asked, _names_projects(asked)),
    }, **write)
    store.create_link(task_id, asked['id'], DRAFTS_LINK_TYPE, **write)
    return task_id


def _require_permission(request) -> None:
    if not request.user.has_perm(REQUEST_PERMISSION):
        raise Refused(403, 'MAY_NOT_REQUEST', f'Requesting a PRD needs the permission {REQUEST_PERMISSION}.')


def _request(request, caller) -> JsonResponse:
    _require_permission(request)
    asked = _request_body(request)
    repeated = _repeated(asked, caller)
    if repeated is not None:
        return repeated
    try:
        with transaction.atomic():
            _check(asked, caller)
            task_id = _create(asked, caller)
            return _answer(asked['id'], task_id, 201)
    except store.AssignmentRejectedError as err:
        # The project's agents changed after the check.
        raise Refused(409, 'AGENT_NOT_ENABLED', str(err)) from err
    except write_gate.WriteGateRejectedError as err:
        raise Refused(409, err.code, str(err)) from err
    except IntegrityError:
        # Another request with this id committed first: the step item's
        # primary key let that one through.
        repeated = _repeated(asked, caller)
        if repeated is None:
            raise
        return repeated


@library_view(['POST'])
def prd_requests(request, caller):
    try:
        return _request(request, caller)
    except Refused as refusal:
        return refusal.response


# ----------------------------------------------------------------- projects

def project_repository(project: str) -> gitrepo.Repo | None:
    """The project's repository, with a working tree, or None (Shared
    Library REQ-01). Every module asks here, and nowhere else:

    - no library repository: no project has one;
    - exactly one: every registered project is connected to it, and a name
      the registry does not know gets None;
    - two or more: each project gets only the repository of its own name,
      as before the shared library, and a project without one gets None.
    """
    repos = gitrepo.list_repos()
    if not repos:
        return None
    if len(repos) == 1:
        if project not in registry.get_project_names():
            return None
        name = repos[0]
    else:
        name = project
    try:
        return library_repository(name)
    except Refused:
        return None


def proposed_folder(repo: gitrepo.Repo) -> str:
    """``<repository>/<path>``: the folder above the one that holds the
    repository's last PRD, the Major-version PRD record with the latest
    ``created_at``, and never above the repository itself;
    ``<repository>/prds`` when the repository holds no PRD. A record whose
    path is not a clean path in the repository is passed over."""
    records = (Artifact.objects.filter(document_type_id=PRD_TYPE, file__startswith=repo.record_path(''))
               .order_by('-created_at', '-id').values_list('file', flat=True))
    for record_path in records.iterator():
        parts = gitrepo.split_record_path(record_path)
        if parts is None or parts[0] != repo.name:
            continue
        try:
            relative = gitrepo.clean_relative_path(parts[1])
        except gitrepo.BadPath:
            continue
        parent = posixpath.dirname(posixpath.dirname(relative))
        return f'{repo.name}/{parent}' if parent else repo.name
    return f'{repo.name}/{FIRST_PRD_FOLDER}'


def project_proposal(project: str, username: str) -> dict:
    """One row of ``GET /api/prd-requests/projects``. ``folder`` and
    ``repository`` are null for a project without a repository; ``reason``
    is null or ``{"error", "message"}``, in the form of a refusal."""
    repo = project_repository(project)
    reason = person_and_project_reason(project, username)
    return {
        'project': project,
        'folder': proposed_folder(repo) if repo is not None else None,
        'repository': repo.name if repo is not None else None,
        'reason': None if reason is None else {'error': reason[1], 'message': reason[2]},
    }


@library_view(['GET'])
def projects(request, caller):
    """REQ-03: every configured project, by name, under REQ-01's access
    rules."""
    try:
        _require_permission(request)
    except Refused as refusal:
        return refusal.response
    return JsonResponse([project_proposal(name, caller.username) for name in sorted(registry.get_project_names())],
                        safe=False)

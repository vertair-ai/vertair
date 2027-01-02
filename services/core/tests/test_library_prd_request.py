"""
New PRD REQ-01 and REQ-02: ``POST /api/prd-requests`` through Core's real
HTTP routes, session middleware and CSRF check, against the real assignment
check, write gate and library repository with its working tree, and, for the
request that arrives twice at once, two real database connections.

The dispatch of the drafting task is ScrumMaster's, which no Core test runs;
these tests check what it reads: one created item that is ``ready``, has an
agent and sits under the PRD step item. The manager's AC-06 run checks the
dispatch and its prompt.
"""

from __future__ import annotations

import json
import shutil
import threading
import uuid

import pytest
from django.contrib.auth.models import Group
from django.test import Client

from artifacts.definition_steps import DRAFTS_LINK_TYPE, PRD_STEP_IRI
from artifacts.models import PRD_TYPE, apply_metadata
from library.prd_requests import person_and_project_reason, project_reason
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import (
    AGENT, REPO, bearer, committed_lib, csrf, import_folder, issue, lib, person as library_person, record_for,
)
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT, set_status
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_v82_audit_story_support import BARE_PROJECT, DRAFTING, HELLO_WORLD
from library import gitrepo
from workitems import assignment, project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents']

URL = '/api/prd-requests'
TITLE = 'Billing'
BRIEF = 'Customers pay by card.\n\nThe PRD covers invoices and refunds.\n'
FOLDER = f'{REPO}/strategy/billing'


@pytest.fixture
def library(lib):
    """The library repository, with its working tree and a few registered
    documents, none of them a PRD in ``FOLDER``: one PRD lies in a folder
    whose name starts with ``FOLDER``'s last part."""
    import_folder(lib, {'README.md': b'# Strategy\n', 'billing-old/PRD.md': b'# Another PRD\n'})
    assert record_for('strategy/README.md') is not None
    typed_prd('billing-old/PRD.md')
    return lib


def typed_prd(path: str) -> str:
    """The registered document at ``strategy/<path>``, typed a PRD."""
    record = record_for(f'strategy/{path}')
    apply_metadata(record.pk, actor='tester', document_type=PRD_TYPE)
    return record.file.name


def request_body(**changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'title': TITLE, 'folder': FOLDER, 'brief': BRIEF,
            **changes}
    return {key: value for key, value in body.items() if value is not ...}


def ask(client: Client, body, *, token: str | None = None):
    return client.post(URL, data=body if isinstance(body, bytes) else json.dumps(body),
                       content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def counts() -> tuple[int, int, int]:
    return WorkItem.all_objects.count(), WorkItemLink.objects.count(), WorkItemHistory.objects.count()


def refused(response, status: int, error: str) -> str:
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    return response.json()['message']


# ----------------------------------------------------------------- created

def test_req01_one_request_creates_the_step_item_the_drafting_task_and_one_link(library, pm_agents):
    session = manager()
    body = request_body()

    response = ask(session, body)

    assert response.status_code == 201, response.content
    assert counts()[:2] == (2, 1)
    step = WorkItem.objects.get(pk=body['id'])
    assert (step.type, step.display_name, step.status, step.parent_id, step.assignee_agent_id,
            step.assignee_user_id, step.project) == (
        PRD_STEP_IRI, '2 Draft the PRD: Billing', 'proposed', None, None, None, PROJECT)
    [link] = WorkItemLink.objects.all()
    task = link.from_work_item
    assert (link.link_type, link.to_work_item_id) == (DRAFTS_LINK_TYPE, step.id)
    assert (task.type, task.display_name, task.status, task.parent_id, task.assignee_agent_id,
            task.assignee_user_id, task.project) == (
        'task', 'Draft Major-version PRD: Billing', 'ready', step.id, DRAFTING, None, PROJECT)
    # Shared Library REQ-07: the library has another name than the project,
    # so the description names the one project.
    assert task.description == (
        'Produced type: Major-version PRD\nTitle: Billing\nFolder: library/strategy/billing\n'
        'Projects: test-project\n\n' + BRIEF)
    assert response.json() == {'stepItem': body['id'], 'draftingTask': str(task.id)}
    assert set(WorkItemHistory.objects.values_list('actor', flat=True)) == {'manager'}


def test_req01_the_step_and_task_ids_answer_in_lower_case_whatever_the_case_of_the_id(library, pm_agents):
    body = request_body(id=str(uuid.uuid4()).upper())
    response = ask(manager(), body)
    assert response.status_code == 201, response.content
    assert response.json()['stepItem'] == body['id'].lower()


def test_req01_what_the_dispatch_reads_is_one_ready_task_with_an_agent_under_the_step(library, pm_agents):
    session = manager()
    body = request_body()
    ask(session, body)
    ask(session, body)
    ready = WorkItem.objects.filter(status='ready', assignee_agent_id__isnull=False)
    [task] = ready
    assert task.parent.type == PRD_STEP_IRI
    assert TITLE in task.description and BRIEF in task.description
    assert OutboxEvent.objects.filter(work_item_id=task.id, event_type='work_item.created').count() == 1


# ---------------------------------------------------------------- repeated

def test_req01_a_repeat_answers_200_with_the_same_ids_and_writes_nothing(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body)
    before = counts()

    again = ask(session, body)

    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


def test_req01_a_repeat_answers_200_whatever_the_items_statuses_are_now(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body).json()
    set_status(first['draftingTask'], 'in-progress')
    set_status(first['stepItem'], 'in-progress')
    before = counts()
    again = ask(session, body)
    assert again.status_code == 200, again.content
    assert again.json() == first
    assert counts() == before


def test_req01_a_repeat_after_the_draft_is_registered_answers_200_not_folder_has_prd(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body).json()
    import_folder(library, {'billing/PRD.md': b'# Billing\n'}, name='drafted')
    typed_prd('billing/PRD.md')

    again = ask(session, body)

    assert again.status_code == 200, again.content
    assert again.json() == first
    refused(ask(session, request_body()), 409, 'FOLDER_HAS_PRD')


def test_req01_a_repeat_is_found_before_the_refusals_of_the_project_the_person_and_the_folder(
        library, pm_agents, permissive_jira):
    session = manager()
    body = request_body()
    first = ask(session, body).json()
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    shutil.rmtree(library.tree)
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    again = ask(session, body)
    assert again.status_code == 200, again.content
    assert again.json() == first
    assert counts() == before


@pytest.mark.parametrize('change', [
    {'brief': BRIEF + 'more'}, {'title': 'Invoicing'}, {'folder': f'{REPO}/strategy/invoicing'},
    {'project': BARE_PROJECT},
])
def test_req01_the_same_id_with_anything_different_answers_409_id_in_use(library, pm_agents, change):
    session = manager()
    body = request_body()
    ask(session, body)
    before = counts()
    refused(ask(session, {**body, **change}), 409, 'ID_IN_USE')
    assert counts() == before


def test_req01_the_same_request_by_another_person_answers_409_id_in_use(library, pm_agents):
    body = request_body()
    ask(manager(), body)
    before = counts()
    refused(ask(manager('second'), body), 409, 'ID_IN_USE')
    assert counts() == before


def test_req01_the_id_of_another_work_item_answers_409_id_in_use(library, pm_agents):
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'a story'},
                           actor='tester')
    before = counts()
    refused(ask(manager(), request_body(id=item_id)), 409, 'ID_IN_USE')
    assert counts() == before


def test_req01_the_same_request_after_the_drafting_task_was_deleted_answers_409_id_in_use(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body).json()
    store.mark_work_item_deleted(first['draftingTask'], actor='admin')
    before = counts()
    message = refused(ask(session, body), 409, 'ID_IN_USE')
    assert 'deleted' in message
    assert counts() == before


def test_req01_the_same_request_after_the_step_item_was_deleted_answers_409_id_in_use(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body).json()
    store.mark_work_item_deleted(first['stepItem'], actor='admin')
    before = counts()
    message = refused(ask(session, body), 409, 'ID_IN_USE')
    assert 'deleted' in message
    assert counts() == before


def test_req01_two_equal_requests_at_once_leave_two_items_and_one_link(committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first request holds its uncommitted rows at
    the link until PostgreSQL reports the second one waiting on the step
    item's primary key, so both have found the id free."""
    import_folder(committed_lib, {'README.md': b'# Strategy\n'})
    session = manager()
    token = csrf(session)
    body = request_body()
    created, commit = threading.Event(), threading.Event()
    real = store.create_link

    def held_link(*args, **kwargs):
        if not created.is_set():
            created.set()
            assert commit.wait(15)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_link', held_link)
    first = in_thread(lambda: ask(session, body, token=token))
    assert created.wait(15)
    second = in_thread(lambda: ask(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert counts()[:2] == (2, 1)
    assert WorkItem.objects.filter(status='ready', assignee_agent_id=DRAFTING).count() == 1


def test_req01_a_failure_injected_at_the_link_leaves_nothing(library, pm_agents, monkeypatch):
    session = manager()
    before = counts()

    def fail(*_args, **_kwargs):
        assert WorkItem.objects.count() == 2
        raise RuntimeError('injected')

    monkeypatch.setattr(store, 'create_link', fail)
    session.raise_request_exception = False
    assert ask(session, request_body()).status_code == 500
    assert counts() == before


# ----------------------------------------------------------------- refused

@pytest.mark.parametrize('body', [
    b'', b'not json', b'[]', b'null', b'\xff',
    request_body(actor='alice'), request_body(parent=str(uuid.uuid4())), request_body(status='done'),
    request_body(id=...), request_body(id='malformed'), request_body(id=7), request_body(id=uuid.uuid4().hex),
    *(request_body(**{key: value}) for key in ('project', 'title', 'folder', 'brief')
      for value in (..., None, '', ' \n', 7, 'a\0b', '\ud800')),
    request_body(title='Billing\nand more'), request_body(title='Billing\r'), request_body(title='Billing\u2028x'),
    request_body(folder=f'{FOLDER}\nsecond'),
    # Shared Library REQ-06: both keys, neither, an empty list, a name twice.
    request_body(projects=[PROJECT]), request_body(project=...),
    request_body(project=..., projects=[]), request_body(project=..., projects=[PROJECT, PROJECT]),
    request_body(project=..., projects=PROJECT), request_body(project=..., projects=[PROJECT, 7]),
    request_body(project=..., projects=[PROJECT, ' ']),
])
def test_req02_a_malformed_body_or_a_missing_or_unknown_key_answers_400(library, pm_agents, body):
    session = manager()
    before = counts()
    refused(ask(session, body), 400, 'INVALID_REQUEST')
    assert counts() == before


def test_req02_an_unknown_project_answers_400(library, pm_agents):
    session = manager()
    before = counts()
    assert ask(session, request_body(project='unheard-of')).status_code == 400
    assert counts() == before


def test_req02_no_session_answers_401_with_login(library, pm_agents):
    before = counts()
    response = ask(Client(), request_body(), token='')
    assert response.status_code == 401
    assert response.json()['login']
    assert counts() == before


def test_req02_an_agent_or_a_caller_without_either_permission_answers_403(library, pm_agents):
    before = counts()
    token = issue(AGENT).token
    assert Client().post(URL, data=json.dumps(request_body()), content_type='application/json',
                         headers=bearer(token)).status_code == 403
    refused(ask(library_person('alice'), request_body()), 403, 'MAY_NOT_REQUEST')
    unpermitted = ask(library_person('bob', permitted=False), request_body(), token='any')
    assert unpermitted.status_code == 403
    assert 'change_artifact' in unpermitted.json()['error']
    assert counts() == before


def test_req02_a_caller_who_cannot_be_assigned_answers_409_requester_not_assignable(library, pm_agents):
    session = manager()
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    before = counts()
    refused(ask(session, request_body()), 409, 'REQUESTER_NOT_ASSIGNABLE')
    assert counts() == before


def test_req02_a_project_without_the_drafting_agent_answers_409_agent_not_enabled(library, pm_agents):
    session = manager()
    before = counts()
    message = refused(ask(session, request_body(project=BARE_PROJECT)), 409, 'AGENT_NOT_ENABLED')
    assert DRAFTING in message
    assert counts() == before


def test_req02_a_project_whose_gate_does_not_record_answers_409_with_its_reason(
        library, pm_agents, permissive_jira):
    session = manager()
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    assert 'Jira mode' in refused(ask(session, request_body()), 409, 'WRITE_GATE_REJECTED')
    assert counts() == before
    assert permissive_jira.received == []


@pytest.mark.parametrize('folder', [
    REPO, f'{REPO}/', f'/{REPO}/strategy', f'{REPO}/strategy/', f'{REPO}//strategy', f'{REPO}/strategy//billing',
    f'{REPO}/./strategy', f'{REPO}/strategy/../billing', f'{REPO}/.git/strategy', 'unheard-of/strategy',
    '.hidden/strategy', '-dash/strategy', 'x' * 65 + '/strategy', '../strategy',
])
def test_req02_a_folder_that_is_no_clean_path_in_a_repository_answers_400_bad_folder(library, pm_agents, folder):
    session = manager()
    before = counts()
    refused(ask(session, request_body(folder=folder)), 400, 'BAD_FOLDER')
    assert counts() == before


def test_req02_a_repository_without_a_working_tree_answers_400_bad_folder(library, pm_agents):
    session = manager()
    shutil.rmtree(library.tree)
    before = counts()
    refused(ask(session, request_body()), 400, 'BAD_FOLDER')
    assert counts() == before


def test_req02_a_folder_that_does_not_exist_yet_is_accepted(library, pm_agents):
    assert not (library.tree / 'strategy' / 'billing').exists()
    assert ask(manager(), request_body()).status_code == 201


def test_req02_a_prd_directly_in_the_folder_answers_409_folder_has_prd_with_its_path(library, pm_agents):
    session = manager()
    import_folder(library, {'billing/PRD.md': b'# Billing\n'}, name='earlier')
    path = typed_prd('billing/PRD.md')
    before = counts()
    message = refused(ask(session, request_body()), 409, 'FOLDER_HAS_PRD')
    assert path in message
    assert counts() == before


def test_req02_a_prd_in_a_folder_below_or_another_document_in_the_folder_does_not_refuse(library, pm_agents):
    import_folder(library, {'billing/notes.md': b'# Notes\n', 'billing/old/PRD.md': b'# Old\n'}, name='earlier')
    typed_prd('billing/old/PRD.md')
    assert ask(manager(), request_body()).status_code == 201


def test_req02_the_sentences_of_a_prd_request_are_those_of_before_the_helper_took_its_words(
        library, pm_agents, permissive_jira):
    """Reshape Features REQ-02 gives ``person_and_project_reason`` the words
    of its caller; a PRD request keeps its sentences to the letter."""
    session = manager()
    origin = write_gate.Origins.ADMIN_UI
    assert refused(ask(session, request_body(project=BARE_PROJECT)), 409, 'AGENT_NOT_ENABLED') == (
        f'The agent {DRAFTING} is not enabled in the project {BARE_PROJECT}.')
    project_config.set_mode(PROJECT, 'jira')
    assert refused(ask(session, request_body()), 409, 'WRITE_GATE_REJECTED') == (
        f'project is in Jira mode \u2014 requesting a PRD from origin "{origin}" is refused; a person edits a '
        'Jira-mode work item in Jira, and every machine write is made through Jira and reaches this service by '
        'its webhook')
    project_config.set_mode(PROJECT, 'local')
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    assert refused(ask(session, request_body()), 409, 'REQUESTER_NOT_ASSIGNABLE') == (
        'You cannot be assigned a work item, so you cannot request a PRD. '
        f'An administrator can add you to the group {assignment.ASSIGNABLE_USERS_GROUP}.')
    assert person_and_project_reason(PROJECT, 'manager') == (
        409, 'REQUESTER_NOT_ASSIGNABLE', 'You cannot be assigned a work item, so you cannot request a PRD. '
        f'An administrator can add you to the group {assignment.ASSIGNABLE_USERS_GROUP}.')
    assert project_reason(BARE_PROJECT) == (
        409, 'AGENT_NOT_ENABLED', f'The agent {DRAFTING} is not enabled in the project {BARE_PROJECT}.')


# ------------------------------------------------- Shared Library REQ-06/07
# The library of ``library`` is named ``library``, no project's name, so
# every registered project is connected to it.

SHARED = 'shared-docs'


def several(*projects, **changes) -> dict:
    return request_body(project=..., projects=list(projects), **changes)


def drafting_task(body) -> WorkItem:
    [link] = WorkItemLink.objects.filter(to_work_item_id=body['id'])
    return link.from_work_item


def present_description(folder: str = 'library/strategy/billing') -> str:
    """The description of the drafting task before the shared library."""
    return f'Produced type: Major-version PRD\nTitle: Billing\nFolder: {folder}\n\n' + BRIEF


def test_req07_several_projects_make_items_of_the_first_and_the_task_names_them_in_order(library, pm_agents):
    body = several(PROJECT, HELLO_WORLD)
    response = ask(manager(), body)
    assert response.status_code == 201, response.content
    step, task = WorkItem.objects.get(pk=body['id']), drafting_task(body)
    assert (step.project, task.project) == (PROJECT, PROJECT)
    assert task.description == (
        'Produced type: Major-version PRD\nTitle: Billing\nFolder: library/strategy/billing\n'
        f'Projects: {PROJECT}, {HELLO_WORLD}\n\n' + BRIEF)


def test_req06_the_key_project_and_a_list_of_one_name_are_the_same_request(library, pm_agents):
    session = manager()
    body = request_body()
    first = ask(session, body)
    before = counts()
    again = ask(session, several(PROJECT, id=body['id']))
    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


@pytest.mark.parametrize('other', [[HELLO_WORLD, PROJECT], [PROJECT], [PROJECT, HELLO_WORLD, BARE_PROJECT]])
def test_req06_the_same_id_with_another_list_or_order_answers_409_id_in_use(library, pm_agents, other):
    session = manager()
    body = several(PROJECT, HELLO_WORLD)
    assert ask(session, body).status_code == 201
    before = counts()
    refused(ask(session, several(*other, id=body['id'])), 409, 'ID_IN_USE')
    assert counts() == before
    assert ask(session, body).status_code == 200


def test_req06_a_second_project_without_the_drafting_agent_does_not_stop_the_request(library, pm_agents):
    body = several(PROJECT, BARE_PROJECT)
    assert ask(manager(), body).status_code == 201
    assert drafting_task(body).project == PROJECT


def test_req06_a_first_project_without_the_drafting_agent_answers_409_agent_not_enabled(library, pm_agents):
    before = counts()
    message = refused(ask(manager(), several(BARE_PROJECT, PROJECT)), 409, 'AGENT_NOT_ENABLED')
    assert BARE_PROJECT in message
    assert counts() == before


def test_req06_the_first_project_passes_the_checks_of_today_in_several(library, pm_agents, permissive_jira):
    session = manager()
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    refused(ask(session, several(PROJECT, HELLO_WORLD)), 409, 'WRITE_GATE_REJECTED')
    project_config.set_mode(PROJECT, 'local')
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    refused(ask(session, several(PROJECT, HELLO_WORLD)), 409, 'REQUESTER_NOT_ASSIGNABLE')
    assert counts() == before


def test_req06_a_folder_with_a_prd_answers_409_folder_has_prd_in_several(library, pm_agents):
    import_folder(library, {'billing/PRD.md': b'# Billing\n'}, name='earlier')
    typed_prd('billing/PRD.md')
    before = counts()
    refused(ask(manager(), several(PROJECT, HELLO_WORLD)), 409, 'FOLDER_HAS_PRD')
    assert counts() == before


@pytest.mark.parametrize('projects', [[PROJECT, 'unheard-of'], ['unheard-of', PROJECT]])
def test_req06_an_unknown_project_anywhere_in_the_list_answers_400_unknown_project(library, pm_agents, projects):
    before = counts()
    message = refused(ask(manager(), several(*projects)), 400, 'UNKNOWN_PROJECT')
    assert 'unheard-of' in message
    assert counts() == before


def test_req06_a_project_not_connected_to_the_folders_repository_answers_400_and_is_named(library, pm_agents):
    """With two repositories each project gets the one of its name, so only
    the project of that name is connected to it."""
    gitrepo.Repo(PROJECT).create()
    import_into(library, PROJECT, {'README.md': b'# Strategy\n'})
    session = manager()
    before = counts()
    message = refused(ask(session, several(PROJECT, HELLO_WORLD, folder=f'{PROJECT}/strategy/billing')),
                      400, 'PROJECT_NOT_CONNECTED')
    assert message == f'The project {HELLO_WORLD} is not connected to the library repository {PROJECT}.'
    message = refused(ask(session, several(HELLO_WORLD, PROJECT, folder=f'{PROJECT}/strategy/billing')),
                      400, 'PROJECT_NOT_CONNECTED')
    assert HELLO_WORLD in message
    refused(ask(session, several(PROJECT, HELLO_WORLD)), 400, 'PROJECT_NOT_CONNECTED')
    assert counts() == before


def test_req06_a_bad_folder_of_several_answers_400_bad_folder(library, pm_agents):
    before = counts()
    refused(ask(manager(), several(PROJECT, HELLO_WORLD, folder='unheard-of/strategy')), 400, 'BAD_FOLDER')
    assert counts() == before


def test_req07_one_project_not_connected_to_the_repository_is_accepted_and_the_text_is_todays(library, pm_agents):
    gitrepo.Repo(SHARED).create()
    import_into(library, SHARED, {'README.md': b'# Shared\n'})
    session = manager()
    body = request_body()
    assert ask(session, body).status_code == 201
    task = drafting_task(body)
    assert (task.project, task.description) == (PROJECT, present_description())
    # The earlier list is the task's own project when the line is missing.
    assert ask(session, several(PROJECT, id=body['id'])).status_code == 200
    refused(ask(session, several(PROJECT, HELLO_WORLD, id=body['id'])), 409, 'ID_IN_USE')


def test_req07_the_project_the_library_is_named_after_gets_todays_text_byte_for_byte(lib, pm_agents):
    import_into(lib, PROJECT, {'README.md': b'# Strategy\n'})
    assert gitrepo.list_repos() == [PROJECT]
    session = manager()
    folder = f'{PROJECT}/strategy/billing'
    body = request_body(folder=folder)
    assert ask(session, body).status_code == 201
    assert drafting_task(body).description == present_description(folder)
    assert ask(session, body).status_code == 200

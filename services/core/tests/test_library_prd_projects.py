"""
New PRD REQ-03, Core's part: ``GET /api/prd-requests/projects`` through
Core's real HTTP routes and session, against the real assignment check,
write gate and library repositories with their working trees.

Each configured project answers its name, its repository (the library
repository of the same name, with a working tree), the proposed parent
folder of a new PRD, and the reason a request would be refused, or null.
"""

from __future__ import annotations

import datetime
import io
import json
import shutil
import uuid
from pathlib import Path

import pytest
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.test import Client

from artifacts.models import PRD_TYPE, Artifact, apply_metadata
from library import gitrepo
from library.prd_requests import project_repository
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, REPO, bearer, csrf, issue, lib, person as library_person
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_work_item import PROJECT
from tests.test_v82_audit_story_support import BARE_PROJECT, DRAFTING, HELLO_WORLD
from workitems import assignment, project_config

__all__ = ['lib', 'permissive_jira', 'pm_agents']

URL = '/api/prd-requests/projects'
PROJECTS = sorted([PROJECT, BARE_PROJECT, HELLO_WORLD])


def import_into(env, repo: str, files: dict[str, bytes], *, folder: str = 'strategy', name: str = 'source') -> None:
    """``library_import --repo <repo> --folder <folder>/`` over these files,
    as an operator makes a project's repository."""
    source = Path(env.tmp) / f'{repo}-{name}'
    for relative, content in files.items():
        path = source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    call_command('library_import', '--repo', repo, '--folder', f'{folder}/', '--from', str(source),
                 stdout=io.StringIO())


def typed_prd(repo: str, path: str, *, created_days_ago: int | None = None) -> Artifact:
    """The registered document at ``<path>`` in ``repo``, typed a PRD, its
    ``created_at`` moved back when asked."""
    record = Artifact.objects.get(file=f'git/{repo}/{path}')
    apply_metadata(record.pk, actor='tester', document_type=PRD_TYPE)
    if created_days_ago is not None:
        Artifact.objects.filter(pk=record.pk).update(
            created_at=record.created_at - datetime.timedelta(days=created_days_ago))
    return record


def listing(client: Client) -> dict[str, dict]:
    response = client.get(URL)
    assert response.status_code == 200, response.content
    rows = response.json()
    assert isinstance(rows, list)
    assert [row['project'] for row in rows] == PROJECTS
    for row in rows:
        assert set(row) == {'project', 'folder', 'repository', 'reason'}
    return {row['project']: row for row in rows}


def row_of(project: str = PROJECT, client: Client | None = None) -> dict:
    return listing(client or manager())[project]


# ---------------------------------------------------------------- proposals

def test_req03_the_last_prd_proposes_the_folder_above_the_one_that_holds_it(lib, pm_agents):
    import_into(lib, PROJECT, {'prds/old/PRD.md': b'# Old\n', 'prds/billing/PRD.md': b'# Billing\n',
                               'prds/billing/notes.md': b'# Notes\n'})
    typed_prd(PROJECT, 'strategy/prds/old/PRD.md', created_days_ago=30)
    typed_prd(PROJECT, 'strategy/prds/billing/PRD.md')

    assert row_of() == {'project': PROJECT, 'repository': PROJECT, 'folder': f'{PROJECT}/strategy/prds',
                        'reason': None}


def test_req03_the_last_prd_is_the_latest_created_not_the_latest_imported(lib, pm_agents):
    import_into(lib, PROJECT, {'billing/PRD.md': b'# Billing\n'}, folder='strategy/prds')
    import_into(lib, PROJECT, {'PRD.md': b'# Elsewhere\n'}, folder='archive/2019/old', name='later')
    typed_prd(PROJECT, 'strategy/prds/billing/PRD.md')
    typed_prd(PROJECT, 'archive/2019/old/PRD.md', created_days_ago=365)

    assert row_of()['folder'] == f'{PROJECT}/strategy/prds'


def test_req03_a_repository_without_a_prd_proposes_its_prds_folder(lib, pm_agents):
    import_into(lib, PROJECT, {'README.md': b'# Strategy\n', 'billing/notes.md': b'# Notes\n'})
    row = row_of()
    assert (row['repository'], row['folder']) == (PROJECT, f'{PROJECT}/prds')


def test_req03_a_document_of_another_type_is_no_prd(lib, pm_agents):
    import_into(lib, PROJECT, {'billing/PRD.md': b'# Not typed\n'})
    assert row_of()['folder'] == f'{PROJECT}/prds'


def test_req03_the_proposal_never_goes_above_the_repository(lib, pm_agents):
    import_into(lib, PROJECT, {'PRD.md': b'# Billing\n'}, folder='billing')
    typed_prd(PROJECT, 'billing/PRD.md')
    assert row_of()['folder'] == PROJECT


def test_req03_a_prd_in_another_repository_does_not_count(lib, pm_agents):
    import_into(lib, PROJECT, {'README.md': b'# Strategy\n'})
    gitrepo.Repo(REPO).create()  # the import creates only the first repository
    import_into(lib, REPO, {'prds/billing/PRD.md': b'# Billing\n'})
    typed_prd(REPO, 'strategy/prds/billing/PRD.md')
    assert row_of()['folder'] == f'{PROJECT}/prds'


def test_req03_a_repository_whose_name_only_starts_with_the_projects_does_not_count(lib, pm_agents):
    import_into(lib, PROJECT, {'README.md': b'# Strategy\n'})
    gitrepo.Repo(f'{PROJECT}-old').create()  # the import creates only the first repository
    import_into(lib, f'{PROJECT}-old', {'prds/billing/PRD.md': b'# Billing\n'})
    typed_prd(f'{PROJECT}-old', 'strategy/prds/billing/PRD.md')
    assert row_of()['folder'] == f'{PROJECT}/prds'


def test_req03_a_project_without_a_repository_has_no_proposal(lib, pm_agents):
    # Two repositories, neither of a project's name: with one, every
    # project would be connected to it (Shared Library REQ-01).
    import_into(lib, REPO, {'prds/billing/PRD.md': b'# Billing\n'})
    gitrepo.Repo('archive').create()
    import_into(lib, 'archive', {'README.md': b'# Archive\n'})
    typed_prd(REPO, 'strategy/prds/billing/PRD.md')
    rows = listing(manager())
    assert {project: (row['repository'], row['folder']) for project, row in rows.items()} == {
        project: (None, None) for project in PROJECTS}


def test_req03_a_repository_without_a_working_tree_is_no_projects_repository(lib, pm_agents):
    import_into(lib, PROJECT, {'prds/billing/PRD.md': b'# Billing\n'})
    typed_prd(PROJECT, 'strategy/prds/billing/PRD.md')
    shutil.rmtree(lib.work / PROJECT)
    row = row_of()
    assert (row['repository'], row['folder']) == (None, None)


# ------------------------------------------------------------------ reasons

def test_req03_a_project_the_person_may_request_in_has_no_reason(lib, pm_agents):
    assert row_of()['reason'] is None


def test_req03_a_person_who_cannot_be_assigned_has_requester_not_assignable_in_every_project(lib, pm_agents):
    session = manager()
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    for row in listing(session).values():
        assert row['reason']['error'] == 'REQUESTER_NOT_ASSIGNABLE'
        assert assignment.ASSIGNABLE_USERS_GROUP in row['reason']['message']


def test_req03_a_project_without_the_drafting_agent_has_agent_not_enabled(lib, pm_agents):
    reason = row_of(BARE_PROJECT)['reason']
    assert reason['error'] == 'AGENT_NOT_ENABLED'
    assert DRAFTING in reason['message'] and BARE_PROJECT in reason['message']


def test_req03_a_project_whose_gate_does_not_record_has_its_reason(lib, pm_agents, permissive_jira):
    session = manager()
    project_config.set_mode(PROJECT, 'jira')
    reason = row_of(client=session)['reason']
    assert reason['error'] == 'WRITE_GATE_REJECTED'
    assert 'Jira mode' in reason['message']
    assert permissive_jira.received == []


def test_req03_a_reason_is_the_refusal_a_request_would_receive(lib, pm_agents):
    """The list and ``POST /api/prd-requests`` ask the same checks."""
    import_into(lib, BARE_PROJECT, {'README.md': b'# Strategy\n'})
    session = manager()
    reason = row_of(BARE_PROJECT, session)['reason']
    body = {'id': str(uuid.uuid4()), 'project': BARE_PROJECT, 'title': 'Billing',
            'folder': f'{BARE_PROJECT}/prds/billing', 'brief': 'Invoices.'}
    response = session.post('/api/prd-requests', data=json.dumps(body), content_type='application/json',
                            headers={'X-CSRFToken': csrf(session)})
    assert response.status_code == 409, response.content
    assert response.json() == reason


def test_req03_a_reason_does_not_hide_the_proposal(lib, pm_agents):
    import_into(lib, BARE_PROJECT, {'README.md': b'# Strategy\n'})
    row = row_of(BARE_PROJECT)
    assert (row['repository'], row['folder'], row['reason']['error']) == (
        BARE_PROJECT, f'{BARE_PROJECT}/prds', 'AGENT_NOT_ENABLED')


# ------------------------------------------------------------------- access

def test_req03_no_session_answers_401_with_login(lib, pm_agents):
    response = Client().get(URL)
    assert response.status_code == 401
    assert response.json()['login']


def test_req03_an_agent_or_a_caller_without_either_permission_answers_403(lib, pm_agents):
    token = issue(AGENT).token
    assert Client().get(URL, headers=bearer(token)).status_code == 403
    refused = library_person('alice').get(URL)
    assert refused.status_code == 403
    assert refused.json()['error'] == 'MAY_NOT_REQUEST'
    assert refused.json()['message']
    unpermitted = library_person('bob', permitted=False).get(URL)
    assert unpermitted.status_code == 403
    assert 'change_artifact' in unpermitted.json()['error']


@pytest.mark.parametrize('method', ['post', 'put', 'delete'])
def test_req03_only_get_is_served(lib, pm_agents, method):
    session = manager()
    response = getattr(session, method)(URL, data='{}', content_type='application/json',
                                        headers={'X-CSRFToken': csrf(session)})
    assert response.status_code == 405
    assert response['Allow'] == 'GET'


# ------------------------------------------------------- Shared Library REQ-01
# Each library here has a name of its own, no project's, so that the rule
# is proven and not a name that happens to match.

SHARED = 'shared-docs'


def test_req01_one_repository_serves_every_registered_project(lib, pm_agents):
    import_into(lib, SHARED, {'prds/billing/PRD.md': b'# Billing\n'})
    typed_prd(SHARED, 'strategy/prds/billing/PRD.md')
    assert len(PROJECTS) == 3
    for project in PROJECTS:
        assert project_repository(project).name == SHARED
    rows = listing(manager())
    assert {project: (row['repository'], row['folder']) for project, row in rows.items()} == {
        project: (SHARED, f'{SHARED}/strategy/prds') for project in PROJECTS}


def test_req01_with_one_repository_an_unregistered_name_gets_none(lib, pm_agents):
    import_into(lib, SHARED, {'README.md': b'# Strategy\n'})
    assert project_repository(PROJECT).name == SHARED
    assert project_repository('no-such-project') is None
    assert project_repository(SHARED) is None  # the library's own name is no project


def test_req01_with_two_repositories_each_project_gets_the_one_of_its_name(lib, pm_agents):
    import_into(lib, SHARED, {'README.md': b'# Shared\n'})
    gitrepo.Repo(PROJECT).create()
    import_into(lib, PROJECT, {'README.md': b'# Strategy\n'})
    assert project_repository(PROJECT).name == PROJECT
    assert project_repository(BARE_PROJECT) is None
    assert project_repository(HELLO_WORLD) is None
    assert project_repository(SHARED).name == SHARED  # as before: a repository of the name asked
    rows = listing(manager())
    assert {project: row['repository'] for project, row in rows.items()} == {
        PROJECT: PROJECT, BARE_PROJECT: None, HELLO_WORLD: None}


def test_req01_with_no_repository_no_project_is_connected(lib, pm_agents):
    assert gitrepo.list_repos() == []
    for project in PROJECTS:
        assert project_repository(project) is None
    rows = listing(manager())
    assert {project: (row['repository'], row['folder']) for project, row in rows.items()} == {
        project: (None, None) for project in PROJECTS}

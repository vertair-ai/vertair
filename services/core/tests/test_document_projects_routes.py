"""
Shared Library REQ-05, the routes: ``GET /api/documents`` gives the projects
of each PRD and each Feature Specification, the status body gives the five
keys of the projects, and both ``POST`` routes, the library's status route and
the agents' metadata route, accept ``projects`` with the permission they need
today, answering each refusal of ``apply_metadata`` with its code and status.

The library is the one of ``test_document_projects_write``: one repository
with a name of its own, which no project carries (the brief's rule 6), and
three registered projects, all connected to it (REQ-01).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact
from library import documents, gitrepo
from tests.test_document_projects_write import (  # noqa: F401 - projects_registry is a fixture
    GHOST, ONE, REPO, THREE, TWO, _library, fresh, history, import_repo, make_shared, projects_registry, set_record,
)
from tests.test_library_access_support import status_call
from tests.test_library_app_support import AGENT, csrf, issue, lib, person  # noqa: F401 - lib is a fixture
from workitems import registry

STATUS_ONLY_KEYS = {'id', 'documentType', 'status', 'statusHistory', 'governingPrd', 'governingPrdHistory'}
PROJECT_KEYS = {'severalProjects', 'projects', 'projectMissing', 'projectChoices', 'projectsHistory'}


@pytest.fixture
def library(lib, projects_registry):  # noqa: F811
    """PRD P of ONE with the specifications one and two, PRD Q of TWO with
    one specification, and a build brief; Alice may change details."""
    env = _library(lib)
    env.client = person('alice')
    env.token = csrf(env.client)
    return env


def library_set(env, artifact, body: dict):
    """The library's status route, by Alice's session."""
    return env.client.post(f'/api/documents/{artifact.id}/status', data=json.dumps(body),
                           content_type='application/json', headers={'X-CSRFToken': env.token})


def metadata_set(env, artifact, body: dict):
    """The agents' metadata route, by Alice's session."""
    return env.client.post(f'/artifacts/{artifact.id}/metadata', data=json.dumps(body),
                           content_type='application/json', headers={'X-CSRFToken': env.token})


ROUTES = {'library': library_set, 'metadata': metadata_set}


def status(env, artifact) -> dict:
    response = env.client.get(f'/api/documents/{artifact.id}/status')
    assert response.status_code == 200, response.content
    return response.json()


def rows(env) -> dict[str, dict]:
    """The file rows of ``GET /api/documents``, by ref."""
    found = {}

    def walk(items):
        for item in items:
            if item['type'] == 'directory':
                walk(item['children'])
            else:
                found[item['ref']] = item

    for repo in env.client.get('/api/documents').json()['git']:
        walk(repo['tree'])
    return found


def ref(path: str) -> str:
    return f'git/{REPO}/strategy/{path}'


def projects_of(row: dict) -> tuple:
    return row['projects'], row['projectMissing']


# ------------------------------------------------------------ the documents

def test_the_documents_give_the_projects_of_each_prd_and_specification(library):
    make_shared(library)
    Artifact.objects.filter(pk=library.two.pk).update(projects=[TWO])
    assert library.client.get('/api/documents').json()['severalProjects'] is True
    found = rows(library)
    assert projects_of(found[ref('p/PRD.md')]) == ([ONE, TWO], False)
    assert projects_of(found[ref('p/one.md')]) == ([ONE], False)
    assert projects_of(found[ref('p/two.md')]) == ([TWO], False)
    assert projects_of(found[ref('q/PRD.md')]) == ([TWO], False)
    assert projects_of(found[ref('q/spec.md')]) == ([TWO], False)


def test_a_specification_of_a_shared_prd_without_its_project_is_missing_in_the_list(library):
    make_shared(library)
    Artifact.objects.filter(pk=library.one.pk).update(projects=[])
    assert projects_of(rows(library)[ref('p/one.md')]) == ([], True)


def test_the_row_of_another_type_keeps_its_keys(library):
    assert set(rows(library)[ref('notes/brief.md')]) == {'name', 'type', 'ref', 'id', 'documentType', 'status'}


def test_the_list_reads_the_records_in_a_number_of_queries_that_does_not_grow(library,
                                                                              django_assert_max_num_queries):
    import_repo(library, REPO, {f'r/spec-{i}.md': f'# Spec {i}\n'.encode() for i in range(6)})
    for i in range(6):
        set_record(Artifact.objects.get(file=ref(f'r/spec-{i}.md')), document_type_id=FEATURE_TYPE,
                   governing_prd=library.prd)
    # One query for the git records with their PRDs, one for the other artifacts.
    with django_assert_max_num_queries(2):
        documents.listing()


def test_an_install_with_one_project_has_several_projects_false(lib, settings, tmp_path):  # noqa: F811
    path = tmp_path / 'projects-one.json'
    path.write_text(json.dumps({'projects': [{'name': ONE, 'jiraProjectKey': 'AL', 'agents': ['backend-agent']}]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    try:
        import_repo(lib, REPO, {'p/PRD.md': b'# PRD P\n'})
        prd = set_record(Artifact.objects.get(file=ref('p/PRD.md')), document_type_id=PRD_TYPE)
        client = person('alice')
        assert client.get('/api/documents').json()['severalProjects'] is False
        body = client.get(f'/api/documents/{prd.id}/status').json()
        # The library has a name of its own, so a PRD without stored projects has none.
        assert (body['severalProjects'], body['projects'], body['projectMissing']) == (False, [], False)
    finally:
        settings.PROJECTS_CONFIG_PATH = original
        registry.load(force=True)


# ---------------------------------------------------------- the status body

def test_the_status_body_has_the_five_keys_of_the_projects(library):
    body = status(library, library.prd)
    assert set(body) == STATUS_ONLY_KEYS | PROJECT_KEYS | {'contentHint'}
    assert (body['severalProjects'], body['projects'], body['projectMissing'], body['projectsHistory']) == (
        True, [ONE], False, [])


def test_project_choices_of_a_prd_are_the_connected_and_the_present_ones_sorted(library):
    assert status(library, library.prd)['projectChoices'] == sorted([ONE, TWO, THREE])
    set_record(library.prd, projects=[GHOST])
    assert status(library, library.prd)['projectChoices'] == sorted([ONE, TWO, THREE, GHOST])


def test_project_choices_of_a_specification_of_a_shared_prd_are_the_prds_in_their_order(library):
    make_shared(library, names=(TWO, ONE))
    body = status(library, library.two)
    assert (body['projects'], body['projectChoices']) == ([ONE], [TWO, ONE])


def test_project_choices_are_null_when_nobody_can_change_the_value(library):
    assert status(library, library.one)['projectChoices'] is None      # a specification of a PRD of one project
    assert status(library, library.brief)['projectChoices'] is None
    upload = Artifact.objects.create(file='artifacts/3f/prd.md', original_filename='prd.md', uploaded_by='curator',
                                     document_type_id=PRD_TYPE)
    assert status(library, upload)['projectChoices'] is None            # outside every library repository


def test_the_post_body_carries_the_projects_and_no_hint(library):
    body = library_set(library, library.prd, {'projects': [ONE, TWO]}).json()
    assert set(body) == STATUS_ONLY_KEYS | PROJECT_KEYS
    assert (body['projects'], body['projectsHistory'][-1]['new']) == ([ONE, TWO], [ONE, TWO])


# ------------------------------------------------------------ the writes

@pytest.mark.parametrize('route', sorted(ROUTES))
def test_a_person_sets_the_projects_of_a_prd_without_a_status(library, route):
    response = ROUTES[route](library, library.prd, {'projects': [TWO, ONE]})
    assert response.status_code == 200, response.content
    assert response.json()['projects'] == [TWO, ONE]
    assert fresh(library.prd).projects == [TWO, ONE]
    assert history(library.prd) == [([ONE], [TWO, ONE], 'alice')]


@pytest.mark.parametrize('route', sorted(ROUTES))
@pytest.mark.parametrize('case, names, code, status_code, words', [
    ('brief', [ONE], 'PROJECTS_NOT_ALLOWED', 400, 'only a Major-version PRD or a Feature Specification has projects'),
    ('prd', [], 'PROJECT_REQUIRED', 400, 'a Major-version PRD belongs to at least one project'),
    ('prd', [ONE, GHOST], 'UNKNOWN_PROJECT', 400, GHOST),
    ('shared-spec', [THREE], 'PROJECT_REQUIRED', 400, f'{ONE}, {TWO}'),
    ('one-spec', [TWO], 'PROJECT_REQUIRED', 400, ONE),
    ('in-use', [ONE], 'PROJECT_IN_USE', 409, 'Spec two'),
])
def test_each_refusal_answers_its_code_and_status_and_writes_nothing(library, route, case, names, code,
                                                                      status_code, words):
    if case in ('shared-spec', 'in-use'):
        make_shared(library)
    if case == 'in-use':
        assert library_set(library, library.two, {'projects': [TWO]}).status_code == 200
    target = {'brief': library.brief, 'prd': library.prd, 'one-spec': library.one, 'shared-spec': library.one,
              'in-use': library.prd}[case]
    before = (fresh(target).projects, history(target))

    response = ROUTES[route](library, target, {'projects': names})

    assert response.status_code == status_code, response.content
    assert response.json()['error'] == code
    assert words in response.json()['message']
    assert (fresh(target).projects, history(target)) == before


@pytest.mark.parametrize('route', sorted(ROUTES))
def test_a_project_not_connected_is_refused(library, route):
    # A second library repository: a project is connected only to the one of its own name.
    (Path(gitrepo.main_root()) / 'second-shelf' / '.git').mkdir(parents=True)
    response = ROUTES[route](library, library.prd, {'projects': [ONE, TWO]})
    assert (response.status_code, response.json()['error']) == (400, 'UNKNOWN_PROJECT')
    assert fresh(library.prd).projects == [ONE]


@pytest.mark.parametrize('route', sorted(ROUTES))
@pytest.mark.parametrize('value', [[ONE, ONE], ONE, [ONE, 3], [''], {'a': 1}, None])
def test_a_malformed_list_is_the_plain_refusal_without_a_code(library, route, value):
    response = ROUTES[route](library, library.prd, {'projects': value})
    assert response.status_code == 400
    assert set(response.json()) == {'error'}
    assert fresh(library.prd).projects == [ONE]


@pytest.mark.parametrize('route', sorted(ROUTES))
def test_a_name_twice_says_that_the_names_must_be_different(library, route):
    assert 'must be different' in ROUTES[route](library, library.prd, {'projects': [TWO, TWO]}).json()['error']


def test_removing_a_project_in_use_works_after_the_specification_changes(library):
    make_shared(library)
    assert library_set(library, library.two, {'projects': [TWO]}).status_code == 200
    refused = library_set(library, library.prd, {'projects': [ONE]})
    assert (refused.status_code, refused.json()['error']) == (409, 'PROJECT_IN_USE')
    assert 'Spec two' in refused.json()['message']

    assert library_set(library, library.two, {'projects': [ONE]}).status_code == 200
    assert library_set(library, library.prd, {'projects': [ONE]}).status_code == 200
    assert fresh(library.prd).projects == [ONE]


def test_an_agent_sets_the_projects_through_the_metadata_route(library):
    issued = issue(AGENT)
    response = status_call(library.prd.id, {'projects': [ONE, THREE], 'sessionId': 's1'}, token=issued.token)
    assert response.status_code == 200, response.content
    assert response.json()['projects'] == [ONE, THREE]
    assert history(library.prd) == [([ONE], [ONE, THREE], f'{AGENT}:s1')]


def test_an_agent_refusal_carries_its_code(library):
    issued = issue(AGENT)
    response = status_call(library.brief.id, {'projects': [ONE], 'sessionId': 's1'}, token=issued.token)
    assert (response.status_code, response.json()['error']) == (400, 'PROJECTS_NOT_ALLOWED')


def test_a_person_without_the_right_is_refused_as_today(library):
    bob = person('bob', permitted=False)
    token = library.token  # Bob's own session cannot read /api/me; the refusal comes first.
    for url in (f'/api/documents/{library.prd.id}/status', f'/artifacts/{library.prd.id}/metadata'):
        response = bob.post(url, data=json.dumps({'projects': [ONE, TWO]}), content_type='application/json',
                            headers={'X-CSRFToken': token})
        assert response.status_code == 403
    assert bob.get(f'/api/documents/{library.prd.id}/status').status_code == 403
    assert (fresh(library.prd).projects, history(library.prd)) == ([ONE], [])


def test_the_status_route_still_needs_a_status_without_projects_or_a_prd(library):
    response = library_set(library, library.prd, {})
    assert response.status_code == 400
    assert 'status (a string) is required' in response.json()['error']

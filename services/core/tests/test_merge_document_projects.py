"""
Shared Library REQ-04: a merge names the projects of the documents it adds,
in ``documentProjects``, and ``POST /artifacts/register`` refuses a new
specification of a shared PRD.

The library is one repository with a name of its own, which no project
carries (the brief's rule 6). With one library repository every registered
project is connected to it (REQ-01). PRD P is shared by ONE and TWO; PRD Q
belongs to ONE alone.
"""

from __future__ import annotations

import json

import pytest

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactProjectsChange
from library import document_projects
from library import merge as library_merge
from tests.test_document_projects_write import (  # noqa: F401 - projects_registry is a fixture
    GHOST, ONE, THREE, TWO, import_repo, projects_registry, set_record,
)
from tests.test_library_access_support import AGENT, issue, register, write_incoming
from tests.test_library_app_support import csrf, git, lib, merge, person  # noqa: F401 - lib is a fixture

REPO = 'millpond-shelf'   # the library repository; no project has its name
BRIEF = 'Build Brief'
NEW_PRD = 'strategy/n/PRD.md'
SPEC_A = 'strategy/n/features/a.md'
SPEC_B = 'strategy/n/features/b.md'
SPEC_P = 'strategy/p/features/new.md'
SPEC_Q = 'strategy/q/features/new.md'
NOTE = 'strategy/n/note.md'
OLD = 'strategy/notes/old.md'


@pytest.fixture
def shelf(lib, projects_registry):  # noqa: F811
    """PRD P of ONE and TWO, PRD Q of ONE, and a person who may merge."""
    import_repo(lib, REPO, {'p/PRD.md': b'# PRD P\n', 'q/PRD.md': b'# PRD Q\n', 'notes/old.md': b'# Old\n'})
    lib.p = set_record(record('strategy/p/PRD.md'), document_type_id=PRD_TYPE, projects=[ONE, TWO])
    lib.q = set_record(record('strategy/q/PRD.md'), document_type_id=PRD_TYPE, projects=[ONE])
    lib.tree = lib.work / REPO
    lib.main = lib.root / 'git' / REPO
    lib.client = person('alice')
    lib.token = csrf(lib.client)
    return lib


def record(path: str) -> Artifact | None:
    return Artifact.objects.select_related('governing_prd').filter(file=f'git/{REPO}/{path}').first()


def add(env, path: str, content: bytes = b'# Spec\n') -> None:
    (env.tree / path).parent.mkdir(parents=True, exist_ok=True)
    (env.tree / path).write_bytes(content)


def head(env) -> str:
    return git(env.main, 'rev-parse', 'main')


def call(env, types: dict, prds: dict | None = None, projects: dict | None = None):
    body = {'repo': REPO, 'documentTypes': types}
    if prds is not None:
        body['governingPrds'] = prds
    if projects is not None:
        body['documentProjects'] = projects
    return merge(env.client, body, token=env.token)


def history(path: str) -> list:
    return [(row.previous_projects, row.new_projects, row.actor)
            for row in ArtifactProjectsChange.objects.filter(artifact=record(path)).order_by('id')]


def answer(path: str) -> tuple:
    return document_projects.of(record(path)).names


TOGETHER = {NEW_PRD: PRD_TYPE, SPEC_A: FEATURE_TYPE, SPEC_B: FEATURE_TYPE}


def new_prd_with_two_specs(env) -> None:
    for path in TOGETHER:
        add(env, path)


# ------------------------------------------------------------ the acceptance

def test_a_merge_adds_a_prd_of_both_projects_and_one_specification_for_each(shelf):
    new_prd_with_two_specs(shelf)

    response = call(shelf, TOGETHER, {SPEC_A: NEW_PRD, SPEC_B: NEW_PRD},
                    {NEW_PRD: [ONE, TWO], SPEC_A: [ONE], SPEC_B: [TWO]})

    assert response.status_code == 200, response.content
    assert (response.json()['result'], response.json()['failed']) == ('merged', [])
    assert (record(NEW_PRD).projects, record(SPEC_A).projects, record(SPEC_B).projects) == ([ONE, TWO], [ONE], [TWO])
    assert (answer(NEW_PRD), answer(SPEC_A), answer(SPEC_B)) == ((ONE, TWO), (ONE,), (TWO,))
    assert history(NEW_PRD) == [([], [ONE, TWO], 'alice')]
    assert history(SPEC_A) == [([], [ONE], 'alice')]
    assert history(SPEC_B) == [([], [TWO], 'alice')]


def test_the_same_merge_with_a_specification_without_a_project_is_refused_and_main_is_unchanged(shelf):
    new_prd_with_two_specs(shelf)
    main_before, count = head(shelf), Artifact.objects.count()

    response = call(shelf, TOGETHER, {SPEC_A: NEW_PRD, SPEC_B: NEW_PRD}, {NEW_PRD: [ONE, TWO], SPEC_A: [ONE]})

    assert response.status_code == 400
    body = response.json()
    assert body['paths'] == [SPEC_B]
    assert 'missing in documentProjects' in body['error']
    assert ONE in body['error'] and TWO in body['error']
    assert head(shelf) == main_before
    assert Artifact.objects.count() == count
    assert git(shelf.tree, 'diff', '--cached', '--name-only') == ''


def test_a_specification_of_an_existing_shared_prd_names_one_of_its_projects(shelf):
    add(shelf, SPEC_P)
    response = call(shelf, {SPEC_P: FEATURE_TYPE}, {SPEC_P: str(shelf.p.id)}, {SPEC_P: [TWO]})

    assert response.status_code == 200, response.content
    assert record(SPEC_P).projects == [TWO]
    assert answer(SPEC_P) == (TWO,)


# ------------------------------------------------------------ the refusals

REFUSALS = {
    'no project under a shared PRD': (
        {SPEC_P: FEATURE_TYPE}, {SPEC_P: 'strategy/p/PRD.md'}, {}, SPEC_P,
        ['missing in documentProjects', ONE, TWO]),
    'a project the shared PRD does not have': (
        {SPEC_P: FEATURE_TYPE}, {SPEC_P: 'strategy/p/PRD.md'}, {SPEC_P: [THREE]}, SPEC_P, [THREE, ONE, TWO]),
    'a project a PRD of one project does not have': (
        {SPEC_Q: FEATURE_TYPE}, {SPEC_Q: 'strategy/q/PRD.md'}, {SPEC_Q: [TWO]}, SPEC_Q, [TWO, ONE]),
    'more than one project': (
        {SPEC_P: FEATURE_TYPE}, {SPEC_P: 'strategy/p/PRD.md'}, {SPEC_P: [ONE, TWO]}, SPEC_P,
        [library_merge.ONE_PROJECT_ONLY]),
    'an unknown project': (
        {NEW_PRD: PRD_TYPE}, None, {NEW_PRD: [ONE, GHOST]}, NEW_PRD, [GHOST]),
    'a path the call does not type': (
        {}, None, {NOTE: [ONE]}, NOTE, [library_merge.PROJECTS_ONLY_FOR_NEW]),
    'a path typed neither a PRD nor a specification': (
        {NOTE: BRIEF}, None, {NOTE: [ONE]}, NOTE, [library_merge.PROJECTS_ONLY_FOR_NEW]),
}


@pytest.mark.parametrize('case', REFUSALS)
def test_each_refusal_is_400_with_the_paths_and_main_is_unchanged(shelf, case):
    types, prds, projects, path, words = REFUSALS[case]
    for added in (NEW_PRD, SPEC_P, SPEC_Q, NOTE):
        add(shelf, added)
    main_before, count, rows = head(shelf), Artifact.objects.count(), ArtifactProjectsChange.objects.count()

    response = call(shelf, types, prds, projects)

    assert response.status_code == 400, response.content
    body = response.json()
    assert body['paths'] == [path]
    for word in words:
        assert word in body['error']
    assert head(shelf) == main_before
    assert (Artifact.objects.count(), ArtifactProjectsChange.objects.count()) == (count, rows)
    assert git(shelf.tree, 'diff', '--cached', '--name-only') == ''


@pytest.mark.parametrize('value', [['a'], {SPEC_P: ONE}, {SPEC_P: []}, {SPEC_P: [ONE, ONE]}, {SPEC_P: ['']},
                                   {SPEC_P: [3]}])
def test_a_malformed_document_projects_is_refused_400(shelf, value):
    add(shelf, SPEC_P)
    main_before = head(shelf)
    response = call(shelf, {SPEC_P: FEATURE_TYPE}, {SPEC_P: 'strategy/p/PRD.md'}, value)
    assert response.status_code == 400
    assert 'documentProjects' in response.json()['error']
    assert head(shelf) == main_before


# ------------------------------------------------------ the change in between

def change_meanwhile(monkeypatch, prd: Artifact, projects: list[str]) -> None:
    """The PRD's projects change after the check and before the record."""
    catch_up = library_merge._catch_up

    def changed(*args, **kwargs):
        Artifact.objects.filter(pk=prd.pk).update(projects=projects)
        return catch_up(*args, **kwargs)

    monkeypatch.setattr(library_merge, '_catch_up', changed)


def test_a_prd_that_loses_the_project_in_between_leaves_the_specification_without_one(shelf, monkeypatch):
    add(shelf, SPEC_P)
    change_meanwhile(monkeypatch, shelf.p, [ONE])

    response = call(shelf, {SPEC_P: FEATURE_TYPE}, {SPEC_P: 'strategy/p/PRD.md'}, {SPEC_P: [TWO]})

    assert response.status_code == 200, response.content
    body = response.json()
    assert (body['result'], body['coreNotified']) == ('merged', 'yes')
    [failure] = body['failed']
    assert failure['path'] == SPEC_P
    assert 'without a project' in failure['reason'] and TWO in failure['reason']
    spec = record(SPEC_P)
    assert (spec.document_type_id, spec.governing_prd_id, spec.projects) == (FEATURE_TYPE, shelf.p.id, [])
    assert history(SPEC_P) == []


def test_a_prd_of_one_project_that_becomes_shared_in_between_fails_a_specification_without_an_entry(
        shelf, monkeypatch):
    add(shelf, SPEC_Q)
    change_meanwhile(monkeypatch, shelf.q, [ONE, TWO])

    response = call(shelf, {SPEC_Q: FEATURE_TYPE}, {SPEC_Q: 'strategy/q/PRD.md'})

    assert response.status_code == 200, response.content
    [failure] = response.json()['failed']
    assert failure['path'] == SPEC_Q
    assert ONE in failure['reason'] and TWO in failure['reason']
    assert record(SPEC_Q).projects == []
    assert document_projects.of(record(SPEC_Q)).missing


# ----------------------------------------------------------- what stays as it was

def test_a_merge_without_the_key_works_as_today(shelf):
    add(shelf, SPEC_Q)
    add(shelf, NEW_PRD)
    response = call(shelf, {SPEC_Q: FEATURE_TYPE, NEW_PRD: PRD_TYPE}, {SPEC_Q: 'strategy/q/PRD.md'})

    assert response.status_code == 200, response.content
    assert response.json()['failed'] == []
    assert (record(SPEC_Q).projects, record(NEW_PRD).projects) == ([], [])
    assert record(SPEC_Q).governing_prd_id == shelf.q.id
    assert answer(SPEC_Q) == (ONE,)
    assert ArtifactProjectsChange.objects.count() == 0


def test_a_specification_of_a_prd_of_one_project_that_names_it_stores_nothing(shelf):
    add(shelf, SPEC_Q)
    response = call(shelf, {SPEC_Q: FEATURE_TYPE}, {SPEC_Q: 'strategy/q/PRD.md'}, {SPEC_Q: [ONE]})

    assert response.status_code == 200, response.content
    assert response.json()['failed'] == []
    assert record(SPEC_Q).projects == []
    assert history(SPEC_Q) == []


def test_an_entry_for_a_path_that_has_a_record_changes_nothing_and_is_named_in_failed(shelf):
    (shelf.tree / OLD).unlink()
    assert call(shelf, {}).json()['result'] == 'merged'
    set_record(record(OLD), document_type_id=PRD_TYPE)
    add(shelf, OLD, b'# Old, back\n')

    response = call(shelf, {OLD: PRD_TYPE}, None, {OLD: [TWO]})

    assert response.status_code == 200, response.content
    assert response.json()['failed'] == [{'path': OLD, 'reason': library_merge.KEPT_PROJECTS}]
    assert record(OLD).projects == []
    assert history(OLD) == []


# ------------------------------------------------------------ the other door

def test_the_registration_refuses_a_specification_of_a_shared_prd_and_keeps_the_file(shelf):
    issued = issue(AGENT)
    incoming = write_incoming(shelf, AGENT, 'spec.md', b'# Mine\n')
    count = Artifact.objects.count()

    response = register(issued.token, incoming, documentType=FEATURE_TYPE, governingPrd=str(shelf.p.id))

    assert response.status_code == 400
    error = json.loads(response.content)['error']
    assert ONE in error and TWO in error and 'merge into the library' in error
    assert Artifact.objects.count() == count
    assert (shelf.root / incoming).read_bytes() == b'# Mine\n'
    # A PRD of one project is as before.
    assert register(issued.token, incoming, documentType=FEATURE_TYPE, governingPrd=str(shelf.q.id)).status_code == 201

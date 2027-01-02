"""
Shared Library REQ-14 — the building agent gets the specification in its
own repository.

An install has one library and two projects. Both projects are connected to
that one library repository, whose name is neither project's (brief trap 6:
a library named after a project would prove nothing about the rule). A PRD
of the library governs both projects, and each project has a specification
of its own under it.

An agent of the second project asks the real librarian, over the real
request stream, for a specification by its id alone. The file lands in the
second project's working tree, and the first project's directory is left
byte for byte as it was. The librarian compares no projects
(``librarian/delivery.py`` gains nothing), so a specification of the first
project is delivered to the second project in the same way.

The registry is the ``two_projects`` fixture of the neighbouring tests
(brief trap 7). The library is made by ``manage.py library_import``, and the
consumer is the same one ``manage.py run_librarian`` starts
(``tests/librarian_support.py``).
"""

from __future__ import annotations

import io
from pathlib import Path
from types import SimpleNamespace

import pytest
from django.core.management import call_command

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact
from library import document_projects
from librarian.delivery import ACTION_COPIED
from librarian.models import ArtifactDelivery
from librarian.responses import STATUS_DELIVERED
from tests.librarian_support import files_in, make_repo, request_delivery, start_consumer
from tests.test_library_app_support import committed_lib
from tests.test_library_decision_put import SECOND_PROJECT, two_projects
from tests.test_library_work_item import PROJECT

__all__ = ['committed_lib', 'two_projects']

# A name of its own, no project's.
LIBRARY = 'shared-specs'

PRD = b'# Billing\n\nGoverns the billing work of both projects.\n'
FIRST_SPEC = b'# Invoices\n\nThe first project builds the invoices.\n'
SECOND_SPEC = b'# Receipts\n\nThe second project builds the receipts.\n'
FIRST_README = b'# test-project\n'
SECOND_README = b'# second-project\n'


@pytest.fixture
def shared_library(committed_lib, two_projects, settings):
    """One library repository, two registered projects each with a working
    tree under the projects root, and a running librarian.

    ``committed_lib`` rather than ``lib``: the librarian reads the records
    on its own thread and connection, so they must be committed."""
    assert LIBRARY not in (PROJECT, SECOND_PROJECT)
    projects_root = Path(committed_lib.tmp) / 'projects'
    projects_root.mkdir()
    settings.PROJECTS_ROOT = str(projects_root)

    records = _import_library(committed_lib, {
        'prds/billing/PRD.md': PRD,
        'prds/billing/invoices.md': FIRST_SPEC,
        'prds/billing/receipts.md': SECOND_SPEC,
    })
    prd = records['strategy/prds/billing/PRD.md']
    first_spec = records['strategy/prds/billing/invoices.md']
    second_spec = records['strategy/prds/billing/receipts.md']
    Artifact.objects.filter(pk=prd.pk).update(document_type=PRD_TYPE, projects=[PROJECT, SECOND_PROJECT])
    Artifact.objects.filter(pk=first_spec.pk).update(document_type=FEATURE_TYPE, governing_prd=prd,
                                                     projects=[PROJECT])
    Artifact.objects.filter(pk=second_spec.pk).update(document_type=FEATURE_TYPE, governing_prd=prd,
                                                      projects=[SECOND_PROJECT])

    env = SimpleNamespace(projects_root=projects_root, redis=committed_lib.redis, consumers=[])
    first_repo = make_repo(env, PROJECT, {'README.md': FIRST_README})
    second_repo = make_repo(env, SECOND_PROJECT, {'README.md': SECOND_README})
    start_consumer(env, 'librarian-two-projects')
    try:
        yield SimpleNamespace(
            env=env, first_repo=first_repo, second_repo=second_repo,
            first_spec=Artifact.objects.get(pk=first_spec.pk),
            second_spec=Artifact.objects.get(pk=second_spec.pk),
        )
    finally:
        for consumer in env.consumers:
            consumer.stop(timeout=5)


def _import_library(env, files: dict[str, bytes]) -> dict[str, Artifact]:
    """``library_import --repo <LIBRARY> --folder strategy/`` over these
    files, as an operator makes the library. Returns each file's record, by
    its path in the repository."""
    source = Path(env.tmp) / f'source-{LIBRARY}'
    for relative, content in files.items():
        path = source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    call_command('library_import', '--repo', LIBRARY, '--folder', 'strategy/', '--from', str(source),
                 stdout=io.StringIO())
    return {f'strategy/{relative}': Artifact.objects.get(file=f'git/{LIBRARY}/strategy/{relative}')
            for relative in files}


def _snapshot(project_dir: Path) -> dict[str, bytes]:
    """Every file under a project directory, with its bytes."""
    return {p.relative_to(project_dir).as_posix(): p.read_bytes()
            for p in sorted(project_dir.rglob('*')) if p.is_file()}


def _check_the_setup(shared) -> None:
    """The install the requirement speaks of: both projects connected to
    the one library, and each specification of its own project."""
    assert document_projects.connected_projects(LIBRARY) == sorted([PROJECT, SECOND_PROJECT])
    assert document_projects.of(shared.first_spec).names == (PROJECT,)
    assert document_projects.of(shared.second_spec).names == (SECOND_PROJECT,)


def _request_from_the_second_project(shared, spec: Artifact, requested_path: str) -> dict:
    return request_delivery(
        shared.env, artifact_id=spec.id, destination_repo=SECOND_PROJECT,
        requested_path=requested_path, requested_by='backend-agent', task_id='second-project-task',
    )


def test_req14_an_agent_of_the_second_project_gets_its_specification_in_its_own_repository(shared_library):
    shared = shared_library
    _check_the_setup(shared)
    first_before = _snapshot(shared.first_repo.parent)

    response = _request_from_the_second_project(shared, shared.second_spec, 'docs/receipts.md')

    payload = response['payload']
    assert payload['status'] == STATUS_DELIVERED, payload
    assert payload['action'] == ACTION_COPIED
    assert payload['destinationRepo'] == SECOND_PROJECT
    assert payload['artifactId'] == str(shared.second_spec.id)
    assert payload['path'] == 'docs/receipts.md'
    assert (shared.second_repo / payload['path']).read_bytes() == SECOND_SPEC
    assert files_in(shared.second_repo) == ['README.md', 'docs/receipts.md']
    assert _snapshot(shared.first_repo.parent) == first_before
    assert list(ArtifactDelivery.objects.values_list('artifact_id', 'repository', 'path')) == [
        (shared.second_spec.id, SECOND_PROJECT, 'docs/receipts.md')]


def test_req14_the_first_projects_specification_is_delivered_to_the_second_project_too(shared_library):
    """The librarian compares no projects: a specification of the first
    project reaches the second project's repository like any other."""
    shared = shared_library
    _check_the_setup(shared)
    first_before = _snapshot(shared.first_repo.parent)

    response = _request_from_the_second_project(shared, shared.first_spec, 'docs/invoices.md')

    payload = response['payload']
    assert payload['status'] == STATUS_DELIVERED, payload
    assert payload['action'] == ACTION_COPIED
    assert payload['destinationRepo'] == SECOND_PROJECT
    assert payload['artifactId'] == str(shared.first_spec.id)
    assert (shared.second_repo / payload['path']).read_bytes() == FIRST_SPEC
    assert files_in(shared.second_repo) == ['README.md', 'docs/invoices.md']
    assert _snapshot(shared.first_repo.parent) == first_before
    assert list(ArtifactDelivery.objects.values_list('artifact_id', 'repository', 'path')) == [
        (shared.first_spec.id, SECOND_PROJECT, 'docs/invoices.md')]

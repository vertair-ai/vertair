"""
Shared Library REQ-02 and REQ-03, the stored half: ``document_projects.of``
gives one document for each row of REQ-02's table the projects of that row;
the migration adds the field and its history without writing a row; and an
insert of the older release, which names no ``projects`` column, still
works.

Each library here has a name of its own, so no test passes only because a
repository and a project share a name (the brief's rule 6). The rows that
ask for "the project that the repository is named after" use a repository
named after one registered project, and a second registered project with
another name stands beside it.
"""

from __future__ import annotations

import io
import json
import uuid
from pathlib import Path

import pytest
from django.core.management import call_command
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactProjectsChange, record_projects
from artifacts.readstore import artifact_metadata
from library import document_projects
from library.document_projects import DocumentProjects
from tests.test_library_app_support import committed_lib, lib  # noqa: F401 - fixtures
from workitems import registry

__all__ = ['committed_lib', 'lib']

NAMED = 'atlas-app'       # a project, and the name of the library repository
OTHER = 'borealis-app'    # a second project, of no repository's name
SHELF = 'shelf-library'   # a library repository that no project is named after
BRIEF = 'Build Brief'


@pytest.fixture
def projects(settings, tmp_path):
    """The registry with the two projects, read again as at a restart, and
    the present one restored after the test."""
    path = tmp_path / 'projects-shared-library.json'
    path.write_text(json.dumps({'projects': [
        {'name': NAMED, 'jiraProjectKey': 'AT', 'agents': ['backend-agent']},
        {'name': OTHER, 'jiraProjectKey': 'BO', 'agents': ['backend-agent']},
    ]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def import_repo(env, repo: str, files: dict[str, bytes]) -> None:
    """``library_import --repo <repo> --folder strategy/`` over these files."""
    source = Path(env.tmp) / f'{repo}-source'
    for relative, content in files.items():
        (source / relative).parent.mkdir(parents=True, exist_ok=True)
        (source / relative).write_bytes(content)
    call_command('library_import', '--repo', repo, '--folder', 'strategy/', '--from', str(source),
                 stdout=io.StringIO())


def doc(repo: str, path: str) -> Artifact:
    return Artifact.objects.get(file=f'git/{repo}/strategy/{path}')


def set_record(record: Artifact, **fields) -> Artifact:
    """The stored values as a later writer leaves them. ``apply_metadata``
    does not write ``projects`` in this track, so the row is set directly."""
    Artifact.objects.filter(pk=record.pk).update(**fields)
    return Artifact.objects.select_related('governing_prd').get(pk=record.pk)


FILES = {name: f'# {name}\n'.encode() for name in (
    'one/PRD.md', 'one/spec.md', 'shared/PRD.md', 'shared/with.md', 'shared/without.md', 'shared/gone.md',
    'lone/spec.md', 'notes/brief.md', 'notes/untyped.md',
)}


@pytest.fixture
def library(lib, projects):  # noqa: F811
    """The repository of NAMED's name with a PRD of one project and its
    specification, a shared PRD with three specifications, a specification
    without a PRD, a build brief and an untyped note."""
    import_repo(lib, NAMED, FILES)
    env = lib
    env.one_prd = set_record(doc(NAMED, 'one/PRD.md'), document_type_id=PRD_TYPE)
    env.one_spec = set_record(doc(NAMED, 'one/spec.md'), document_type_id=FEATURE_TYPE, governing_prd=env.one_prd)
    env.shared = set_record(doc(NAMED, 'shared/PRD.md'), document_type_id=PRD_TYPE, projects=[OTHER, NAMED])
    env.with_project = set_record(doc(NAMED, 'shared/with.md'), document_type_id=FEATURE_TYPE,
                                  governing_prd=env.shared, projects=[NAMED])
    env.without = set_record(doc(NAMED, 'shared/without.md'), document_type_id=FEATURE_TYPE, governing_prd=env.shared)
    env.lone = set_record(doc(NAMED, 'lone/spec.md'), document_type_id=FEATURE_TYPE)
    env.brief = set_record(doc(NAMED, 'notes/brief.md'), document_type_id=BRIEF)
    env.untyped = doc(NAMED, 'notes/untyped.md')
    return env


# ------------------------------------------------------------ REQ-02's table

def test_req02_a_document_outside_every_library_repository_has_no_project(library):
    for path in ('artifacts/3f/upload.md', 'git/no-such-library/strategy/PRD.md'):
        record = Artifact.objects.create(file=path, original_filename='PRD.md', uploaded_by='curator',
                                         document_type_id=PRD_TYPE, projects=[NAMED])
        assert document_projects.of(record) == DocumentProjects((), False, ())


def test_req02_a_prd_with_stored_projects_has_them_in_their_order(library):
    assert document_projects.of(library.shared) == DocumentProjects((OTHER, NAMED), False, ())


def test_req02_a_prd_without_stored_projects_has_the_project_the_repository_is_named_after(library):
    assert document_projects.of(library.one_prd) == DocumentProjects((NAMED,), False, ())


def test_req02_a_specification_without_a_prd_has_the_project_the_repository_is_named_after(library):
    assert document_projects.of(library.lone) == DocumentProjects((NAMED,), False, ())


def test_req02_a_specification_of_a_prd_of_one_project_has_that_project(library):
    prd = set_record(library.one_prd, projects=[OTHER])
    spec = Artifact.objects.select_related('governing_prd').get(pk=library.one_spec.pk)
    assert document_projects.of(spec) == DocumentProjects((OTHER,), False, ())
    assert document_projects.of(spec, prd) == DocumentProjects((OTHER,), False, ())


def test_req02_a_specification_of_a_prd_without_stored_projects_has_the_prds_project(library):
    assert document_projects.of(library.one_spec) == DocumentProjects((NAMED,), False, ())


def test_req02_a_specification_of_a_shared_prd_with_a_stored_project_the_prd_has_has_it(library):
    assert document_projects.of(library.with_project) == DocumentProjects((NAMED,), False, (OTHER, NAMED))


def test_req02_a_specification_of_a_shared_prd_without_a_stored_project_is_missing_its_project(library):
    assert document_projects.of(library.without) == DocumentProjects((), True, (OTHER, NAMED))


def test_req02_any_other_document_has_no_project(library):
    assert document_projects.of(library.brief) == DocumentProjects((), False, ())
    assert document_projects.of(library.untyped) == DocumentProjects((), False, ())
    stored = set_record(library.brief, projects=[NAMED])
    assert document_projects.of(stored) == DocumentProjects((), False, ())


# ------------------------------------------------------- the edges of REQ-02

def test_req02_a_stored_project_that_the_shared_prd_no_longer_has_is_missing(library):
    gone = set_record(doc(NAMED, 'shared/gone.md'), document_type_id=FEATURE_TYPE, governing_prd=library.shared,
                      projects=['retired-app'])
    assert document_projects.of(gone) == DocumentProjects((), True, (OTHER, NAMED))


def test_req03_an_older_value_under_a_prd_of_one_project_is_not_read(library):
    """The specification keeps ``[OTHER]`` after its PRD went back to one
    project; the answer is the PRD's project, and nothing clears the value."""
    spec = set_record(library.one_spec, projects=[OTHER])
    assert document_projects.of(spec) == DocumentProjects((NAMED,), False, ())
    assert Artifact.objects.get(pk=spec.pk).projects == [OTHER]


def test_req02_a_prd_in_another_repository_counts_as_no_prd(library):
    """The PRD of SHELF governs a specification of NAMED's repository: the
    specification has the project its own repository is named after, not the
    PRD's stored projects."""
    foreign = Artifact.objects.create(file=f'git/{SHELF}/strategy/PRD.md', original_filename='PRD.md',
                                      uploaded_by='curator', document_type_id=PRD_TYPE, projects=[OTHER])
    spec = set_record(library.lone, governing_prd=foreign)
    assert document_projects.of(spec) == DocumentProjects((NAMED,), False, ())
    assert document_projects.of(spec, foreign) == DocumentProjects((NAMED,), False, ())


def test_req02_a_repository_that_no_project_is_named_after_gives_no_project_without_a_stored_one(lib, projects):  # noqa: F811
    import_repo(lib, SHELF, {'x/PRD.md': b'# X\n', 'x/spec.md': b'# S\n'})
    prd = set_record(doc(SHELF, 'x/PRD.md'), document_type_id=PRD_TYPE)
    spec = set_record(doc(SHELF, 'x/spec.md'), document_type_id=FEATURE_TYPE, governing_prd=prd)
    assert document_projects.of(prd) == DocumentProjects((), False, ())
    assert document_projects.of(spec) == DocumentProjects((), False, ())
    stored = set_record(prd, projects=[OTHER])
    assert document_projects.of(stored) == DocumentProjects((OTHER,), False, ())


def test_req02_a_reader_of_many_records_costs_no_query_per_document(library):
    records = list(Artifact.objects.select_related('governing_prd').filter(file__startswith=f'git/{NAMED}/'))
    registry.get_project_names()
    with CaptureQueriesContext(connection) as queries:
        answers = {r.path.rsplit('/strategy/', 1)[1]: document_projects.of(r) for r in records}
    assert len(queries) == 0
    assert answers['shared/without.md'].missing


def test_req02_is_connected_and_connected_projects_follow_the_repository_of_each_project(library):
    assert document_projects.is_connected(NAMED, NAMED)
    assert not document_projects.is_connected('unregistered-app', NAMED)
    assert not document_projects.is_connected(NAMED, SHELF)
    assert NAMED in document_projects.connected_projects(NAMED)
    assert document_projects.connected_projects(NAMED) == sorted(document_projects.connected_projects(NAMED))
    assert document_projects.connected_projects(SHELF) == []


def test_on_main_is_true_for_a_file_on_main_and_false_otherwise(library):
    assert document_projects.on_main(library.one_prd)
    elsewhere = Artifact.objects.create(file=f'git/{NAMED}/strategy/not-on-main.md', original_filename='x.md',
                                        uploaded_by='curator')
    assert not document_projects.on_main(elsewhere)
    upload = Artifact.objects.create(file='artifacts/3f/upload.md', original_filename='x.md', uploaded_by='curator')
    assert not document_projects.on_main(upload)


# --------------------------------------------------------------- the record

def test_req03_the_history_row_and_the_metadata_read(library):
    now = timezone.now()
    record_projects(library.shared, previous=[], new=[OTHER, NAMED], actor='alice', changed_at=now)
    metadata = artifact_metadata(Artifact.objects.get(pk=library.shared.pk))
    assert metadata['projects'] == [OTHER, NAMED]
    assert metadata['projectsHistory'] == [
        {'previous': [], 'new': [OTHER, NAMED], 'actor': 'alice', 'changedAt': now.isoformat()},
    ]
    assert artifact_metadata(library.one_prd)['projects'] == []
    assert artifact_metadata(library.one_prd)['projectsHistory'] == []


def test_req03_the_migration_on_a_database_with_records_writes_no_row(committed_lib):  # noqa: F811
    """0009 run on a database at 0008 that holds typed records."""
    before, after = [('artifacts', '0008_chat_read_scope')], [('artifacts', '0009_document_projects')]
    try:
        old = MigrationExecutor(connection)
        old.migrate(before)
        old_artifact = old.loader.project_state(before).apps.get_model('artifacts', 'Artifact')
        assert 'projects' not in {f.name for f in old_artifact._meta.get_fields()}
        for path, name in (('a.md', PRD_TYPE), ('b.md', FEATURE_TYPE), ('c.md', None)):
            old_artifact.objects.create(file=f'git/{SHELF}/{path}', original_filename=path, uploaded_by='curator',
                                        document_type_id=name)
        columns = ('id', 'file', 'document_type', 'status', 'governing_prd', 'updated_at')
        rows = sorted(old_artifact.objects.values_list(*columns))

        MigrationExecutor(connection).migrate(after)

        assert sorted(Artifact.objects.values_list(*columns)) == rows
        assert set(tuple(p) for p in Artifact.objects.values_list('projects', flat=True)) == {()}
        assert not ArtifactProjectsChange.objects.exists()
    finally:
        # Every app, not only artifacts: the way back also took the migrations of other apps that need 0009.
        last = MigrationExecutor(connection)
        last.migrate(last.loader.graph.leaf_nodes())


def test_req03_an_insert_without_the_new_column_as_the_older_release_does_it(library):
    record_id = uuid.uuid4()
    now = timezone.now()
    with connection.cursor() as cursor:
        cursor.execute(
            'INSERT INTO artifact (id, path, original_filename, uploaded_by, created_at, updated_at) '
            'VALUES (%s, %s, %s, %s, %s, %s)',
            [str(record_id), f'git/{NAMED}/strategy/older.md', 'older.md', 'curator', now, now],
        )
    record = Artifact.objects.get(pk=record_id)
    assert record.projects == []
    assert document_projects.of(record) == DocumentProjects((), False, ())

"""
Documents by Status REQ-01, REQ-02 and REQ-03: ``manage.py
fill_document_status --project <name> [--apply]`` lists each specification
of the project with an empty status, with the status its header names or the
reason why it stays empty, and with ``--apply`` writes those statuses through
``artifacts.header_fill`` as the actor ``status-fill``. The library
repository is real and its files are read from ``main``.

The records are typed with a direct update, as in ``test_features_list``, so
that they start with an empty status (REQ-04 gives Draft to a record that
Core creates or retypes, which is not what these tests are about).

Shared Library, at the end of this file: two connected projects share one
library, whose name is its own (the brief's rule 6), with the registry
fixture of ``test_document_projects.py``.
"""

from __future__ import annotations

import io
import uuid

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.utils import timezone

from artifacts import header_fill
from artifacts.events import ARTIFACT_EVENT_STREAM
from artifacts.models import (
    CALLER_AGENT, CALLER_PERSON, FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactStatusChange, ArtifactSupersession,
    MetadataRefused, apply_metadata,
)
from library import build_brief, features, gitrepo
from library.management.commands import fill_document_status as fill
from tests.test_document_projects import NAMED, OTHER, SHELF, projects  # noqa: F401 - projects is a fixture
from tests.test_features_list import FOLDER, shelf_typed, story, typed
from tests.test_library_app_support import lib
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from workitems.models import OutboxEvent, WorkItem

__all__ = ['lib', 'projects']


def spec(name: str) -> str:
    """A specification's path below the import folder."""
    return f'prds/ui/features/{name}.md'


def label(path: str) -> str:
    return f'{PROJECT}/{FOLDER}/{path}'


def head(status_row: str) -> bytes:
    return (f'# A specification\n\n| Field | Value |\n| --- | --- |\n{status_row}\n\n## 1. Purpose\n\nText.\n'
            ).encode()


FILES = {
    spec('wip'): head('| Status | WIP |'),
    spec('draft'): head('| Document status | Draft |'),
    spec('approved'): head('| Status | **Approved** (December 24, 2026) |'),
    spec('locked'): head('| Document status | Locked; approved by the product owner |'),
    spec('lower'): head('| Status | approved |'),
    spec('line'): b'# A specification\n\nStatus: Locked\n\n## 1. Purpose\n',
    spec('empty-row'): head('| Status |  |'),
    spec('marks-only'): head('| Status | ** -- ** |'),
    spec('below'): b'# A specification\n\n## 1. Purpose\n\n| Status | Approved |\n| --- | --- |\n',
    spec('two-words'): (b'# A specification\n\n| Status | Approved |\n| --- | --- |\n\n'
                        b'Document status: Locked\n\n## 1. Purpose\n'),
    spec('same-word'): (b'# A specification\n\n| Status | Approved (today) |\n| --- | --- |\n\n'
                        b'Document status: approved.\n\n## 1. Purpose\n'),
    spec('other'): head('| Status | Superseded |'),
    spec('has-status'): head('| Status | Locked |'),
    spec('replaced'): head('| Status | Approved |'),
    spec('successor'): head('| Status | Draft |'),
    spec('started'): head('| Status | Approved |'),
    spec('proposed-story'): head('| Status | Approved |'),
    'prds/ui/PRD.md': head('| Status | Locked |'),
    'loose/features/outside.md': head('| Status | Approved |'),
    'guides/guide.md': head('| Status | Approved |'),
}
UNREADABLE_PATH = spec('gone')


@pytest.fixture
def library(lib):
    import_into(lib, PROJECT, FILES, folder=FOLDER)
    records = {}
    for path in FILES:
        if path == 'guides/guide.md':
            continue
        records[path] = typed(path, PRD_TYPE if path.endswith('PRD.md') else FEATURE_TYPE)
    records[spec('has-status')] = typed(spec('has-status'), FEATURE_TYPE, status='WIP')
    ArtifactSupersession.objects.create(superseding=records[spec('successor')],
                                        superseded=records[spec('replaced')], actor='tester')
    story(records[spec('started')], 'in-progress')
    story(records[spec('proposed-story')], 'proposed')
    # A record whose file is not on main.
    gone = Artifact.objects.create(
        id=uuid.uuid4(), created_at=timezone.now(), updated_at=timezone.now(),
        file=f'git/{PROJECT}/{FOLDER}/{UNREADABLE_PATH}', original_filename='gone.md', uploaded_by='tester',
        document_type_id=FEATURE_TYPE, source='git', latest_commit=records[spec('wip')].latest_commit,
    )
    records[UNREADABLE_PATH] = gone
    return records


def run(*args, project: str = PROJECT) -> list[str]:
    out = io.StringIO()
    call_command('fill_document_status', '--project', project, *args, stdout=out)
    return out.getvalue().splitlines()


def line_for(lines: list[str], path: str) -> str:
    found = [line for line in lines if line.startswith(f'{label(path)}: ')]
    assert len(found) == 1, lines
    return found[0]


def state() -> tuple:
    """The status fields, the status history and the artifact event stream."""
    return (sorted((str(a.id), a.status) for a in Artifact.objects.all()),
            list(ArtifactStatusChange.objects.values_list('id', flat=True)),
            OutboxEvent.objects.filter(stream=ARTIFACT_EVENT_STREAM).count())


EXPECTED = {
    spec('wip'): 'gets WIP',
    spec('draft'): 'gets Draft',
    spec('approved'): 'gets Ready for Audit',
    spec('locked'): 'gets Audited',
    spec('lower'): 'gets Ready for Audit',
    spec('line'): 'gets Audited',
    spec('empty-row'): f'stays empty: {fill.NO_STATUS}',
    spec('marks-only'): f'stays empty: {fill.NO_STATUS}',
    spec('below'): f'stays empty: {fill.NO_STATUS}',
    spec('two-words'): f'stays empty: {fill.SEVERAL}',
    spec('same-word'): 'gets Ready for Audit',
    spec('other'): 'stays empty: Its header says "Superseded".',
    spec('replaced'): f'stays empty: {fill.REPLACED}',
    spec('successor'): 'gets Draft',
    spec('started'): f'stays empty: {fill.STARTED}',
    spec('proposed-story'): 'gets Ready for Audit',
    'prds/ui/PRD.md': 'gets Audited',
    'loose/features/outside.md': f'stays empty: {fill.NOT_UNDER_PRDS}',
    UNREADABLE_PATH: f'stays empty: {fill.UNREADABLE}',
}


# ----------------------------------------------------------------- REQ-01

def test_req01_a_dry_run_lists_each_empty_specification_once_in_path_order_and_writes_nothing(library):
    before = state()

    lines = run()

    assert lines[0] == fill.FIRST_LINE
    for path, result in EXPECTED.items():
        assert line_for(lines, path) == f'{label(path)}: {result}'
    listed = [line.split(': ', 1)[0] for line in lines[1:] if line.startswith(f'{PROJECT}/')]
    assert listed == sorted(listed) and len(listed) == len(EXPECTED)
    # A specification with a status and a document without a specification type are not listed.
    assert not [line for line in lines if label(spec('has-status')) in line or 'guide.md' in line]
    assert lines[-7:-1] == [
        'would get Draft: 2', 'would get WIP: 1', 'would get Ready for Audit: 4', 'would get Audited: 3',
        'stays empty: 9', 'already has a status: 1',
    ]
    assert lines[-1].startswith('dry run: nothing was written')
    assert state() == before


def test_req01_an_unknown_project_is_an_error_that_names_it_and_writes_nothing(library):
    before = state()
    with pytest.raises(CommandError, match='no-such-project'):
        run(project='no-such-project')
    assert state() == before


# ----------------------------------------------------------------- REQ-02

@pytest.mark.parametrize('value, word', [
    ('WIP', 'WIP'), ('**Approved**', 'Approved'), ('Approved (December 24, 2026)', 'Approved'),
    ('Locked; approved by the product owner', 'Locked'), ('`draft`.', 'draft'), ('', None), ('** -- **', None),
])
def test_req02_the_header_word(value, word):
    assert fill.header_word(value) == word


def test_req02_the_header_statuses_are_read_before_the_first_second_level_heading_only():
    text = ('# Title\n\n| Field | Value |\n| --- | --- |\n| Status | **Approved** |\n| Owner | x |\n\n'
            '- Document status: WIP\n\n## 1. Body\n\nStatus: Locked\n')
    assert build_brief.header_statuses(text) == ['Approved', 'WIP']
    assert fill.decide_text(text) == (None, fill.SEVERAL)
    assert fill.decide_text(None) == (None, fill.UNREADABLE)


def test_req02_a_git_error_ends_the_command_and_a_missing_file_does_not(library, monkeypatch):
    real = features.read_main

    def failing(repo, paths):
        class Failed:
            returncode = 128
            stdout = b''
        monkeypatch.setattr(repo._repo, 'git', lambda *a, **k: Failed())
        return real(repo, paths)

    monkeypatch.setattr(features, 'read_main', failing)
    with pytest.raises(CommandError, match='git failed'):
        run()


# ----------------------------------------------------------------- REQ-03

def test_req03_a_confirmed_run_writes_each_status_once_with_the_actor_status_fill(library):
    items = WorkItem.all_objects.count()
    delivered = typed(spec('has-status'), FEATURE_TYPE, status='Delivered')

    lines = run('--apply')

    assert lines[0] == fill.FIRST_LINE
    for path, result in EXPECTED.items():
        assert line_for(lines, path) == f'{label(path)}: {result.replace("gets", "set to")}'
    for path, status in ((spec('wip'), 'WIP'), (spec('draft'), 'Draft'), (spec('approved'), 'Ready for Audit'),
                         (spec('locked'), 'Audited'), ('prds/ui/PRD.md', 'Audited')):
        record = Artifact.objects.get(pk=library[path].pk)
        assert record.status == status
        rows = list(ArtifactStatusChange.objects.filter(artifact=record).values_list(
            'previous_status', 'new_status', 'actor'))
        assert rows == [(None, status, header_fill.ACTOR)]
    for path in (spec('replaced'), spec('started'), spec('other'), UNREADABLE_PATH):
        assert Artifact.objects.get(pk=library[path].pk).status is None
    assert Artifact.objects.get(pk=delivered.pk).status == 'Delivered'
    assert WorkItem.all_objects.count() == items

    rows, events = ArtifactStatusChange.objects.count(), OutboxEvent.objects.filter(
        stream=ARTIFACT_EVENT_STREAM).count()
    again = run('--apply')
    assert ArtifactStatusChange.objects.count() == rows
    assert OutboxEvent.objects.filter(stream=ARTIFACT_EVENT_STREAM).count() == events
    assert not [line for line in again if 'set to' in line and line.startswith(PROJECT)]


def _changed_by(library, fact: str):
    record = library[spec('wip')]
    commit = record.latest_commit
    if fact == 'type':
        Artifact.objects.filter(pk=record.pk).update(document_type_id='Build Brief')
    elif fact == 'status':
        Artifact.objects.filter(pk=record.pk).update(status='Draft')
    elif fact == 'replaced':
        ArtifactSupersession.objects.create(superseding=library[spec('draft')], superseded=record, actor='tester')
    elif fact == 'commit':
        Artifact.objects.filter(pk=record.pk).update(latest_commit='0' * 40)
    elif fact == 'story':
        story(record, 'in-progress')
    return record, commit


@pytest.mark.parametrize('fact', ['type', 'status', 'replaced', 'commit', 'story'])
def test_req03_each_checked_fact_changed_between_the_read_and_the_write_leaves_the_document(library, fact):
    record, commit = _changed_by(library, fact)
    before = Artifact.objects.get(pk=record.pk).status
    rows = ArtifactStatusChange.objects.filter(artifact_id=record.pk).count()

    outcome = header_fill.set_from_header(record.pk, 'WIP', commit=commit)

    assert outcome == header_fill.Outcome(False, header_fill.CHANGED)
    assert Artifact.objects.get(pk=record.pk).status == before
    assert ArtifactStatusChange.objects.filter(artifact_id=record.pk).count() == rows


def test_req03_a_change_during_the_run_is_reported_on_its_line(library, monkeypatch):
    real = features.read_main
    target = library[spec('wip')]

    def read_then_change(repo, paths):
        texts = real(repo, paths)
        Artifact.objects.filter(pk=target.pk).update(latest_commit='f' * 40)
        return texts

    monkeypatch.setattr(features, 'read_main', read_then_change)
    lines = run('--apply')
    assert line_for(lines, spec('wip')) == f'{label(spec("wip"))}: stays empty: {header_fill.CHANGED}'
    assert Artifact.objects.get(pk=target.pk).status is None


def test_req03_core_s_row_gains_draft_and_wip_and_no_person_or_agent_can_set_audited(library):
    record = library[spec('wip')]
    for caller in (CALLER_PERSON, CALLER_AGENT):
        with pytest.raises(MetadataRefused) as refused:
            apply_metadata(record.pk, actor='someone', caller=caller, status='Audited')
        assert refused.value.http_status == 403
    assert header_fill.set_from_header(record.pk, 'Draft', commit=record.latest_commit).written


# ------------------------------------------------------------ Shared Library

SHELF_FILES = {
    'prds/both/PRD.md': head('| Status | Locked |'),
    'prds/both/features/first.md': head('| Status | WIP |'),
    'prds/both/features/second.md': head('| Status | Approved |'),
    'prds/both/features/loose.md': head('| Status | Draft |'),
    'prds/other/PRD.md': head('| Status | Superseded |'),
}
# In the order of the paths, which is the command's.
SHELF_EXPECTED = {
    'prds/both/PRD.md': 'gets Audited',
    'prds/both/features/first.md': 'gets WIP',
    'prds/both/features/loose.md': 'gets Draft',
    'prds/both/features/second.md': 'gets Ready for Audit',
    'prds/other/PRD.md': 'stays empty: Its header says "Superseded".',
}


def shelf_label(path: str) -> str:
    return f'{SHELF}/{FOLDER}/{path}'


@pytest.fixture
def shelf(lib, projects):  # noqa: F811
    """The one library SHELF, which no project is named after, and the two
    connected projects NAMED and OTHER: a PRD of both with a specification
    of each and one without a project, and a PRD of OTHER alone."""
    import_into(lib, SHELF, SHELF_FILES, folder=FOLDER)
    prd = shelf_typed('prds/both/PRD.md', PRD_TYPE, projects=[NAMED, OTHER])
    shelf_typed('prds/both/features/first.md', FEATURE_TYPE, prd=prd, projects=[NAMED])
    shelf_typed('prds/both/features/second.md', FEATURE_TYPE, prd=prd, projects=[OTHER])
    shelf_typed('prds/both/features/loose.md', FEATURE_TYPE, prd=prd)
    shelf_typed('prds/other/PRD.md', PRD_TYPE, projects=[OTHER])
    Artifact.objects.filter(file__startswith=f'git/{SHELF}/').update(status=None)
    return lib


def test_shared_each_connected_project_lists_each_document_of_the_library_once_and_the_same(shelf):
    before = state()
    named, other = run(project=NAMED), run(project=OTHER)

    assert named == other
    for path, result in SHELF_EXPECTED.items():
        assert line_for_shelf(named, path) == f'{shelf_label(path)}: {result}'
    listed = [line for line in named if line.startswith(f'{SHELF}/')]
    assert len(listed) == len(SHELF_EXPECTED)
    assert named[-7:-1] == [
        'would get Draft: 1', 'would get WIP: 1', 'would get Ready for Audit: 1', 'would get Audited: 1',
        'stays empty: 1', 'already has a status: 0',
    ]
    assert state() == before


def test_shared_a_confirmed_run_of_one_project_fills_the_documents_of_the_other_too(shelf):
    applied = run('--apply', project=NAMED)
    assert [line for line in applied if line.startswith(f'{SHELF}/')] == [
        f'{shelf_label(path)}: {result.replace("gets", "set to")}' for path, result in SHELF_EXPECTED.items()]
    after = state()

    again = run('--apply', project=OTHER)

    assert [line for line in again if line.startswith(f'{SHELF}/')] == [
        f'{shelf_label("prds/other/PRD.md")}: {SHELF_EXPECTED["prds/other/PRD.md"]}']
    assert again[-2:] == ['stays empty: 1', 'already has a status: 4']
    assert state() == after


def test_shared_a_project_that_is_not_connected_gets_the_present_error(shelf):
    """A second library: each project is then connected only to the
    repository of its own name, and neither library has one."""
    # The import command refuses a second library, so it is made here as an older install could have it.
    gitrepo.Repo('second-library').create()
    assert gitrepo.list_repos() == sorted([SHELF, 'second-library'])
    before = state()
    with pytest.raises(CommandError, match=f"'{NAMED}' is not a project with a library repository"):
        run(project=NAMED)
    with pytest.raises(CommandError, match='no-such-project'):
        run(project='no-such-project')
    assert state() == before


def line_for_shelf(lines: list[str], path: str) -> str:
    found = [line for line in lines if line.startswith(f'{shelf_label(path)}: ')]
    assert len(found) == 1, lines
    return found[0]

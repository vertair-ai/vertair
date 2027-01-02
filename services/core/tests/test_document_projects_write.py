"""
Shared Library REQ-03 and REQ-05, the writer: ``apply_metadata`` is the one
function that writes a document's stored projects, with their history and
their event, and it refuses in the order of the brief's table.

The library here is one repository with a name of its own, which no project
carries (the brief's rule 6). With one library repository every registered
project is connected to it (REQ-01), so a PRD without stored projects has
none, and each PRD below starts from a stored list.
"""

from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from django.core.management import call_command
from django.db import transaction

from artifacts.events import ARTIFACT_METADATA_CHANGED
from artifacts.models import (CALLER_PERSON, FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactProjectsChange,
                              MetadataRefused, apply_metadata)
from library import document_projects, gitrepo
from tests.artifacts_support import read_events
from tests.test_library_app_support import committed_lib, lib  # noqa: F401 - fixtures
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from workitems import registry

__all__ = ['committed_lib', 'lib']

ONE = 'alder-app'
TWO = 'birch-app'
THREE = 'cedar-app'
GHOST = 'ghost-app'       # a name the registry does not know
REPO = 'quarry-library'   # the library repository; no project has its name
SHELF = 'second-shelf'    # a second library repository, for "not connected"
BRIEF = 'Build Brief'


@pytest.fixture
def projects_registry(settings, tmp_path):
    """The registry with three projects, read again as at a restart, and the
    present one restored after the test."""
    path = tmp_path / 'projects-document-projects-write.json'
    path.write_text(json.dumps({'projects': [
        {'name': name, 'jiraProjectKey': key, 'agents': ['backend-agent']}
        for name, key in ((ONE, 'AL'), (TWO, 'BI'), (THREE, 'CE'))
    ]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def import_repo(env, repo: str, files: dict[str, bytes]) -> None:
    source = Path(env.tmp) / f'{repo}-source'
    for relative, content in files.items():
        (source / relative).parent.mkdir(parents=True, exist_ok=True)
        (source / relative).write_bytes(content)
    call_command('library_import', '--repo', repo, '--folder', 'strategy/', '--from', str(source),
                 stdout=io.StringIO())


def doc(path: str, repo: str = REPO) -> Artifact:
    return Artifact.objects.get(file=f'git/{repo}/strategy/{path}')


def set_record(record: Artifact, **fields) -> Artifact:
    """A stored state as an earlier release or an earlier call left it."""
    Artifact.objects.filter(pk=record.pk).update(**fields)
    return fresh(record)


def fresh(record: Artifact) -> Artifact:
    return Artifact.objects.select_related('governing_prd').get(pk=record.pk)


def history(record: Artifact) -> list:
    return [(row.previous_projects, row.new_projects, row.actor)
            for row in ArtifactProjectsChange.objects.filter(artifact=record).order_by('id')]


def projects_events(env, since: int = 0) -> list:
    """The ids of the records whose ``artifact.metadata_changed`` event names
    ``projects``, among the events after the first ``since`` on the stream."""
    payloads = [event['payload'] for event in read_events(env)[since:]]
    return [payload['artifactId'] for payload in payloads
            if payload['eventType'] == ARTIFACT_METADATA_CHANGED and 'projects' in payload['changed']]


def answer(record: Artifact) -> tuple:
    return document_projects.of(fresh(record)).names


def refusal(artifact, **call):
    with pytest.raises(MetadataRefused) as caught:
        apply_metadata(artifact.id, actor='alice', **call)
    return caught.value


FILES = {name: f'# {title}\n'.encode() for name, title in (
    ('p/PRD.md', 'PRD P'), ('p/one.md', 'Spec one'), ('p/two.md', 'Spec two'),
    ('q/PRD.md', 'PRD Q'), ('q/spec.md', 'Spec of Q'),
    ('notes/brief.md', 'Brief'),
)}


def _library(env):
    import_repo(env, REPO, FILES)
    env.prd = set_record(doc('p/PRD.md'), document_type_id=PRD_TYPE, projects=[ONE])
    env.one = set_record(doc('p/one.md'), document_type_id=FEATURE_TYPE, governing_prd=env.prd)
    env.two = set_record(doc('p/two.md'), document_type_id=FEATURE_TYPE, governing_prd=env.prd)
    env.other = set_record(doc('q/PRD.md'), document_type_id=PRD_TYPE, projects=[TWO])
    env.q_spec = set_record(doc('q/spec.md'), document_type_id=FEATURE_TYPE, governing_prd=env.other)
    env.brief = set_record(doc('notes/brief.md'), document_type_id=BRIEF)
    return env


@pytest.fixture
def library(lib, projects_registry):  # noqa: F811
    """PRD P of ONE with two specifications, PRD Q of TWO with one, and a
    build brief, in one library repository."""
    return _library(lib)


def make_shared(env, names=(ONE, TWO)):
    apply_metadata(env.prd.id, actor='setup', projects=list(names))
    return fresh(env.prd)


# ------------------------------------------------------ REQ-03's acceptance

def test_req03_a_prd_of_one_project_gains_a_second_and_its_specifications_keep_the_first(library):
    since = len(read_events(library))
    assert apply_metadata(library.prd.id, actor='alice', projects=[ONE, TWO]) is True

    assert fresh(library.prd).projects == [ONE, TWO]
    assert answer(library.prd) == (ONE, TWO)
    for spec in (library.one, library.two):
        assert fresh(spec).projects == [ONE]
        assert answer(spec) == (ONE,)
        assert history(spec) == [([], [ONE], 'alice')]
    assert history(library.prd) == [([ONE], [ONE, TWO], 'alice')]
    assert sorted(projects_events(library, since)) == sorted(str(r.id) for r in (library.prd, library.one, library.two))


def test_req03_the_same_request_again_adds_no_row_and_no_event(library):
    make_shared(library)
    since = len(read_events(library))
    rows = ArtifactProjectsChange.objects.count()

    assert apply_metadata(library.prd.id, actor='alice', projects=[ONE, TWO]) is False

    assert ArtifactProjectsChange.objects.count() == rows
    assert projects_events(library, since) == []


def test_req03_the_order_given_is_kept(library):
    apply_metadata(library.prd.id, actor='alice', projects=[TWO, ONE])
    assert fresh(library.prd).projects == [TWO, ONE]
    assert answer(library.one) == (ONE,)


def test_req03_a_becoming_shared_prd_stores_the_former_project_over_an_older_value(library):
    set_record(library.one, projects=[THREE])  # a value that no longer counts
    make_shared(library)
    assert fresh(library.one).projects == [ONE]
    assert history(library.one) == [([THREE], [ONE], 'setup')]


def test_req03_a_specification_whose_project_is_missing_still_takes_a_new_status(library):
    make_shared(library)
    set_record(library.one, projects=[])
    assert document_projects.of(fresh(library.one)).missing

    assert apply_metadata(library.one.id, actor='alice', caller=CALLER_PERSON, status='WIP') is True
    assert fresh(library.one).status == 'WIP'


def test_req03_a_prd_that_becomes_another_type_loses_its_stored_projects_with_history(library):
    lone = set_record(library.other, projects=[ONE, TWO])
    set_record(library.q_spec, governing_prd=library.prd)  # Q now governs nothing

    assert apply_metadata(lone.id, actor='alice', document_type=BRIEF) is True

    assert fresh(lone).projects == []
    assert history(lone) == [([ONE, TWO], [], 'alice')]


def test_req03_a_specification_of_a_prd_of_one_project_stores_nothing_when_it_names_that_project(library):
    assert apply_metadata(library.one.id, actor='alice', projects=[ONE]) is False
    assert fresh(library.one).projects == []
    assert history(library.one) == []


def test_req03_a_prd_without_stored_projects_that_is_given_its_present_answer_stores_nothing(library):
    bare = set_record(library.prd, projects=[])
    assert answer(bare) == ()
    assert apply_metadata(bare.id, actor='alice', projects=[]) is False
    assert history(bare) == []


# ------------------------------------------------------- the refusals, in order

def test_row2_a_document_that_is_neither_a_prd_nor_a_specification_has_no_projects(library):
    err = refusal(library.brief, projects=[ONE])
    assert (err.code, err.http_status) == ('PROJECTS_NOT_ALLOWED', 400)
    assert 'only a Major-version PRD or a Feature Specification has projects' in str(err)


def test_row2_a_prd_outside_every_library_repository_has_no_projects(library):
    upload = Artifact.objects.create(file='artifacts/3f/prd.md', original_filename='prd.md', uploaded_by='curator',
                                     document_type_id=PRD_TYPE)
    err = refusal(upload, projects=[ONE])
    assert (err.code, err.http_status) == ('PROJECTS_NOT_ALLOWED', 400)


def test_row2_comes_before_row3_and_row4(library):
    assert refusal(library.brief, projects=[GHOST]).code == 'PROJECTS_NOT_ALLOWED'


def test_row3_the_list_of_a_prd_is_empty(library):
    err = refusal(library.prd, projects=[])
    assert (err.code, err.http_status) == ('PROJECT_REQUIRED', 400)
    assert 'a Major-version PRD belongs to at least one project' in str(err)


def test_row4_an_unknown_name_is_refused_with_the_name(library):
    err = refusal(library.prd, projects=[ONE, GHOST])
    assert (err.code, err.http_status) == ('UNKNOWN_PROJECT', 400)
    assert GHOST in str(err)


def test_row4_a_project_not_connected_to_the_repository_is_refused(library):
    # The import command refuses a second library repository, so the folder is
    # made here as an older install could have it.
    (Path(gitrepo.main_root()) / SHELF / '.git').mkdir(parents=True)
    # Two library repositories: a project is connected only to the one of its
    # own name, and none has the name of REPO.
    err = refusal(library.prd, projects=[ONE, TWO])
    assert (err.code, err.http_status) == ('UNKNOWN_PROJECT', 400)
    assert ONE in str(err)


@pytest.mark.parametrize('names', [[ONE, TWO], [], [THREE]])
def test_row5_a_specification_of_a_shared_prd_names_one_of_its_projects(library, names):
    make_shared(library)
    err = refusal(library.one, projects=names)
    assert (err.code, err.http_status) == ('PROJECT_REQUIRED', 400)
    assert f'{ONE}, {TWO}' in str(err)
    assert fresh(library.one).projects == [ONE]


def test_row5_a_specification_of_a_prd_of_one_project_names_another(library):
    err = refusal(library.one, projects=[TWO])
    assert (err.code, err.http_status) == ('PROJECT_REQUIRED', 400)
    assert ONE in str(err)


def test_row5_a_specification_of_a_shared_prd_changes_to_its_other_project(library):
    make_shared(library)
    assert apply_metadata(library.one.id, actor='alice', projects=[TWO]) is True
    assert answer(library.one) == (TWO,)
    assert history(library.one)[-1] == ([ONE], [TWO], 'alice')


def test_row5_a_specification_that_moves_to_a_shared_prd_without_its_project_is_refused(library):
    set_record(library.other, projects=[TWO, THREE])
    err = refusal(library.one, governing_prd=library.other.id)
    assert (err.code, err.http_status) == ('PROJECT_REQUIRED', 400)
    assert f'{TWO}, {THREE}' in str(err)
    assert fresh(library.one).governing_prd_id == library.prd.id

    assert apply_metadata(library.one.id, actor='alice', governing_prd=library.other.id, projects=[THREE]) is True
    assert answer(library.one) == (THREE,)


def test_req05_a_specification_that_moves_to_a_shared_prd_with_its_project_keeps_it(library):
    set_record(library.other, projects=[TWO, ONE])
    assert apply_metadata(library.one.id, actor='alice', governing_prd=library.other.id) is True
    assert fresh(library.one).projects == [ONE]
    assert answer(library.one) == (ONE,)


def test_req05_an_old_stored_project_does_not_come_back_when_the_specification_moves(library):
    """Under a PRD of one project the stored value is not read, so the
    specification's project is ``ONE`` when it moves."""
    set_record(library.one, projects=[TWO])
    assert answer(library.one) == (ONE,)
    set_record(library.other, projects=[TWO, ONE])
    assert apply_metadata(library.one.id, actor='alice', governing_prd=library.other.id) is True
    assert fresh(library.one).projects == [ONE]
    assert answer(library.one) == (ONE,)


def test_req05_a_specification_that_moves_to_a_prd_of_one_project_takes_that_project(library):
    assert apply_metadata(library.one.id, actor='alice', governing_prd=library.other.id) is True
    assert answer(library.one) == (TWO,)
    assert fresh(library.one).projects == []


def test_row6_a_project_in_use_by_a_specification_on_main_cannot_leave(library):
    make_shared(library)
    apply_metadata(library.two.id, actor='alice', projects=[TWO])

    err = refusal(library.prd, projects=[ONE])
    assert (err.code, err.http_status) == ('PROJECT_IN_USE', 409)
    assert TWO in str(err) and 'Spec two' in str(err) and 'Spec one' not in str(err)
    assert fresh(library.prd).projects == [ONE, TWO]


def test_row6_comes_after_row4(library):
    make_shared(library)
    assert refusal(library.prd, projects=[GHOST]).code == 'UNKNOWN_PROJECT'


def test_a_name_given_twice_is_a_malformed_value_without_a_code(library):
    err = refusal(library.prd, projects=[ONE, ONE])
    assert err.code is None and err.http_status == 400


# ------------------------------------------------------- the three cases of REQ-05

def test_req05_the_exchange_of_a_wrong_project_in_three_steps(library):
    wrong = set_record(library.prd, projects=[THREE])

    apply_metadata(wrong.id, actor='alice', projects=[THREE, ONE])
    assert answer(library.one) == (THREE,)
    assert refusal(wrong, projects=[ONE]).code == 'PROJECT_IN_USE'

    for spec in (library.one, library.two):
        apply_metadata(spec.id, actor='alice', projects=[ONE])
    assert apply_metadata(wrong.id, actor='alice', projects=[ONE]) is True

    assert fresh(wrong).projects == [ONE]
    assert answer(library.one) == (ONE,) and answer(library.two) == (ONE,)


def test_req05_an_older_prd_with_an_unregistered_name_gets_its_one_real_project(library):
    older = set_record(library.prd, projects=[GHOST])
    assert answer(library.one) == (GHOST,)

    assert apply_metadata(older.id, actor='alice', projects=[ONE]) is True

    assert answer(library.one) == (ONE,) and answer(library.two) == (ONE,)
    assert history(library.one) == []


def test_req05_an_unregistered_former_name_counts_when_the_new_list_has_several(library):
    set_record(library.prd, projects=[GHOST])
    err = refusal(library.prd, projects=[ONE, TWO])
    assert (err.code, err.http_status) == ('PROJECT_IN_USE', 409)
    assert GHOST in str(err)


def test_req05_a_specification_whose_file_left_main_does_not_hold_its_project(library):
    make_shared(library)
    gone = Artifact.objects.create(file=f'git/{REPO}/strategy/p/gone.md', original_filename='gone.md',
                                   uploaded_by='curator')
    gone = set_record(gone, document_type_id=FEATURE_TYPE, governing_prd=library.prd, projects=[TWO])
    assert not document_projects.on_main(gone)

    assert apply_metadata(library.prd.id, actor='alice', projects=[ONE]) is True
    assert fresh(library.prd).projects == [ONE]


# ------------------------------------------------------- another type

def test_req03_a_specification_that_becomes_a_brief_loses_its_stored_project(library):
    make_shared(library)
    assert apply_metadata(library.one.id, actor='alice', document_type=BRIEF) is True
    assert fresh(library.one).projects == []
    assert history(library.one)[-1] == ([ONE], [], 'alice')


def test_req03_a_document_that_becomes_a_specification_of_a_shared_prd_names_its_project(library):
    make_shared(library)
    err = refusal(library.brief, document_type=FEATURE_TYPE, governing_prd=library.prd.id)
    assert err.code == 'PROJECT_REQUIRED'
    assert apply_metadata(library.brief.id, actor='alice', document_type=FEATURE_TYPE,
                          governing_prd=library.prd.id, projects=[TWO]) is True
    assert answer(library.brief) == (TWO,)


# ------------------------------------------------------- two writers on one PRD

@pytest.mark.parametrize('first', ['prd', 'spec'])
def test_req03_two_writers_on_one_prd_in_both_orders(committed_lib, projects_registry, first):  # noqa: F811
    """Two real transactions: the first is held open, the second waits on a
    row it locks and then judges what the first committed. A PRD that
    becomes shared while its specification moves away never leaves a
    specification without a project, and neither order deadlocks."""
    env = _library(committed_lib)
    calls = {'prd': lambda: apply_metadata(env.prd.id, actor='prd-writer', projects=[ONE, TWO]),
             'spec': lambda: apply_metadata(env.one.id, actor='spec-writer', governing_prd=env.other.id)}
    second = 'spec' if first == 'prd' else 'prd'

    with transaction.atomic():
        assert calls[first]() is True
        thread, outcome = in_thread(calls[second])
        wait_for_a_blocked_backend()
        assert outcome == {}

    assert finish(thread, outcome) is True
    assert fresh(env.prd).projects == [ONE, TWO]
    assert fresh(env.one).governing_prd_id == env.other.id
    assert answer(env.one) == (TWO,)
    assert answer(env.two) == (ONE,)
    # The specification that moved first is no longer the PRD's: the PRD's
    # writer read its set again under the lock and stored nothing on it.
    assert history(env.one) == ([([], [ONE], 'prd-writer')] if first == 'prd' else [])

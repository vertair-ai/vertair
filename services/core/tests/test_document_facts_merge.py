"""
Facts about a Document, track A3 — the merge takes the two facts
(REQ-05): ``documentIdentifiers`` and ``targetVersions`` give an added file
its Document ID and its target version, through ``apply_metadata``.

The cases call ``library.merge.merge`` itself: the merge route passes the two
keys to it in a track of its own. Every case runs against a real library
repository made by ``library_import``. No test starts an agent.
"""

from __future__ import annotations

import pytest

from artifacts.models import (ERROR_DOCUMENT_ID_IN_USE, ERROR_DOCUMENT_ID_INVALID, ERROR_TARGET_VERSION_INVALID,
                              FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactFactChange)
from library import gitrepo
from library import merge as library_merge
from tests.test_library_app_support import REPO, git, head, import_folder, lib  # noqa: F401 - lib is a fixture

ACTOR = 'alice'
BRIEF = 'Build Brief'
OLD = 'strategy/old.md'
PRD = 'strategy/prd.md'
NEW = 'strategy/new.md'
OTHER = 'strategy/other.md'
OLD_TABLE = b'# New\n\n| Field | Value |\n| --- | --- |\n| Document ID | OLD-TABLE-1 |\n| Target version | 9.9 |\n'
ID_TEXT = 'A Document ID is one word without spaces, at most 100 characters.'
VERSION_TEXT = 'A target version is one line of at most 200 characters.'


@pytest.fixture
def shelf(lib):  # noqa: F811
    """A library with two documents on main, the PRD typed as one."""
    import_folder(lib, {'old.md': b'# Old\n', 'prd.md': b'# PRD\n'})
    Artifact.objects.filter(file=f'git/{REPO}/{PRD}').update(document_type_id=PRD_TYPE)
    return lib


def record(path: str) -> Artifact | None:
    return Artifact.objects.filter(file=f'git/{REPO}/{path}').first()


def add(env, path: str, content: bytes = b'# New\n') -> None:
    (env.tree / path).parent.mkdir(parents=True, exist_ok=True)
    (env.tree / path).write_bytes(content)


def set_facts(path: str, **fields) -> None:
    Artifact.objects.filter(file=f'git/{REPO}/{path}').update(**fields)


def facts(path: str) -> tuple:
    row = record(path)
    return row.document_identifier, row.target_version


def history(path: str) -> list[tuple]:
    return [(row.fact, row.previous_value, row.new_value, row.actor)
            for row in ArtifactFactChange.objects.filter(artifact=record(path)).order_by('id')]


def run(types: dict | None = None, *, ids=None, versions=None, prds=None) -> dict:
    return library_merge.merge(gitrepo.Repo(REPO), actor=ACTOR, document_types=types or {}, governing_prds=prds,
                               document_identifiers=ids, target_versions=versions)


def refused(**kwargs) -> library_merge.MergeRefused:
    with pytest.raises(library_merge.MergeRefused) as caught:
        run(**kwargs)
    return caught.value


# ------------------------------------------------------------ setting them

def test_a_merge_with_both_maps_sets_both_facts_with_the_merges_actor_in_the_history(shelf):
    add(shelf, NEW)

    body = run({NEW: BRIEF}, ids={NEW: '  BB-1 '}, versions={NEW: ' 10.2 '})

    assert (body['result'], body['coreNotified'], body['failed']) == ('merged', 'yes', [])
    assert facts(NEW) == ('BB-1', '10.2')
    assert history(NEW) == [('documentIdentifier', '', 'BB-1', ACTOR), ('targetVersion', '', '10.2', ACTOR)]


def test_a_merge_without_them_sets_nothing_also_when_the_text_has_an_old_table(shelf):
    add(shelf, NEW, OLD_TABLE)

    body = run()

    assert (body['result'], body['failed']) == ('merged', [])
    assert facts(NEW) == ('', '')
    assert ArtifactFactChange.objects.count() == 0


def test_an_untyped_file_gets_a_document_id(shelf):
    add(shelf, NEW)

    body = run(ids={NEW: 'NOTE-7'})

    assert body['failed'] == []
    assert record(NEW).document_type_id is None
    assert facts(NEW) == ('NOTE-7', '')
    assert history(NEW) == [('documentIdentifier', '', 'NOTE-7', ACTOR)]


def test_an_empty_value_is_dropped_and_sets_nothing(shelf):
    add(shelf, NEW)

    body = run(ids={NEW: '  '}, versions={NEW: None})

    assert body['failed'] == []
    assert facts(NEW) == ('', '')
    assert ArtifactFactChange.objects.count() == 0


def test_a_specification_takes_both_facts_beside_its_prd(shelf):
    add(shelf, NEW)

    body = run({NEW: FEATURE_TYPE}, prds={NEW: PRD}, ids={NEW: 'FS-1'}, versions={NEW: '11'})

    assert body['failed'] == []
    assert record(NEW).governing_prd_id == record(PRD).pk
    assert facts(NEW) == ('FS-1', '11')


# ------------------------------------------------------------ the refusals

REFUSALS = {
    'a Document ID another record holds': (
        {'ids': {NEW: 'TAKEN'}}, 409, ERROR_DOCUMENT_ID_IN_USE,
        f'The Document ID TAKEN is already used by git/{REPO}/{OLD}.', [NEW]),
    'one Document ID for two paths': (
        {'ids': {OTHER: 'TWICE', NEW: 'TWICE'}}, 409, ERROR_DOCUMENT_ID_IN_USE,
        f'The Document ID TWICE is already used by {NEW}.', [NEW, OTHER]),
    'a Document ID with a space': ({'ids': {NEW: 'two words'}}, 400, ERROR_DOCUMENT_ID_INVALID, ID_TEXT, [NEW]),
    'a Document ID too long': ({'ids': {NEW: 'x' * 101}}, 400, ERROR_DOCUMENT_ID_INVALID, ID_TEXT, [NEW]),
    'a Document ID that is no text': ({'ids': {NEW: 5}}, 400, ERROR_DOCUMENT_ID_INVALID, ID_TEXT, [NEW]),
    'a target version of two lines': (
        {'versions': {NEW: '1\n2'}}, 400, ERROR_TARGET_VERSION_INVALID, VERSION_TEXT, [NEW]),
    'a target version too long': (
        {'versions': {NEW: 'v' * 201}}, 400, ERROR_TARGET_VERSION_INVALID, VERSION_TEXT, [NEW]),
    'a Document ID for a path the merge does not add': (
        {'ids': {OLD: 'STRAY'}}, 400, 'documentIdentifiers names files this merge does not add', None, [OLD]),
    'a target version for a path the merge does not add': (
        {'versions': {'strategy/nowhere.md': '1'}}, 400, 'targetVersions names files this merge does not add',
        None, ['strategy/nowhere.md']),
}


@pytest.mark.parametrize('case', REFUSALS)
def test_each_refusal_leaves_main_unchanged(shelf, case):
    kwargs, status, error, message, paths = REFUSALS[case]
    set_facts(OLD, document_identifier='TAKEN')
    add(shelf, NEW)
    add(shelf, OTHER)
    main_before, count = head(shelf), Artifact.objects.count()

    err = refused(**kwargs)

    assert (err.status, err.body.get('error'), err.body.get('message'), err.body['paths']) == (
        status, error, message, paths)
    assert head(shelf) == main_before
    assert Artifact.objects.count() == count
    assert ArtifactFactChange.objects.count() == 0
    assert git(shelf.tree, 'diff', '--cached', '--name-only') == ''


@pytest.mark.parametrize('value', [['NEW'], 'NEW', {1: 'NEW'}])
def test_a_malformed_map_is_refused_400(shelf, value):
    add(shelf, NEW)
    main_before = head(shelf)

    err = refused(ids=value)

    assert (err.status, err.body['error']) == (400, 'documentIdentifiers must map a path to a text')
    assert head(shelf) == main_before


# ----------------------------------------------------- a record that existed

def remove_and_merge(env, path: str) -> None:
    (env.tree / path).unlink()
    assert run()['result'] == 'merged'


def test_an_added_file_with_an_existing_record_keeps_its_facts_and_is_in_failed(shelf):
    set_facts(OLD, document_identifier='KEEP-1', target_version='8')
    remove_and_merge(shelf, OLD)
    add(shelf, OLD, b'# Old, back\n')

    body = run(ids={OLD: 'NEW-1'}, versions={OLD: '9'})

    assert body['result'] == 'merged'
    assert body['failed'] == [{'path': OLD, 'reason': library_merge.KEPT_FACTS}]
    assert [entry['path'] for entry in body['announced']] == [OLD]
    assert facts(OLD) == ('KEEP-1', '8')
    assert history(OLD) == []


def test_a_file_added_again_with_the_document_id_of_its_record_merges_and_is_in_failed(shelf):
    set_facts(OLD, document_identifier='SAME-1')
    remove_and_merge(shelf, OLD)
    add(shelf, OLD, b'# Old, back\n')

    body = run(ids={OLD: 'SAME-1'})

    assert body['result'] == 'merged'
    assert body['failed'] == [{'path': OLD, 'reason': 'the record existed already, so its facts were not changed'}]
    assert facts(OLD) == ('SAME-1', '')


# --------------------------------------------------------------- in between

def test_a_document_id_taken_between_the_check_and_the_write_fails_the_entry_and_the_merge_stands(
        shelf, monkeypatch):
    add(shelf, NEW)
    catch_up = library_merge._catch_up

    def taken(*args, **kwargs):
        set_facts(OLD, document_identifier='RACE-1')
        return catch_up(*args, **kwargs)

    monkeypatch.setattr(library_merge, '_catch_up', taken)
    main_before = head(shelf)

    body = run({NEW: BRIEF}, ids={NEW: 'RACE-1'}, versions={NEW: '3'})

    assert (body['result'], body['coreNotified']) == ('merged', 'yes')
    assert head(shelf) != main_before
    assert body['failed'] == [{'path': NEW, 'reason': library_merge.FACTS_NOT_SET.format(
        reason=f'The Document ID RACE-1 is already used by git/{REPO}/{OLD}.')}]
    assert [entry['path'] for entry in body['registered']] == [NEW]
    assert record(NEW).document_type_id == BRIEF
    assert facts(NEW) == ('', '')
    assert history(NEW) == []

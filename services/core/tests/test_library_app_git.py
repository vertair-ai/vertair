"""
v8.0 Agent Document Access, piece B — the library's git portion against a
real git repository in a temporary directory: REQ-13 (one repository,
``main`` and ``work``), REQ-14 (``library_import``), REQ-15 (a save never
touches ``main``), REQ-16 (Merge to ``main``, its lock, its conflicts),
REQ-17 (a merge registers what it added), REQ-18 (a change is announced),
REQ-19 (``library_reconcile``, and a merge whose database write failed).

Every merge and save goes through Core's real ``/api`` routes; the import
and the reconcile pass through their real management commands.
"""

from __future__ import annotations

import contextlib
import json
import os
import stat
import threading
import time

import pytest
from django.db import DatabaseError, connection
from django.test import Client

from artifacts.models import Artifact, LibraryCredential
from library import announce, gitrepo
from library.management.commands import library_reconcile
from tests.artifacts_support import read_events
from tests.test_library_access_support import new_prd, read_bytes, record
from tests.test_library_app_support import (
    AGENT, REPO, bearer, committed_lib, csrf, git, git_ref, head, import_folder, issue, lib, merge, outbox_events,
    person, read, reconcile, record_for, save,
)

__all__ = ['committed_lib', 'lib']

A = b'# A\n\nline one\nline two\n'
B = b'# B\n\nbody\n'
C = b'# C\n'


def _three(env):
    return import_folder(env, {'a.md': A, 'b.md': B, 'sub/c.md': C})


def _merge_as(client, body=None):
    response = merge(client, body, token=csrf(client))
    assert response.status_code in (200, 400, 409), response.content
    return response


def _host_commit(env, path: str, content: bytes, message: str = 'host edit') -> str:
    """A commit made directly on ``main``, by other means than Core's
    merge (``git commit`` on the host)."""
    target = env.main / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    git(env.main, 'add', path)
    git(env.main, 'commit', '-q', '-m', message)
    return head(env)


# --------------------------------------------------------------------- REQ-14

def test_import_commits_the_folder_once_and_registers_each_file(lib):
    output = _three(lib)
    listing_at = output.index('will register 3 file(s)')
    assert all(output.index(f'  git/library/strategy/{p}') > listing_at for p in ('a.md', 'b.md', 'sub/c.md'))
    assert git(lib.main, 'rev-list', '--count', 'main') == '1'
    commit = head(lib)
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == 'library-import'
    assert sorted(git(lib.main, 'ls-tree', '-r', '--name-only', 'main').split()) == [
        'strategy/a.md', 'strategy/b.md', 'strategy/sub/c.md']
    for path, content in (('strategy/a.md', A), ('strategy/b.md', B), ('strategy/sub/c.md', C)):
        artifact = record_for(path)
        assert artifact.source == 'git' and artifact.latest_commit == commit
        assert artifact.uploaded_by == 'library-import'
        assert read_bytes(artifact.id) == content
        assert [e['action'] for e in outbox_events(artifact.id)] == ['created']

    _three(lib)
    assert git(lib.main, 'rev-list', '--count', 'main') == '1'
    assert Artifact.objects.filter(source='git').count() == 3


@pytest.fixture
def one_project(settings, tmp_path):
    """The registry names one project, ``acme``; none is named ``library``."""
    from workitems import registry
    (tmp_path / 'projects.json').write_text(json.dumps({'projects': [
        {'name': 'acme', 'jiraProjectKey': 'AC', 'agents': []}]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(tmp_path / 'projects.json')
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


NO_PROJECT = 'will belong to no registered project'


def test_import_into_a_repository_no_project_is_named_says_so_first_and_goes_on(lib, one_project):
    output = _three(lib)
    line = next(line for line in output.splitlines() if NO_PROJECT in line)
    assert 'library' in line and 'without a stored project' in line and 'on the open document' in line
    assert output.index(NO_PROJECT) < output.index('will register 3 file(s)')
    assert record_for('strategy/a.md') is not None


def test_import_into_a_registered_project_s_repository_does_not_say_so(lib, one_project):
    from django.core.management import call_command
    import io
    source = lib.tmp / 'acme-source'
    source.mkdir()
    (source / 'a.md').write_bytes(A)
    out = io.StringIO()
    call_command('library_import', '--folder', 'strategy/', '--from', str(source), '--repo', 'acme', stdout=out)
    output = out.getvalue()
    assert 'will register 1 file(s) in acme' in output
    assert NO_PROJECT not in output


# --------------------------------------------------------------------- REQ-13

def test_the_repository_has_main_and_work_and_nothing_else(lib):
    _three(lib)
    assert gitrepo.Repo('library').branches() == ['main', 'work']
    assert git(lib.tree, 'rev-parse', '--abbrev-ref', 'HEAD') == 'work'
    assert git(lib.tree, 'rev-parse', 'HEAD') == head(lib)
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == A


def test_an_unmerged_save_is_not_what_core_serves(lib):
    """A saved, unmerged file has no record; a registered one reads
    ``main``'s bytes."""
    _three(lib)
    client = person()
    token = csrf(client)
    artifact = record_for('strategy/a.md')
    assert save(client, git_ref('strategy/a.md'), b'saved\n', read(client, git_ref('strategy/a.md'))['ETag'],
                token=token).status_code == 200
    assert read_bytes(artifact.id) == A
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'new\n')
    assert record_for('strategy/new.md') is None


# --------------------------------------------------------------------- REQ-15

def test_a_save_changes_the_working_tree_and_never_main(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    before = record(artifact.id)
    main_before = head(lib)
    events_before = len(outbox_events())
    client = person()
    ref = git_ref('strategy/a.md')
    assert save(client, ref, b'# A\n\nsaved\n', read(client, ref)['ETag'], token=csrf(client)).status_code == 200
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == b'# A\n\nsaved\n'
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    assert read_bytes(artifact.id) == A
    assert record(artifact.id)['updatedAt'] == before['updatedAt']
    assert head(lib) == main_before
    assert len(outbox_events()) == events_before


# --------------------------------------------------------------- REQ-16, -17

def test_one_merge_squashes_two_edits_and_an_addition(lib):
    _three(lib)
    client = person('alice')
    token = csrf(client)
    for path in ('strategy/a.md', 'strategy/b.md'):
        ref = git_ref(path)
        assert save(client, ref, read(client, ref).content + b'edited\n', read(client, ref)['ETag'],
                    token=token).status_code == 200
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'# New\n')  # an agent writes through its mount
    main_before = head(lib)

    response = merge(client, token=token)
    body = response.json()
    assert response.status_code == 200 and body['result'] == 'merged' and body['coreNotified'] == 'yes'
    assert git(lib.main, 'rev-list', '--count', f'{main_before}..main') == '1'
    assert git(lib.main, 'rev-list', '--parents', '-1', 'main').split()[1:] == [main_before]
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == 'alice'
    assert head(lib) == body['commit']
    assert head(lib, 'work') == head(lib)
    assert git(lib.tree, 'status', '--porcelain') == ''
    assert (lib.main / 'strategy' / 'new.md').read_bytes() == b'# New\n'

    (registered,) = body['registered']
    assert registered['path'] == 'strategy/new.md'
    new = Artifact.objects.get(pk=registered['id'])
    assert new.path == 'git/library/strategy/new.md'
    assert new.source == 'git' and new.latest_commit == body['commit'] and new.uploaded_by == 'alice'
    assert new.document_type_id is None
    assert read_bytes(new.id) == b'# New\n'
    assert registered['id'] in [a['id'] for a in json.loads(Client().get('/artifacts').content)['artifacts']]
    assert sorted(a['path'] for a in body['announced']) == ['strategy/a.md', 'strategy/b.md']

    second = merge(client, token=token)
    assert second.status_code == 200 and second.json() == {'result': 'nothing to merge'}
    assert head(lib) == body['commit']


def test_a_conflict_with_a_commit_on_main_is_409_and_changes_neither_branch(lib):
    _three(lib)
    _host_commit(lib, 'strategy/a.md', b'# A\n\nline one, from the host\nline two\n')
    main_before, work_before = head(lib), head(lib, 'work')
    (lib.tree / 'strategy' / 'a.md').write_bytes(b'# A\n\nline one, from the tree\nline two\n')

    response = _merge_as(person())
    assert response.status_code == 409
    assert response.json()['paths'] == ['strategy/a.md']
    assert head(lib) == main_before and head(lib, 'work') == work_before
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == b'# A\n\nline one, from the tree\nline two\n'
    assert git(lib.main, 'status', '--porcelain') == ''


def test_a_merge_applies_on_top_of_a_commit_on_main_and_brings_it_to_the_tree(lib):
    _three(lib)
    host = _host_commit(lib, 'strategy/b.md', b'# B\n\nfrom the host\n')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'tree edit\n')
    body = _merge_as(person()).json()
    assert body['result'] == 'merged'
    assert git(lib.main, 'rev-list', '--parents', '-1', 'main').split()[1:] == [host]
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A + b'tree edit\n'
    assert (lib.main / 'strategy' / 'b.md').read_bytes() == b'# B\n\nfrom the host\n'
    assert (lib.tree / 'strategy' / 'b.md').read_bytes() == b'# B\n\nfrom the host\n'
    assert head(lib, 'work') == head(lib)


def test_an_agent_with_merge_merges_and_registers_as_itself(lib):
    _three(lib)
    issued = issue(AGENT)
    (lib.tree / 'strategy' / 'agent.md').write_bytes(b'# By an agent\n')
    agent = Client(enforce_csrf_checks=True)
    response = agent.post('/api/merge', data=json.dumps({'sessionId': 's-42', 'actor': 'alice'}),
                          content_type='application/json', headers=bearer(issued.token))
    assert response.status_code == 200, response.content
    actor = f'{AGENT}:s-42'
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == actor
    assert record_for('strategy/agent.md').uploaded_by == actor


def test_an_agent_merge_needs_a_session_id_and_the_merge_scope(lib):
    _three(lib)
    issued = issue(AGENT)
    (lib.tree / 'strategy' / 'agent.md').write_bytes(b'x\n')
    agent = Client(enforce_csrf_checks=True)
    post = lambda body: agent.post('/api/merge', data=json.dumps(body), content_type='application/json',  # noqa: E731
                                   headers=bearer(issued.token))
    assert post({}).status_code == 400
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'status'])
    assert post({'sessionId': 's'}).status_code == 403
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'status', 'merge'])
    from django.utils import timezone
    LibraryCredential.objects.filter(pk=issued.id).update(revoked_at=timezone.now())
    assert post({'sessionId': 's'}).status_code == 401
    assert record_for('strategy/agent.md') is None


def test_a_merge_types_an_added_file_and_refuses_an_invalid_type_before_committing(lib):
    _three(lib)
    client = person()
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'# New\n')
    main_before = head(lib)

    for types in ({'strategy/new.md': 'Memo'}, {'strategy/a.md': 'Build Brief'}):
        response = _merge_as(client, {'documentTypes': types})
        assert response.status_code == 400
        assert head(lib) == main_before and record_for('strategy/new.md') is None
    assert git(lib.tree, 'diff', '--cached', '--name-only') == ''

    body = _merge_as(client, {'documentTypes': {'strategy/new.md': 'Feature Specification'},
                              'governingPrds': {'strategy/new.md': new_prd()}}).json()
    assert body['result'] == 'merged'
    assert record_for('strategy/new.md').document_type_id == 'Feature Specification'


def test_a_file_whose_record_path_is_too_long_is_refused_before_the_commit(lib):
    _three(lib)
    long_name = 'x' * (255 - len('git/library/strategy/') - 2) + '.md'  # one character over
    assert len(f'git/library/strategy/{long_name}') == 256
    (lib.tree / 'strategy' / long_name).write_bytes(b'long\n')
    main_before = head(lib)
    response = _merge_as(person())
    assert response.status_code == 400
    assert response.json()['paths'] == [f'strategy/{long_name}']
    assert head(lib) == main_before

    (lib.tree / 'strategy' / long_name).rename(lib.tree / 'strategy' / long_name[1:])  # exactly 255
    assert _merge_as(person('frank')).json()['result'] == 'merged'
    assert record_for(f'strategy/{long_name[1:]}') is not None


def test_a_merged_link_is_not_registered_and_the_merge_names_the_failure(lib):
    _three(lib)
    (lib.tree / 'strategy' / 'link.md').symlink_to('/etc/hostname')
    body = _merge_as(person()).json()
    assert body['result'] == 'merged'
    assert body['failed'][0]['path'] == 'strategy/link.md'
    assert record_for('strategy/link.md') is None


# --------------------------------------------------------------------- REQ-18

def test_a_merge_announces_a_changed_registered_document_with_its_commit(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    before = artifact.updated_at
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'changed\n')
    body = _merge_as(person('erin')).json()
    artifact.refresh_from_db()
    assert artifact.latest_commit == body['commit']
    assert artifact.updated_at > before
    assert artifact.uploaded_by == 'library-import'  # the announcement keeps no actor
    assert [e['action'] for e in outbox_events(artifact.id)] == ['created', 'replaced']
    assert read_bytes(artifact.id) == A + b'changed\n'


def test_the_merge_announcement_reaches_the_artifact_stream(committed_lib):
    _three(committed_lib)
    artifact = record_for('strategy/b.md')
    (committed_lib.tree / 'strategy' / 'b.md').write_bytes(B + b'more\n')
    _merge_as(person())
    replaced = [e['payload'] for e in read_events(committed_lib)
                if e['payload'].get('artifactId') == str(artifact.id)]
    assert [p['action'] for p in replaced] == ['created', 'replaced']


# --------------------------------------------------------------------- REQ-19

def test_reconcile_records_a_commit_made_on_main_and_registers_no_new_file(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    host = _host_commit(lib, 'strategy/a.md', A + b'host\n')
    _host_commit(lib, 'strategy/stray.md', b'stray\n')
    output = reconcile()
    assert '3 document(s) checked, 1 announced' in output
    artifact.refresh_from_db()
    assert artifact.latest_commit == host
    assert outbox_events(artifact.id)[-1]['action'] == 'replaced'
    assert record_for('strategy/stray.md') is None
    assert '0 announced' in reconcile()


def test_a_failed_database_write_after_the_commit_keeps_the_merge_and_the_next_pass_records_it(lib, monkeypatch):
    _three(lib)
    artifact = record_for('strategy/a.md')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'merged\n')
    (lib.tree / 'strategy' / 'added.md').write_bytes(b'added\n')

    def fail(*args, **kwargs):
        raise DatabaseError('the database went away')

    monkeypatch.setattr(announce, 'announce_change', fail)
    body = _merge_as(person()).json()
    assert body['result'] == 'merged' and body['coreNotified'] == 'no'
    assert head(lib) == body['commit']
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A + b'merged\n'
    artifact.refresh_from_db()
    assert artifact.latest_commit != body['commit']
    assert record_for('strategy/added.md') is None

    monkeypatch.undo()
    reconcile()
    artifact.refresh_from_db()
    assert artifact.latest_commit == body['commit']
    assert record_for('strategy/added.md') is None  # until an operator re-runs library_import


# ------------------------------------------ REQ-19: the pass reads without the lock

def _count_locks(monkeypatch) -> dict:
    """Replace ``gitrepo.git_lock`` by a wrapper that counts and still takes
    the real lock; ``held`` says whether the pass is inside it now."""
    state = {'taken': 0, 'held': False}
    real = gitrepo.git_lock

    @contextlib.contextmanager
    def counting():
        with real():
            state['taken'] += 1
            state['held'] = True
            try:
                yield
            finally:
                state['held'] = False

    monkeypatch.setattr(gitrepo, 'git_lock', counting)
    return state


def _watch_latest_commit(monkeypatch, before=None) -> list[str]:
    """Wrap ``Repo.latest_commit``: ``before(path)`` runs first, if given,
    and then the call's path is recorded and the real commit computed."""
    calls = []
    real = gitrepo.Repo.latest_commit

    def watched(self, relative):
        if before is not None:
            before(relative)
        calls.append(relative)
        return real(self, relative)

    monkeypatch.setattr(gitrepo.Repo, 'latest_commit', watched)
    return calls


def test_a_pass_over_unchanged_documents_takes_the_lock_zero_times(lib, monkeypatch):
    _three(lib)
    locks = _count_locks(monkeypatch)
    assert '3 document(s) checked, 0 announced' in reconcile()
    assert locks['taken'] == 0


def test_a_pass_that_finds_one_host_commit_reads_outside_the_lock_and_takes_it_once(lib, monkeypatch):
    _three(lib)
    host = _host_commit(lib, 'strategy/b.md', B + b'host\n')
    locks = _count_locks(monkeypatch)
    first_reads = {}

    def note(relative):
        first_reads.setdefault(relative, locks['held'])

    _watch_latest_commit(monkeypatch, before=note)
    assert '3 document(s) checked, 1 announced' in reconcile()
    assert first_reads == {'strategy/a.md': False, 'strategy/b.md': False, 'strategy/sub/c.md': False}
    assert locks['taken'] == 1
    artifact = record_for('strategy/b.md')
    assert artifact.latest_commit == host
    assert [e['action'] for e in outbox_events(artifact.id)] == ['created', 'replaced']


def test_a_merge_that_lands_during_the_pass_is_announced_once(lib, monkeypatch):
    _three(lib)
    artifact = record_for('strategy/a.md')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'merged during the pass\n')
    merged = {}

    def merge_first(relative):
        # The pass has read the record; the merge lands before it computes
        # the commit, and so before it takes the lock.
        if relative == 'strategy/a.md' and not merged:
            merged['commit'] = None  # set first, so a call the merge itself makes does not merge again
            merged['commit'] = _merge_as(person('erin')).json()['commit']

    _watch_latest_commit(monkeypatch, before=merge_first)
    output = reconcile()
    assert merged['commit']
    assert '3 document(s) checked, 0 announced' in output
    artifact.refresh_from_db()
    assert artifact.latest_commit == merged['commit']
    assert [e['action'] for e in outbox_events(artifact.id)] == ['created', 'replaced']


def test_a_repository_whose_main_has_not_moved_is_not_read_again(lib, monkeypatch):
    _three(lib)
    seen = {}
    assert library_reconcile.reconcile_pass(seen) == (3, 0)
    assert seen == {REPO: head(lib)}
    calls = _watch_latest_commit(monkeypatch)
    assert library_reconcile.reconcile_pass(seen) == (0, 0)
    assert calls == []

    host = _host_commit(lib, 'strategy/a.md', A + b'host\n')
    assert library_reconcile.reconcile_pass(seen) == (3, 1)
    assert seen == {REPO: host}
    assert record_for('strategy/a.md').latest_commit == host


def test_a_pass_that_fails_part_way_leaves_seen_and_the_next_pass_reads_everything(lib, monkeypatch):
    _three(lib)
    seen = {}
    assert library_reconcile.reconcile_pass(seen) == (3, 0)
    before = dict(seen)
    hosts = {'strategy/a.md': _host_commit(lib, 'strategy/a.md', A + b'host\n'),
             'strategy/b.md': _host_commit(lib, 'strategy/b.md', B + b'host\n')}

    def fail_on_b(relative):
        if relative == 'strategy/b.md':
            raise gitrepo.GitError(['log'], 128, 'git went away')

    _watch_latest_commit(monkeypatch, before=fail_on_b)
    with pytest.raises(gitrepo.GitError):
        library_reconcile.reconcile_pass(seen)
    assert seen == before
    missed = sum(record_for(path).latest_commit != commit for path, commit in hosts.items())
    assert missed >= 1

    monkeypatch.undo()
    assert library_reconcile.reconcile_pass(seen) == (3, missed)
    for path, commit in hosts.items():
        assert record_for(path).latest_commit == commit
    assert seen == {REPO: head(lib)}


def _import_into(env, repo: str, files: dict[str, bytes]) -> None:
    """``library_import --folder strategy/ --from <dir> --repo <repo>``."""
    from django.core.management import call_command
    import io
    source = env.tmp / f'{repo}-source'
    for relative, content in files.items():
        (source / relative).parent.mkdir(parents=True, exist_ok=True)
        (source / relative).write_bytes(content)
    # A second repository is created first: the import creates only the
    # first one (Shared Library REQ-01).
    if not gitrepo.Repo(repo).exists():
        gitrepo.Repo(repo).create()
    call_command('library_import', '--folder', 'strategy/', '--from', str(source), '--repo', repo, stdout=io.StringIO())


def test_a_repository_git_cannot_read_fails_the_pass_and_the_others_are_still_read(lib, monkeypatch):
    _three(lib)
    _import_into(lib, 'acme', {'d.md': b'# D\n'})
    acme = lib.root / 'git' / 'acme'
    (acme / 'strategy' / 'd.md').write_bytes(b'# D\n\nhost\n')
    git(acme, 'commit', '-q', '-am', 'host edit')
    acme_head = git(acme, 'rev-parse', 'main')
    real = gitrepo.Repo.rev

    def damaged(self, ref):
        if self.name == REPO:
            raise gitrepo.GitError(['rev-parse'], 128, 'fatal: not a git repository')
        return real(self, ref)

    monkeypatch.setattr(gitrepo.Repo, 'rev', damaged)
    seen = {}
    with pytest.raises(gitrepo.GitError) as raised:
        library_reconcile.reconcile_pass(seen)
    assert raised.value.returncode == 128
    assert Artifact.objects.get(file='git/acme/strategy/d.md').latest_commit == acme_head
    assert seen == {'acme': acme_head}
    with pytest.raises(gitrepo.GitError):
        reconcile()


def test_a_repository_whose_main_has_no_commit_fails_nothing_and_counts_no_document(lib):
    _three(lib)
    gitrepo.Repo('empty').create()
    Artifact.objects.create(file='git/empty/strategy/x.md', original_filename='x.md', source='git')
    seen = {}
    assert library_reconcile.reconcile_pass(seen) == (3, 0)
    assert seen == {REPO: head(lib)}
    assert '3 document(s) checked, 0 announced' in reconcile()


def _lose_main_beside_a_changed_acme(env, ref: str) -> str:
    """The library's merged documents, and ``acme`` with a host edit that its
    record has not seen; then the library's ``refs/heads/main`` is written
    with ``ref`` (a loose ref, which wins over a packed one). Returns
    ``acme``'s ``main``."""
    _three(env)
    assert record_for('strategy/a.md').latest_commit
    _import_into(env, 'acme', {'d.md': b'# D\n'})
    acme = env.root / 'git' / 'acme'
    (acme / 'strategy' / 'd.md').write_bytes(b'# D\n\nhost\n')
    git(acme, 'commit', '-q', '-am', 'host edit')
    acme_head = git(acme, 'rev-parse', 'main')
    assert Artifact.objects.get(file='git/acme/strategy/d.md').latest_commit != acme_head
    (env.main / '.git' / 'refs' / 'heads' / 'main').write_text(ref)
    return acme_head


def test_a_main_emptied_after_a_merge_fails_the_pass_and_the_others_are_still_read(lib):
    acme_head = _lose_main_beside_a_changed_acme(lib, '')
    seen = {}
    with pytest.raises(gitrepo.GitError) as raised:
        library_reconcile.reconcile_pass(seen)
    assert raised.value.returncode == 1
    assert Artifact.objects.get(file='git/acme/strategy/d.md').latest_commit == acme_head
    assert seen == {'acme': acme_head}
    assert REPO not in seen
    with pytest.raises(gitrepo.GitError):
        reconcile()


def test_a_main_that_names_a_missing_commit_fails_the_pass_and_the_others_are_still_read(lib):
    acme_head = _lose_main_beside_a_changed_acme(lib, '0123456789abcdef0123456789abcdef01234567\n')
    seen = {}
    with pytest.raises(gitrepo.GitError):
        library_reconcile.reconcile_pass(seen)
    assert Artifact.objects.get(file='git/acme/strategy/d.md').latest_commit == acme_head
    assert seen == {'acme': acme_head}
    assert REPO not in seen
    with pytest.raises(gitrepo.GitError):
        reconcile()


@pytest.mark.parametrize('empty', ['acme', 'acme_b'])
def test_a_repository_without_a_commit_is_not_judged_by_a_repository_whose_name_starts_alike(lib, empty):
    """``acme`` is a prefix of ``acme-b``; unescaped, ``acme_b`` would match
    ``acme-b`` as a LIKE pattern. A repository name cannot hold ``%``."""
    _import_into(lib, 'acme-b', {'d.md': b'# D\n'})
    acme_b = git(lib.root / 'git' / 'acme-b', 'rev-parse', 'main')
    assert Artifact.objects.get(file='git/acme-b/strategy/d.md').latest_commit == acme_b
    gitrepo.Repo(empty).create()
    Artifact.objects.create(file=f'git/{empty}/strategy/x.md', original_filename='x.md', source='git')
    seen = {}
    assert library_reconcile.reconcile_pass(seen) == (1, 0)
    assert seen == {'acme-b': acme_b}
    assert '1 document(s) checked, 0 announced' in reconcile()


# --------------------------------------------------------------- the lock

def test_a_save_waits_for_the_lock_another_thread_holds(committed_lib):
    """REQ-16: one lock across threads, as gunicorn's threads share a
    process."""
    _three(committed_lib)
    client = person()
    token = csrf(client)
    ref = git_ref('strategy/a.md')
    etag = read(client, ref)['ETag']
    held, release, finished = threading.Event(), threading.Event(), threading.Event()
    results = {}

    def holder():
        try:
            with gitrepo.git_lock():
                held.set()
                release.wait(10)
        finally:
            connection.close()

    def saver():
        try:
            results['status'] = save(client, ref, b'after the lock\n', etag, token=token).status_code
        finally:
            finished.set()
            connection.close()

    threads = [threading.Thread(target=holder)]
    threads[0].start()
    assert held.wait(10)
    threads.append(threading.Thread(target=saver))
    threads[1].start()
    time.sleep(0.5)
    assert not finished.is_set()
    assert (committed_lib.tree / 'strategy' / 'a.md').read_bytes() == A
    release.set()
    for thread in threads:
        thread.join(10)
    assert results['status'] == 200


# ------------------------------------------------------- modes and ownership

def test_files_and_directories_the_library_writes_in_the_working_tree_are_group_writable(lib):
    os.chmod(lib.work, 0o2775)
    _three(lib)
    assert stat.S_IMODE(os.stat(lib.tree).st_mode) == 0o2775
    _host_commit(lib, 'strategy/deep/new.md', b'from main\n')
    client = person()
    ref = git_ref('strategy/a.md')
    os.chmod(lib.tree / 'strategy' / 'a.md', 0o644)
    assert save(client, ref, b'saved\n', read(client, ref)['ETag'], token=csrf(client)).status_code == 200
    _merge_as(client)
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'a.md').st_mode) == 0o664
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'deep' / 'new.md').st_mode) == 0o664
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'deep').st_mode) == 0o2775


def test_git_works_in_a_repository_another_user_owns(lib, monkeypatch):
    """The library names its two paths as ``safe.directory`` on each call;
    git's own test switch makes every repository look foreign."""
    _three(lib)
    monkeypatch.setenv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1')
    import subprocess
    plain = subprocess.run(['git', 'status'], cwd=lib.tree, capture_output=True, text=True)
    assert plain.returncode != 0 and 'dubious ownership' in plain.stderr
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'foreign\n')
    assert _merge_as(person()).json()['result'] == 'merged'
    assert reconcile()


@pytest.mark.parametrize('folder', ['../x', '/abs', 'a/.git'])
def test_import_refuses_a_folder_outside_the_repository(lib, folder):
    from django.core.management import CommandError, call_command
    source = lib.tmp / 'src'
    source.mkdir()
    (source / 'f.md').write_bytes(b'x')
    with pytest.raises(CommandError):
        call_command('library_import', '--folder', folder, '--from', str(source))
    assert not lib.main.exists()


# ------------------------------------------------------- Shared Library REQ-01

def test_an_import_that_would_create_a_second_repository_is_refused_and_leaves_no_folder(lib):
    from django.core.management import CommandError, call_command
    _three(lib)
    before = sorted(p.name for p in (lib.root / 'git').iterdir())
    source = lib.tmp / 'second-source'
    source.mkdir()
    (source / 'd.md').write_bytes(b'# D\n')
    with pytest.raises(CommandError) as raised:
        call_command('library_import', '--folder', 'strategy/', '--from', str(source), '--repo', 'second')
    assert 'library' in str(raised.value) and '--repo library' in str(raised.value)
    assert not (lib.root / 'git' / 'second').exists()
    assert sorted(p.name for p in (lib.root / 'git').iterdir()) == before
    assert record_for('strategy/d.md') is None
    assert not Artifact.objects.filter(file__startswith='git/second/').exists()


def test_an_import_into_each_of_two_repositories_still_works(lib):
    _three(lib)
    gitrepo.Repo('second').create()
    _import_into(lib, 'second', {'d.md': b'# D\n'})
    second = lib.root / 'git' / 'second'
    assert git(second, 'ls-tree', '-r', '--name-only', 'main').split() == ['strategy/d.md']
    assert Artifact.objects.get(file='git/second/strategy/d.md').latest_commit == git(second, 'rev-parse', 'main')
    output = import_folder(lib, {'e.md': b'# E\n'}, name='again')
    assert 'will register 1 file(s) in library' in output
    assert record_for('strategy/e.md') is not None
    _import_into(lib, 'second', {'d.md': b'# D\n', 'f.md': b'# F\n'})
    assert Artifact.objects.filter(file='git/second/strategy/f.md').exists()

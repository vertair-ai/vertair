"""
Definition Work Tracking (v8.1), REQ-14 — In Progress is set only when a
person starts a feature.

``in_progress.set_in_progress`` is the one function that sets a
specification; a person's start calls it (Reshape Features REQ-15). The
classification is applied to it directly. The other cases prove that nothing
else sets In Progress, through Core's real surfaces: a merge of a build brief
through ``/api/merge``, an agent's ``POST /artifacts/register`` of a brief,
and one run of ``manage.py library_reconcile --once``, while a step item made
through ``store.create_work_item`` links the brief and a Ready for Audit
specification; each is read back through the record read.
"""

from __future__ import annotations

import io
import json
import uuid
from types import SimpleNamespace

import pytest
from django.core.management import call_command
from django.db import transaction

from artifacts import events, in_progress
from artifacts.definition_steps import STEP_NAMESPACE, step_items
from artifacts.models import Artifact, ArtifactSupersession, apply_metadata
from library.management.commands import library_reconcile
from tests.artifacts_support import admin_client, without_status
from tests.test_library_access_support import AGENT, issue, record, register, status_call, typed_as, write_incoming
from tests.test_library_app_git import _host_commit
from tests.test_library_app_support import (  # noqa: F401 - lib and committed_lib are fixtures
    committed_lib, csrf, import_folder, lib, merge, person, record_for,
)
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from workitems import store

PROJECT = 'test-project'
STEP7 = STEP_NAMESPACE + 'lifecycleStep7'
STEP4 = STEP_NAMESPACE + 'lifecycleStep4'
PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'

FILES = {'brief.md': b'# Brief\n', 'a.md': b'# A\n', 'b.md': b'# B\n', 'prd.md': b'# PRD\n', 'plain.md': b'# plain\n'}


@pytest.fixture
def world(lib):  # noqa: F811
    """A library with a brief, two feature specifications, a PRD and an
    untyped file, all registered and typed through Core's status call. The
    specifications have no status, as those from before the Draft rule."""
    return _world(lib)


def _world(lib):  # noqa: F811
    import_folder(lib, FILES)
    admin = admin_client('typist')
    docs = {name: record_for(f'strategy/{name}') for name in ('brief.md', 'a.md', 'b.md', 'prd.md', 'plain.md')}
    for name, type_name in (('brief.md', BRIEF), ('a.md', FEATURE), ('b.md', FEATURE), ('prd.md', PRD)):
        assert status_call(docs[name].id, typed_as(type_name), client=admin).status_code == 200
        without_status(docs[name])
    lib.docs = docs
    return lib


def set_spec_status(artifact, status: str):
    """A person sets Draft, WIP or Ready for Audit; the other statuses are
    written directly, since no caller class may set them in v8.1."""
    if status in ('Draft', 'WIP', 'Ready for Audit'):
        client = person(f'p-{uuid.uuid4().hex[:6]}')
        response = client.post(f'/api/documents/{artifact.id}/status', data=json.dumps({'status': status}),
                               content_type='application/json', headers={'X-CSRFToken': csrf(client)})
        assert response.status_code == 200, response.content
    else:
        Artifact.objects.filter(pk=artifact.pk).update(status=status)


def make_item(type_, links, *, parent=None, status='ready'):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': f'item {type_}',
                            'status': status, 'artifactLinks': [str(a.id) for a in links],
                            **({'parentId': parent} if parent else {})}, actor='tester')
    return item_id


def pass_once() -> str:
    out = io.StringIO()
    call_command('library_reconcile', '--once', stdout=out)
    return out.getvalue()


def merge_brief_change(env) -> dict:
    (env.tree / 'strategy' / 'brief.md').write_bytes(FILES['brief.md'] + b'changed\n')
    client = person('merger')
    return merge(client, {}, token=csrf(client)).json()


def last(artifact) -> dict:
    return record(artifact.id)['statusHistory'][-1]


# -------------------------------------------------------- the namespace

def test_the_step_namespace_is_a_constant_and_matches_only_step_items(world):
    assert STEP_NAMESPACE == 'urn:vertair:ontology:'
    for work_type in ('version', 'task', 'story', 'spike'):
        assert not work_type.startswith(STEP_NAMESPACE)
    step = make_item(STEP7, [])
    for work_type in ('version', 'task', 'spike'):
        make_item(work_type, [])
    assert [i.pk for i in step_items()] == [step]


# -------------------------------------------------------- the one function: its classification

SET_STATUSES = [None, 'Draft', 'WIP', 'Ready for Audit', 'Audited']


@pytest.mark.parametrize('status', SET_STATUSES)
def test_each_unset_or_earlier_status_and_audited_becomes_in_progress_as_core(world, status):
    """REQ-14's first row, one status at a time."""
    a = world.docs['a.md']
    if status is not None:
        set_spec_status(a, status)

    assert in_progress.set_in_progress(a.pk) is True

    assert record(a.id)['status'] == 'In Progress'
    row = last(a)
    assert (row['actor'], row['previousStatus'], row['newStatus']) == ('platform:core', status, 'In Progress')


@pytest.mark.parametrize('status', ['In Progress', 'Delivered'])
def test_a_specification_already_in_progress_or_delivered_is_left_as_it_is(world, status):
    """REQ-14's second row, its two statuses."""
    a = world.docs['a.md']
    set_spec_status(a, status)

    assert in_progress.set_in_progress(a.pk) is False

    assert record(a.id)['status'] == status
    assert record(a.id)['statusHistory'] == []


def test_every_unset_or_earlier_status_and_audited_is_set_and_the_other_types_are_ignored(world):
    a, b = world.docs['a.md'], world.docs['b.md']
    set_spec_status(a, 'Draft')
    set_spec_status(b, 'Audited')

    results = {name: in_progress.set_in_progress(world.docs[name].pk)
               for name in ('brief.md', 'a.md', 'b.md', 'prd.md', 'plain.md')}

    assert results == {'brief.md': False, 'a.md': True, 'b.md': True, 'prd.md': False, 'plain.md': False}
    assert record(a.id)['status'] == 'In Progress' and record(b.id)['status'] == 'In Progress'
    assert record(b.id)['statusHistory'][-1]['previousStatus'] == 'Audited'
    for ignored in ('prd.md', 'plain.md', 'brief.md'):
        assert record(world.docs[ignored].id)['status'] is None
        assert record(world.docs[ignored].id)['statusHistory'] == []


def test_a_specification_retyped_while_the_function_waits_for_it_is_left_as_it_is(committed_lib):  # noqa: F811
    """Two real transactions: a retype commits while the function waits for
    the specification's row."""
    a = _world(committed_lib).docs['a.md']

    with transaction.atomic():
        apply_metadata(a.id, actor='one', document_type=PRD, status='Draft')
        thread, outcome = in_thread(lambda: in_progress.set_in_progress(a.pk))
        wait_for_a_blocked_backend()
        assert outcome == {}

    assert finish(thread, outcome) is False
    assert (record(a.id)['documentType'], record(a.id)['status']) == (PRD, 'Draft')


def test_an_unset_status_becomes_in_progress_with_a_null_previous_value(world):
    a = world.docs['a.md']
    assert in_progress.set_in_progress(a.pk) is True
    assert (last(a)['previousStatus'], last(a)['newStatus']) == (None, 'In Progress')


def test_a_delivered_specification_and_a_superseded_one_are_left_as_they_are(world):
    a, b = world.docs['a.md'], world.docs['b.md']
    set_spec_status(a, 'Delivered')
    set_spec_status(b, 'Ready for Audit')
    ArtifactSupersession.objects.create(superseding=world.docs['prd.md'], superseded=b, actor='typist')

    assert in_progress.set_in_progress(a.pk) is False
    assert in_progress.set_in_progress(b.pk) is False

    assert record(a.id)['status'] == 'Delivered' and record(b.id)['status'] == 'Ready for Audit'
    assert record(a.id)['statusHistory'] == [] and len(record(b.id)['statusHistory']) == 1


def test_the_function_joins_the_transaction_of_its_caller(world):
    """A caller whose transaction rolls back leaves the status unset."""
    a = world.docs['a.md']

    class RolledBack(Exception):
        pass

    with pytest.raises(RolledBack), transaction.atomic():
        assert in_progress.set_in_progress(a.pk) is True
        raise RolledBack

    assert record(a.id)['status'] is None and record(a.id)['statusHistory'] == []


# -------------------------------------------------------- nothing else sets In Progress

def linked_ready_for_audit(world):
    """A step item that links the brief and a Ready for Audit specification;
    returns the specification and its history's length."""
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    make_item(STEP7, [world.docs['brief.md'], a])
    return a, len(record(a.id)['statusHistory'])


def assert_as_it_was(a, rows):
    assert record(a.id)['status'] == 'Ready for Audit'
    assert len(record(a.id)['statusHistory']) == rows
    assert last(a)['newStatus'] == 'Ready for Audit'


def test_a_merge_of_a_linked_brief_through_the_library_api_changes_no_status(world):
    a, rows = linked_ready_for_audit(world)

    body = merge_brief_change(world)

    assert body['result'] == 'merged' and body['coreNotified'] == 'yes'
    assert_as_it_was(a, rows)


def test_an_agent_s_registration_of_a_linked_brief_changes_no_status(world, monkeypatch):
    """A newly registered brief has a new id, so no step item can link it
    beforehand: the step item (linking the brief and a Ready for Audit
    specification) is created at the instant the brief's row exists inside
    the registration's transaction, where the removed trigger ran."""
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    rows = len(record(a.id)['statusHistory'])
    real_record_upload = events.record_upload
    linked = []

    def link_then_record(artifact, *, created):
        if created and artifact.document_type_id == BRIEF:
            linked.append(make_item(STEP7, [artifact, a]))
        return real_record_upload(artifact, created=created)

    monkeypatch.setattr(events, 'record_upload', link_then_record)
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(world, AGENT, 'brief2.md'), documentType=BRIEF)

    assert response.status_code == 201
    assert len(linked) == 1
    assert_as_it_was(a, rows)


def test_one_run_of_library_reconcile_changes_no_status(world):
    """The run announces a commit of the brief that reached ``main`` outside
    Core, and sets nothing."""
    a, rows = linked_ready_for_audit(world)
    _host_commit(world, 'strategy/brief.md', FILES['brief.md'] + b'host\n')

    output = pass_once()

    assert '1 announced' in output
    assert 'in-progress' not in output
    assert_as_it_was(a, rows)


# -------------------------------------------------------- the loop's interval

class StopLoop(Exception):
    pass


@pytest.mark.parametrize('configured', [60, 1800, 7200])
def test_the_loop_runs_one_git_pass_and_waits_library_reconcile_seconds(settings, monkeypatch, configured):
    settings.LIBRARY_RECONCILE_SECONDS = configured
    sleeps, git_passes = [], []

    def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 3:
            raise StopLoop

    monkeypatch.setattr(library_reconcile, 'time', SimpleNamespace(monotonic=lambda: 0.0, sleep=sleep))
    monkeypatch.setattr(library_reconcile, 'reconcile_pass', lambda seen=None: git_passes.append(1) or (0, 0))
    monkeypatch.setattr(library_reconcile, 'close_old_connections', lambda: None)

    with pytest.raises(StopLoop):
        call_command('library_reconcile', stdout=io.StringIO())

    assert sleeps == [configured] * 3
    assert len(git_passes) == 3


def test_once_still_raises_the_error_of_a_failed_pass(monkeypatch):
    def explode(seen=None):
        raise RuntimeError('the pass failed')

    monkeypatch.setattr(library_reconcile, 'reconcile_pass', explode)
    with pytest.raises(RuntimeError, match='the pass failed'):
        call_command('library_reconcile', '--once', stdout=io.StringIO())

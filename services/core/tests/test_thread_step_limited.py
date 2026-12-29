"""
Quota-Aware Dispatch REQ-02, Core's part: a step can end as ``limited``.

Core's list of step outcomes, ``THREAD_STEP_OUTCOMES``, gains ``limited``,
and migration 0027 replaces the check ``ck_thread_step_outcome`` with one
that allows it. The store's check of a step's end reads the same list. An
unknown outcome is still refused, by the store and by the database.

Every call through the store goes through Core's HTTP routes with a
per-project token, as in ``test_thread_step_tokens.py``. Migration 0027 is
tested going back to 0026 and forward again, and going back with a
``limited`` step, which fails at the check and changes nothing.
"""

from __future__ import annotations

import json
import re
import uuid
from io import StringIO

import pytest
from django.core.management import call_command
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client
from django.utils import timezone

from library.auth import issue_project_token
from workitems import store
from workitems.models import THREAD_STEP_OUTCOMES, ThreadStep

PROJECT = 'test-project'

THREAD_TABLES = ('thread_lease', 'thread_value', 'thread_step', 'runtime_thread', 'project_token')

OUTCOMES = ('completed', 'failed', 'cancelled', 'limited')


@pytest.fixture
def threads_db(clean_db):
    """``clean_db``'s truncation, and the thread tables, which it does not
    list. TRUNCATE fires no row trigger, so it also clears ended steps."""
    with connection.cursor() as cursor:
        cursor.execute(f"TRUNCATE {', '.join(THREAD_TABLES)} CASCADE")
    yield


def work_item(project: str = PROJECT) -> str:
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'A runtime task',
                            'status': 'proposed'}, actor='tester')
    store.transition_status(item_id, 'in-progress', actor='tester')
    return str(item_id)


class Runtime:
    """A project's runtime as Core sees it: an HTTP client carrying the
    project's token."""

    def __init__(self, token: str):
        self.client = Client(HTTP_AUTHORIZATION=f'Bearer {token}')

    def call(self, method: str, path: str, body=None):
        data = json.dumps(body) if body is not None else ''
        return getattr(self.client, method)(path, data=data, content_type='application/json')

    def start_step(self, task_id, **body):
        return self.call('post', f'/a2a/tasks/{task_id}/steps', body)

    def end_step(self, task_id, step_id, body):
        return self.call('patch', f'/a2a/tasks/{task_id}/steps/{step_id}', body)

    def steps(self, task_id):
        return self.client.get(f'/a2a/tasks/{task_id}').json()['steps']


@pytest.fixture
def runtime(threads_db):
    return Runtime(issue_project_token(PROJECT)[1])


def started(runtime: Runtime) -> tuple[str, dict]:
    task = work_item()
    response = runtime.start_step(task, messageId='m-1', session='s-1')
    assert response.status_code == 201, response.content
    return task, response.json()


def check_definition() -> str:
    with connection.cursor() as cursor:
        cursor.execute(
            'SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c '
            "WHERE c.conname = 'ck_thread_step_outcome' AND c.conrelid = 'thread_step'::regclass"
        )
        (definition,) = cursor.fetchone()
    return definition


def check_outcomes() -> set[str]:
    """The words that the database's check allows as an outcome."""
    return set(re.findall(r"'([^']*)'::text", check_definition()))


# ---------------------------------------------------------------------------
# A step ends as limited
# ---------------------------------------------------------------------------

def test_a_step_ends_with_the_outcome_limited(runtime):
    task, step = started(runtime)
    detail = {'resetAt': '2026-12-29T12:00:00Z'}
    response = runtime.end_step(task, step['id'], {'outcome': 'limited', 'detail': detail})
    assert response.status_code == 200, response.content
    assert response.json()['outcome'] == 'limited'
    row = ThreadStep.objects.get(id=step['id'])
    assert row.outcome == 'limited' and row.ended_at is not None and row.detail == detail
    (read,) = runtime.steps(task)
    assert read['outcome'] == 'limited' and read['endedAt'] is not None


def test_a_limited_step_is_final(runtime):
    task, step = started(runtime)
    assert runtime.end_step(task, step['id'], {'outcome': 'limited'}).status_code == 200
    again = runtime.end_step(task, step['id'], {'outcome': 'completed'})
    assert again.status_code == 409, again.content
    assert again.json()['error'] == 'step-ended'
    assert ThreadStep.objects.get(id=step['id']).outcome == 'limited'


@pytest.mark.parametrize('outcome', ['completed', 'failed', 'cancelled'])
def test_the_earlier_outcomes_still_end_a_step(runtime, outcome):
    task, step = started(runtime)
    response = runtime.end_step(task, step['id'], {'outcome': outcome})
    assert response.status_code == 200, response.content
    assert ThreadStep.objects.get(id=step['id']).outcome == outcome


# ---------------------------------------------------------------------------
# An unknown outcome is still refused
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('outcome', ['paused', 'Limited', 'limit', '', None])
def test_the_store_refuses_an_unknown_outcome_and_leaves_the_step_open(runtime, outcome):
    task, step = started(runtime)
    response = runtime.end_step(task, step['id'], {'outcome': outcome})
    assert response.status_code == 400, response.content
    assert response.json()['error'] == 'invalid'
    row = ThreadStep.objects.get(id=step['id'])
    assert row.ended_at is None and row.outcome is None


@pytest.mark.parametrize('outcome', ['paused', 'Limited', 'limit', ''])
def test_the_database_refuses_an_unknown_outcome_written_past_the_store(runtime, outcome):
    task, step = started(runtime)
    with pytest.raises(IntegrityError, match='ck_thread_step_outcome'):
        with transaction.atomic():
            ThreadStep.objects.filter(id=step['id']).update(outcome=outcome, ended_at=timezone.now())
    row = ThreadStep.objects.get(id=step['id'])
    assert row.ended_at is None and row.outcome is None


def test_the_database_accepts_limited_written_past_the_store(runtime):
    task, step = started(runtime)
    ThreadStep.objects.filter(id=step['id']).update(outcome='limited', ended_at=timezone.now())
    assert ThreadStep.objects.get(id=step['id']).outcome == 'limited'


# ---------------------------------------------------------------------------
# The model's list and the constraint name the same outcomes
# ---------------------------------------------------------------------------

def test_the_model_list_and_the_check_name_the_same_outcomes(threads_db):
    assert THREAD_STEP_OUTCOMES == OUTCOMES
    assert check_outcomes() == set(THREAD_STEP_OUTCOMES)


def test_the_migrations_match_the_model(threads_db):
    # `makemigrations --check` exits non-zero when the model has a change
    # that no migration records.
    out = StringIO()
    call_command('makemigrations', 'workitems', '--check', '--dry-run', stdout=out, stderr=out)


# ---------------------------------------------------------------------------
# Migration 0027
# ---------------------------------------------------------------------------

def ended_step_row(step_id: str):
    with connection.cursor() as cursor:
        cursor.execute(
            'SELECT thread_id, seq, session, message_id, started_at, ended_at, outcome, stop, '
            'messages::text, tool_calls::text, tool_results::text, context::text, detail::text, tokens::text '
            'FROM thread_step WHERE id = %s',
            [step_id],
        )
        return cursor.fetchone()


def applied(name: str) -> bool:
    return ('workitems', name) in MigrationExecutor(connection).loader.applied_migrations


def migration_0027():
    executor = MigrationExecutor(connection)
    migration = executor.loader.get_migration_by_prefix('workitems', '0027')
    return executor, migration, executor.loader.graph.leaf_nodes('workitems')


def test_the_migration_goes_back_and_forward_and_changes_no_row(threads_db):
    runtime = Runtime(issue_project_token(PROJECT)[1])
    task, step = started(runtime)
    assert runtime.end_step(task, step['id'], {'outcome': 'completed', 'detail': {'turn': 'done'}}).status_code == 200
    before = ended_step_row(step['id'])

    executor, migration, forward = migration_0027()
    back = migration.dependencies
    assert back == [('workitems', '0026_thread_step_tokens')]
    try:
        executor.migrate(back)
        assert not applied('0027_thread_step_limited')
        assert check_outcomes() == {'completed', 'failed', 'cancelled'}
        assert ended_step_row(step['id']) == before
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert applied('0027_thread_step_limited')
    assert check_outcomes() == set(OUTCOMES)
    assert ended_step_row(step['id']) == before


def test_going_back_with_a_limited_step_fails_at_the_check_and_changes_nothing(threads_db):
    runtime = Runtime(issue_project_token(PROJECT)[1])
    task, step = started(runtime)
    assert runtime.end_step(task, step['id'], {'outcome': 'limited'}).status_code == 200
    before, definition = ended_step_row(step['id']), check_definition()

    executor, migration, forward = migration_0027()
    try:
        with pytest.raises(IntegrityError, match='ck_thread_step_outcome'):
            executor.migrate(migration.dependencies)
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert applied('0027_thread_step_limited')
    assert check_definition() == definition
    assert ended_step_row(step['id']) == before
    (read,) = runtime.steps(task)
    assert read['outcome'] == 'limited'

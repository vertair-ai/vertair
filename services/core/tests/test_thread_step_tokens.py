"""
Build Cost Telemetry REQ-02, Core's storage: a step's token counts.

The end of a step carries ``tokens``, ``{input, output, cacheWrite,
cacheRead, complete}`` or null. Core stores it in ``thread_step.tokens`` and
the step's view returns it. A missing field and null are unknown, which is
not four zeros. Any other form is refused 400 and leaves the step open.

Every call goes through Core's HTTP routes with a per-project token, as in
``test_v101_threads.py``, so each test exercises the URL routing, the token's
authentication, the view and the store. Migration 0026 is tested going back
to 0025 and forward again, as ``test_change_cursor_index.py`` does for 0022.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import Client

from library.auth import issue_project_token
from workitems import store
from workitems.models import ThreadStep

PROJECT = 'test-project'

THREAD_TABLES = ('thread_lease', 'thread_value', 'thread_step', 'runtime_thread', 'project_token')

COUNTS = {'input': 1200, 'output': 345, 'cacheWrite': 6789, 'cacheRead': 10}


@pytest.fixture
def threads_db(clean_db):
    """``clean_db``'s truncation, and the thread tables, which it does not
    list."""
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


# ---------------------------------------------------------------------------
# The counts are stored and returned unchanged
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('complete', [True, False])
def test_the_four_counts_are_stored_and_returned_unchanged(runtime, complete):
    task, step = started(runtime)
    tokens = {**COUNTS, 'complete': complete}
    response = runtime.end_step(task, step['id'], {'outcome': 'completed', 'tokens': tokens})
    assert response.status_code == 200, response.content
    assert response.json()['tokens'] == tokens
    assert ThreadStep.objects.get(id=step['id']).tokens == tokens
    (read,) = runtime.steps(task)
    assert read['tokens'] == tokens


def test_four_zeros_stay_zeros(runtime):
    task, step = started(runtime)
    zeros = {'input': 0, 'output': 0, 'cacheWrite': 0, 'cacheRead': 0, 'complete': True}
    response = runtime.end_step(task, step['id'], {'outcome': 'completed', 'tokens': zeros})
    assert response.status_code == 200, response.content
    assert response.json()['tokens'] == zeros
    (read,) = runtime.steps(task)
    assert read['tokens'] == zeros and read['tokens'] is not None


@pytest.mark.parametrize('body', [{'outcome': 'failed'}, {'outcome': 'failed', 'tokens': None}],
                         ids=['missing', 'null'])
def test_a_missing_field_and_null_read_as_null(runtime, body):
    task, step = started(runtime)
    response = runtime.end_step(task, step['id'], body)
    assert response.status_code == 200, response.content
    assert response.json()['tokens'] is None
    assert ThreadStep.objects.get(id=step['id']).tokens is None
    (read,) = runtime.steps(task)
    assert read['tokens'] is None and read['endedAt'] is not None


def test_a_step_that_has_not_ended_reads_as_null(runtime):
    # The start does not read tokens, even when the body carries them.
    task = work_item()
    step = runtime.start_step(task, messageId='m-1', tokens={**COUNTS, 'complete': True}).json()
    assert step['tokens'] is None
    (read,) = runtime.steps(task)
    assert read['tokens'] is None and read['endedAt'] is None


# ---------------------------------------------------------------------------
# A wrong form is refused 400 and the step stays open
# ---------------------------------------------------------------------------

def without(name: str) -> dict:
    return {k: v for k, v in {**COUNTS, 'complete': True}.items() if k != name}


WRONG_FORMS = {
    'a list': [1, 2, 3, 4],
    'a text': 'many',
    'a number': 12,
    'a boolean': True,
    'an empty object': {},
    'a boolean count': {**COUNTS, 'input': True, 'complete': True},
    'a false count': {**COUNTS, 'output': False, 'complete': True},
    'a fraction': {**COUNTS, 'cacheWrite': 1.5, 'complete': True},
    'a whole float': {**COUNTS, 'cacheRead': 2.0, 'complete': True},
    'a text count': {**COUNTS, 'input': '12', 'complete': True},
    'a negative count': {**COUNTS, 'output': -1, 'complete': True},
    'a null count': {**COUNTS, 'cacheRead': None, 'complete': True},
    'a text complete': {**COUNTS, 'complete': 'true'},
    'a number complete': {**COUNTS, 'complete': 1},
    'a null complete': {**COUNTS, 'complete': None},
    'no input': without('input'),
    'no output': without('output'),
    'no cacheWrite': without('cacheWrite'),
    'no cacheRead': without('cacheRead'),
    'no complete': without('complete'),
    'an extra key': {**COUNTS, 'complete': True, 'total': 8344},
}


@pytest.mark.parametrize('tokens', list(WRONG_FORMS.values()), ids=list(WRONG_FORMS))
def test_a_wrong_form_is_refused_and_leaves_the_step_open(runtime, tokens):
    task, step = started(runtime)
    response = runtime.end_step(task, step['id'], {'outcome': 'completed', 'tokens': tokens,
                                                   'detail': {'turn': 'late'}})
    assert response.status_code == 400, response.content
    assert response.json()['error'] == 'invalid'
    row = ThreadStep.objects.get(id=step['id'])
    assert row.ended_at is None and row.outcome is None and row.tokens is None and row.detail is None
    # The step can still be ended with a good form.
    good = {**COUNTS, 'complete': True}
    ended = runtime.end_step(task, step['id'], {'outcome': 'completed', 'tokens': good})
    assert ended.status_code == 200 and ended.json()['tokens'] == good


# ---------------------------------------------------------------------------
# Migration 0026
# ---------------------------------------------------------------------------

def tokens_column_exists() -> bool:
    with connection.cursor() as cursor:
        cursor.execute(
            'SELECT 1 FROM information_schema.columns '
            "WHERE table_schema = current_schema() AND table_name = 'thread_step' AND column_name = 'tokens'"
        )
        return cursor.fetchone() is not None


def ended_step_row(step_id: str):
    with connection.cursor() as cursor:
        cursor.execute(
            'SELECT thread_id, seq, session, message_id, started_at, ended_at, outcome, stop, '
            'messages::text, tool_calls::text, tool_results::text, context::text, detail::text '
            'FROM thread_step WHERE id = %s',
            [step_id],
        )
        return cursor.fetchone()


def test_the_migration_goes_back_and_forward_and_leaves_an_ended_step_unchanged_with_null(threads_db):
    runtime = Runtime(issue_project_token(PROJECT)[1])
    task, step = started(runtime)
    ended = runtime.end_step(task, step['id'], {'outcome': 'completed', 'detail': {'turn': 'done'}})
    assert ended.status_code == 200, ended.content
    before = ended_step_row(step['id'])

    executor = MigrationExecutor(connection)
    migration = executor.loader.get_migration_by_prefix('workitems', '0026')
    back, forward = migration.dependencies, executor.loader.graph.leaf_nodes('workitems')
    assert back == [('workitems', '0025_release_cut')]
    try:
        executor.migrate(back)
        assert not tokens_column_exists(), 'going back drops the column'
        assert ended_step_row(step['id']) == before
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert tokens_column_exists()
    assert ended_step_row(step['id']) == before
    assert ThreadStep.objects.get(id=step['id']).tokens is None
    (read,) = runtime.steps(task)
    assert read['tokens'] is None and read['detail'] == {'turn': 'done'}

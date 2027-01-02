"""Memory's test configuration.

The suite runs against the Postgres named by TEST_POSTGRES, else the shared
test PostgreSQL container on localhost:15432 (run_tests.sh exports the
connection); each test gets its own temporary harness volume and archive
under pytest's tmp_path, and a clock it moves by hand so REQ-06's 35-minute
interval is exercised without waiting for it.
"""

import os
from datetime import datetime, timedelta, timezone as dt_timezone


def apply_test_address(environ):
    """Points the suite at its Postgres.

    A test suite declared to the pipeline runs with its own Postgres, and is
    given its address in `TEST_POSTGRES`, `<host>:<port>`. When set, it
    replaces PGHOST and PGPORT. When unset or empty, they stay as they always
    were — whatever the caller exported, else Core's shared test Postgres on
    localhost:15432 — so a developer's own run does not change. The database
    is `memory` either way, unless the caller exported another. A value of any
    other shape stops the run: a suite pointed at the wrong address fails
    every test, and none of those failures says why."""
    value = environ.get('TEST_POSTGRES', '')
    if value:
        host, _, port = value.rpartition(':')
        if not host or not port.isdigit():
            raise SystemExit(f"conftest.py: TEST_POSTGRES must be <host>:<port>, and is {value!r}")
        environ['PGHOST'], environ['PGPORT'] = host, port
    else:
        environ.setdefault('PGHOST', 'localhost')
        environ.setdefault('PGPORT', '15432')
    environ.setdefault('PGUSER', 'workitem')
    environ.setdefault('PGPASSWORD', 'workitem')
    environ.setdefault('PGDATABASE', 'memory')


apply_test_address(os.environ)

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _semantic_selection_off(settings):
    """No memory-semantics serves the semantic query interface to the
    suite, so retrieval runs as V6's unless a test turns semantic selection
    on (with an interface of its own: tests/test_semantic_retrieval_support.py).
    The deployment's default is on (memory/settings.py; Semantic Retrieval
    REQ-08). Set per test, through pytest-django's ``settings``: pytest-django
    imports memory.settings before this file runs, so an environment default
    set here would come too late."""
    settings.MEMORY_SEMANTIC_SELECTION = 'off'


class Clock:
    def __init__(self):
        self.now = datetime(2026, 10, 12, 12, 0, tzinfo=dt_timezone.utc)

    def __call__(self):
        return self.now

    def advance(self, **kwargs):
        self.now += timedelta(**kwargs)


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def roots(tmp_path, settings):
    harness = tmp_path / 'harness'
    archive = tmp_path / 'archive'
    harness.mkdir()
    archive.mkdir()
    settings.MEMORY_HARNESS_ROOT = str(harness)
    settings.MEMORY_ARCHIVE_ROOT = str(archive)
    return harness, archive


@pytest.fixture
def copier(roots, clock):
    from archive.copier import Copier
    harness, archive = roots
    return Copier(harness_root=harness, archive_root=archive, clock=clock)

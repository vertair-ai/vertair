"""
Memory's tests take the address of their Postgres from the setting
TEST_POSTGRES (pipeline test suites, REQ-16 "What must change first").

A suite declared to the pipeline runs with its own Postgres and is given its
address, `<host>:<port>`. With the setting unset, Core's shared test Postgres
on localhost:15432 stays the default, so a developer's own run does not
change. The database is `memory` either way.

None of these tests touches a database. The conftest ones call its address
function on a plain dict. The script ones run a copy of run_tests.sh in a
temporary folder, beside a stand-in `.venv/bin/python` that only records the
environment it was given and a stand-in embedding model, so its preflight
passes.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

MEMORY_DIR = Path(__file__).resolve().parent.parent

# pytest has already imported services/memory/conftest.py, under this name.
conftest = sys.modules['conftest']


# ---------------------------------------------------------------------------
# conftest.py
# ---------------------------------------------------------------------------

def test_conftest_keeps_todays_address_when_the_setting_is_unset():
    environ = {}
    conftest.apply_test_address(environ)
    assert environ == {
        'PGHOST': 'localhost',
        'PGPORT': '15432',
        'PGUSER': 'workitem',
        'PGPASSWORD': 'workitem',
        'PGDATABASE': 'memory',
    }


def test_conftest_treats_an_empty_setting_as_unset():
    environ = {'TEST_POSTGRES': ''}
    conftest.apply_test_address(environ)
    assert (environ['PGHOST'], environ['PGPORT']) == ('localhost', '15432')


def test_conftest_keeps_what_the_caller_exported_when_the_setting_is_unset():
    environ = {'PGHOST': 'db', 'PGPORT': '5433'}
    conftest.apply_test_address(environ)
    assert (environ['PGHOST'], environ['PGPORT']) == ('db', '5433')
    assert environ['PGDATABASE'] == 'memory'


def test_conftest_reads_the_address_from_the_setting():
    environ = {
        'TEST_POSTGRES': 'suite-postgres:5432',
        # What a developer's shell might still carry: the setting wins.
        'PGHOST': 'localhost', 'PGPORT': '15432',
    }
    conftest.apply_test_address(environ)
    assert environ['PGHOST'] == 'suite-postgres'
    assert environ['PGPORT'] == '5432'
    assert environ['PGDATABASE'] == 'memory'


def test_conftest_splits_at_the_last_colon():
    environ = {'TEST_POSTGRES': '10.0.0.5:5432'}
    conftest.apply_test_address(environ)
    assert (environ['PGHOST'], environ['PGPORT']) == ('10.0.0.5', '5432')


@pytest.mark.parametrize('value', ['suite-postgres', 'suite-postgres:', ':5432', 'host:port'])
def test_conftest_refuses_an_address_that_is_not_host_and_port(value):
    with pytest.raises(SystemExit, match='TEST_POSTGRES must be <host>:<port>'):
        conftest.apply_test_address({'TEST_POSTGRES': value})


# ---------------------------------------------------------------------------
# run_tests.sh
# ---------------------------------------------------------------------------

STAND_IN_PYTHON = """#!/usr/bin/env bash
# Records each call and the connection it was given; prints nothing and
# exits 0, so the preflight's requirements check finds nothing missing.
printf 'args=%s PGHOST=%s PGPORT=%s PGDATABASE=%s\\n' \\
  "$*" "${PGHOST:-}" "${PGPORT:-}" "${PGDATABASE:-}" >> "$STAND_IN_LOG"
"""


@pytest.fixture
def script(tmp_path):
    """A copy of run_tests.sh in a folder of its own, with a stand-in
    virtualenv and a stand-in embedding model."""
    memory = tmp_path / 'memory'
    (memory / '.venv' / 'bin').mkdir(parents=True)
    shutil.copy2(MEMORY_DIR / 'run_tests.sh', memory / 'run_tests.sh')
    python = memory / '.venv' / 'bin' / 'python'
    python.write_text(STAND_IN_PYTHON)
    python.chmod(0o755)
    model = tmp_path / 'model'
    model.mkdir()
    (model / 'model.onnx').write_text('')
    (model / 'tokenizer.json').write_text('')
    return memory, model, tmp_path / 'python.log'


def run_script(script, **settings):
    memory, model, log = script
    env = {
        key: value for key, value in os.environ.items()
        if not key.startswith('PG') and key != 'TEST_POSTGRES'
    }
    env.update(MEMORY_EMBED_MODEL_DIR=str(model), STAND_IN_LOG=str(log), **settings)
    result = subprocess.run(
        ['bash', str(memory / 'run_tests.sh'), '-q'],
        env=env, capture_output=True, text=True, timeout=60,
    )
    calls = log.read_text().splitlines() if log.exists() else []
    return result, calls


def test_run_tests_keeps_todays_address_when_the_setting_is_unset(script):
    result, calls = run_script(script)
    assert result.returncode == 0, result.stderr
    assert calls[-1] == 'args=-m pytest -q PGHOST=localhost PGPORT=15432 PGDATABASE=memory'


def test_run_tests_reads_the_address_from_the_setting(script):
    result, calls = run_script(
        script, TEST_POSTGRES='suite-postgres:5432', PGHOST='localhost', PGPORT='15432',
    )
    assert result.returncode == 0, result.stderr
    assert calls[-1] == 'args=-m pytest -q PGHOST=suite-postgres PGPORT=5432 PGDATABASE=memory'


@pytest.mark.parametrize('value', ['suite-postgres', 'suite-postgres:', ':5432', 'host:port'])
def test_run_tests_refuses_an_address_that_is_not_host_and_port(script, value):
    result, calls = run_script(script, TEST_POSTGRES=value)
    assert result.returncode == 78
    assert f'run_tests.sh: TEST_POSTGRES must be <host>:<port>, and is "{value}"' in result.stderr
    assert not any(call.startswith('args=-m pytest') for call in calls)

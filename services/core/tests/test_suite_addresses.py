"""
Core's tests take their addresses from the settings TEST_POSTGRES and
TEST_REDIS (pipeline test suites, REQ-16 "What must change first").

A suite declared to the pipeline runs with its own Postgres and Redis and is
given their addresses, each `<host>:<port>`. With a setting unset, today's
fixed ports stay the default, so a developer's own run does not change. With
both set, run_tests.sh and its preflight start no container and take no lock.

None of these tests touches a database or a Redis. The conftest ones call its
address function on a plain dict. The script ones run copies of run_tests.sh
and preflight.sh in a temporary folder, beside a stand-in `.venv/bin/python`
that only records the environment it was given, and with a stand-in `docker`
first on PATH that records any call made to it.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

CORE_DIR = Path(__file__).resolve().parent.parent
REAL_LOCK = Path('/tmp/v4-wis-suite.lock')

# pytest has already imported services/core/conftest.py, under this name.
conftest = sys.modules['conftest']


# ---------------------------------------------------------------------------
# (a) conftest.py
# ---------------------------------------------------------------------------

def test_conftest_keeps_todays_addresses_when_the_settings_are_unset():
    environ = {}
    conftest.apply_test_addresses(environ)
    assert environ == {
        'PGHOST': 'localhost',
        'PGPORT': '15432',
        'REDIS_TEST_URL': 'redis://localhost:16399',
        'REDIS_URL': 'redis://localhost:16399',
    }


def test_conftest_keeps_what_the_caller_exported_when_the_settings_are_unset():
    environ = {'PGHOST': 'db', 'PGPORT': '5433', 'REDIS_TEST_URL': 'redis://cache:6380'}
    conftest.apply_test_addresses(environ)
    assert environ['PGHOST'] == 'db'
    assert environ['PGPORT'] == '5433'
    assert environ['REDIS_TEST_URL'] == 'redis://cache:6380'
    assert environ['REDIS_URL'] == 'redis://cache:6380'


def test_conftest_reads_both_addresses_from_the_settings():
    environ = {
        'TEST_POSTGRES': 'suite-postgres:5432',
        'TEST_REDIS': 'suite-redis:6379',
        # What a developer's shell might still carry: the settings win.
        'PGHOST': 'localhost', 'PGPORT': '15432', 'REDIS_URL': 'redis://localhost:16399',
    }
    conftest.apply_test_addresses(environ)
    assert environ['PGHOST'] == 'suite-postgres'
    assert environ['PGPORT'] == '5432'
    assert environ['REDIS_TEST_URL'] == 'redis://suite-redis:6379'
    assert environ['REDIS_URL'] == 'redis://suite-redis:6379'


def test_conftest_reads_each_setting_on_its_own():
    only_postgres = {'TEST_POSTGRES': '10.0.0.5:5432'}
    conftest.apply_test_addresses(only_postgres)
    assert (only_postgres['PGHOST'], only_postgres['PGPORT']) == ('10.0.0.5', '5432')
    assert only_postgres['REDIS_TEST_URL'] == 'redis://localhost:16399'

    only_redis = {'TEST_REDIS': '10.0.0.6:6379'}
    conftest.apply_test_addresses(only_redis)
    assert (only_redis['PGHOST'], only_redis['PGPORT']) == ('localhost', '15432')
    assert only_redis['REDIS_TEST_URL'] == 'redis://10.0.0.6:6379'


@pytest.mark.parametrize('value', ['suite-postgres', 'suite-postgres:', ':5432', 'host:port'])
def test_conftest_refuses_an_address_that_is_not_host_and_port(value):
    with pytest.raises(SystemExit, match='TEST_POSTGRES must be <host>:<port>'):
        conftest.apply_test_addresses({'TEST_POSTGRES': value})


# ---------------------------------------------------------------------------
# (b) run_tests.sh and preflight.sh
# ---------------------------------------------------------------------------

STAND_IN_PYTHON = """#!/usr/bin/env bash
# Records each call and the addresses it was given; prints nothing, so the
# preflight's requirements check finds nothing missing and its database
# check passes without reaching a database.
cat > /dev/null
{
  printf 'args=%s\\n' "$*"
  printf 'PGHOST=%s PGPORT=%s REDIS_TEST_URL=%s REDIS_URL=%s LOCK_STATE=%s\\n' \\
    "${PGHOST:-}" "${PGPORT:-}" "${REDIS_TEST_URL:-}" "${REDIS_URL:-}" "${PREFLIGHT_LOCK_STATE:-}"
} >> "$STAND_IN_LOG"
"""

STAND_IN_DOCKER = """#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >> "$DOCKER_LOG"
"""


@pytest.fixture
def scripts(tmp_path):
    """Copies of run_tests.sh and preflight.sh in a folder of their own, with
    a stand-in virtualenv, the static manifest the preflight looks for, and a
    stand-in `docker` first on PATH."""
    core = tmp_path / 'core'
    (core / '.venv' / 'bin').mkdir(parents=True)
    (core / 'staticfiles').mkdir()
    (core / 'staticfiles' / 'staticfiles.json').write_text('{}')
    for name in ('run_tests.sh', 'preflight.sh'):
        shutil.copy2(CORE_DIR / name, core / name)
    python = core / '.venv' / 'bin' / 'python'
    python.write_text(STAND_IN_PYTHON)
    python.chmod(0o755)

    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    docker = bin_dir / 'docker'
    docker.write_text(STAND_IN_DOCKER)
    docker.chmod(0o755)

    class Scripts:
        dir = core
        lock = tmp_path / 'suite.lock'
        python_log = tmp_path / 'python.log'
        docker_log = tmp_path / 'docker.log'

        def run(self, script, **settings):
            env = {
                k: v for k, v in os.environ.items()
                if k not in ('TEST_POSTGRES', 'TEST_REDIS', 'PGHOST', 'PGPORT', 'REDIS_TEST_URL', 'REDIS_URL')
            }
            env.update(
                PATH=f'{bin_dir}{os.pathsep}{os.environ["PATH"]}',
                V4_WIS_SUITE_LOCK=str(self.lock),
                STAND_IN_LOG=str(self.python_log),
                DOCKER_LOG=str(self.docker_log),
                PGDATABASE='workitem',
                **settings,
            )
            env.setdefault('PGUSER', 'workitem')
            env.setdefault('PGPASSWORD', 'workitem')
            return subprocess.run(['bash', str(core / script)], env=env, capture_output=True,
                                  text=True, timeout=60)

        def docker_calls(self):
            return self.docker_log.read_text().splitlines() if self.docker_log.exists() else []

        def python_calls(self):
            return self.python_log.read_text() if self.python_log.exists() else ''

    return Scripts()


DECLARED = {'TEST_POSTGRES': 'suite-postgres:5432', 'TEST_REDIS': 'suite-redis:6379'}


def test_preflight_with_both_settings_calls_no_docker_and_takes_no_lock(scripts):
    real_lock_existed = REAL_LOCK.exists()
    result = scripts.run('preflight.sh', PGHOST='suite-postgres', PGPORT='5432', **DECLARED)
    assert result.returncode == 0, result.stderr
    assert scripts.docker_calls() == []
    assert not scripts.lock.exists()
    if not real_lock_existed:
        assert not REAL_LOCK.exists()
    assert 'LOCK_STATE=declared' in scripts.python_calls()


def test_preflight_with_the_settings_unset_reads_the_lock_as_today(scripts):
    result = scripts.run('preflight.sh', PGHOST='localhost', PGPORT='15432')
    assert result.returncode == 0, result.stderr
    # `flock -n` creates the lock file, as it always has; nobody holds it.
    assert scripts.lock.exists()
    assert 'LOCK_STATE=free' in scripts.python_calls()
    # Today's preflight calls no docker either: it only prints docker commands
    # in its recovery text. The stand-in proves that is still so.
    assert scripts.docker_calls() == []


@pytest.mark.parametrize('only', ['TEST_POSTGRES', 'TEST_REDIS'])
def test_preflight_with_one_setting_unset_reads_the_lock_as_today(scripts, only):
    result = scripts.run('preflight.sh', PGHOST='localhost', PGPORT='15432', **{only: DECLARED[only]})
    assert result.returncode == 0, result.stderr
    assert scripts.lock.exists()
    assert 'LOCK_STATE=free' in scripts.python_calls()


def test_run_tests_passes_the_settings_addresses_on_and_takes_no_lock(scripts):
    result = scripts.run('run_tests.sh', **DECLARED)
    assert result.returncode == 0, result.stderr
    calls = scripts.python_calls()
    assert ('PGHOST=suite-postgres PGPORT=5432 REDIS_TEST_URL=redis://suite-redis:6379 '
            'REDIS_URL=redis://suite-redis:6379 LOCK_STATE=declared') in calls
    assert 'args=-m pytest' in calls
    assert scripts.docker_calls() == []
    assert not scripts.lock.exists()


def test_run_tests_keeps_todays_addresses_when_the_settings_are_unset(scripts):
    result = scripts.run('run_tests.sh')
    assert result.returncode == 0, result.stderr
    calls = scripts.python_calls()
    assert ('PGHOST=localhost PGPORT=15432 REDIS_TEST_URL=redis://localhost:16399 '
            'REDIS_URL=redis://localhost:16399 LOCK_STATE=free') in calls
    assert scripts.docker_calls() == []
    assert scripts.lock.exists()


def test_run_tests_refuses_an_address_that_is_not_host_and_port(scripts):
    result = scripts.run('run_tests.sh', TEST_REDIS='suite-redis')
    assert result.returncode == 78
    assert 'TEST_REDIS must be <host>:<port>' in result.stderr
    assert scripts.python_calls() == ''

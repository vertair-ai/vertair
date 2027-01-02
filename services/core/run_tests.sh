#!/usr/bin/env bash
# Runs the Django/pytest test suite against the real Postgres+Redis test
# containers (docker-compose.test.yml) and the installed modules under
# setup/modules (the core module's manifest is the roster). Mirrors the Node reference
# implementation's `npm test` invocation environment
# (test/helpers/testDb.js) — see conftest.py for the equivalent env-var
# defaults this script makes explicit instead of relying on.
set -euo pipefail
cd "$(dirname "$0")"

# A suite declared to the pipeline is given the addresses of its own services
# in TEST_POSTGRES and TEST_REDIS, each <host>:<port>. A set one replaces the
# address variables below; an unset one leaves them as they always were, so a
# developer's own run does not change. conftest.py reads the same two settings.
# With both set, preflight.sh takes no suite lock: see "declared" there.
split_address() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^(.+):([0-9]+)$ ]]; then
    printf 'run_tests.sh: %s must be <host>:<port>, and is "%s"\n' "$name" "$value" >&2
    exit 78
  fi
}
if [ -n "${TEST_POSTGRES:-}" ]; then
  split_address TEST_POSTGRES "$TEST_POSTGRES"
  PGHOST="${BASH_REMATCH[1]}"
  PGPORT="${BASH_REMATCH[2]}"
fi
if [ -n "${TEST_REDIS:-}" ]; then
  split_address TEST_REDIS "$TEST_REDIS"
  REDIS_TEST_URL="redis://${BASH_REMATCH[1]}:${BASH_REMATCH[2]}"
  REDIS_URL="$REDIS_TEST_URL"
fi

export PGHOST="${PGHOST:-localhost}"
export PGPORT="${PGPORT:-15432}"
export PGUSER="${PGUSER:-workitem}"
export PGPASSWORD="${PGPASSWORD:-workitem}"
export PGDATABASE="${PGDATABASE:-workitem}"
export REDIS_TEST_URL="${REDIS_TEST_URL:-redis://localhost:16399}"
export REDIS_URL="${REDIS_URL:-$REDIS_TEST_URL}"
export VERTAIR_MODULES_PATH="${VERTAIR_MODULES_PATH:-$(pwd)/../../setup/modules}"
export PROJECTS_CONFIG_PATH="${PROJECTS_CONFIG_PATH:-$(pwd)/../scrummaster/test/fixtures/projects.json}"

# Refuses the run with a named error, before pytest, when this worktree has not
# been set up or a killed run has wedged the shared test database — the two
# failures that arrive as exit 127, exit 4 or a database-setup error and look
# like anything but what they are. Exit 78, outside pytest's 0-5. Runs after
# the exports above because it uses them. See preflight.sh.
./preflight.sh

.venv/bin/python -m pytest "$@"

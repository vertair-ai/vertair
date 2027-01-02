#!/usr/bin/env bash
# Starts the pipeline's own container engine, in which declared test suites
# run (jenkins/docker-compose.yml's test-engine, Pipeline Test Suites REQ-06).
# scripts/init-jenkins.sh and scripts/setup-beta-vm.sh call it after they
# started Jenkins. Jenkins does not depend on the engine, so this script only
# warns when the engine does not start, and always exits 0: a declared test
# run then ends as an infrastructure failure.
#
# Before the first start it picks a free loop device for the engine's disk,
# the way scripts/init-project.sh picks one for a project's engine, and sets
# TEST_ENGINE_LOOP_DEVICE in the .env file. A device already set there is kept.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HQ_ENV="${HQ_ENV:-$HOME/vertair/.env}"
PROJECTS_DIR="${VERTAIR_PROJECTS_DIR:-$REPO_ROOT/projects}"

if [[ -f "$HQ_ENV" ]]; then
  # shellcheck source=/dev/null
  set -o allexport; source "$HQ_ENV"; set +o allexport
fi

# The number of a loop device that nothing uses and no project's compose file
# names. It searches upward from 0, while project setup searches downward from
# 7, so the two rarely want the same device.
free_loop() {
  local blocks="${VERTAIR_SYS_BLOCK_DIR:-/sys/block}" most n
  most="$(cat /sys/module/loop/parameters/max_loop 2>/dev/null || echo 8)"
  (( most >= 8 )) || most=8
  for n in $(seq 0 $((most - 1))); do
    [[ -d "$blocks/loop$n" && ! -e "$blocks/loop$n/loop/backing_file" ]] || continue
    if ! grep -Eqs "/dev/loop$n([^0-9]|\$)" "$PROJECTS_DIR"/*/docker-compose.yml; then echo "$n"; return 0; fi
  done
  return 1
}

if [[ -n "${TEST_ENGINE_LOOP_DEVICE:-}" ]]; then
  echo "  The test engine's disk keeps $TEST_ENGINE_LOOP_DEVICE (TEST_ENGINE_LOOP_DEVICE in $HQ_ENV)."
elif n="$(free_loop)"; then
  export TEST_ENGINE_LOOP_DEVICE="/dev/loop$n"
  printf '\nTEST_ENGINE_LOOP_DEVICE=%s\n' "$TEST_ENGINE_LOOP_DEVICE" >> "$HQ_ENV"
  echo "  TEST_ENGINE_LOOP_DEVICE=$TEST_ENGINE_LOOP_DEVICE set in $HQ_ENV, for the disk of the pipeline's test engine."
else
  echo "  ** This host has no free loop device for the disk of the pipeline's test engine, so vertair-test-engine" >&2
  echo "     does not start and a declared test run ends as an infrastructure failure. Load the module, now and at" >&2
  echo "     each start, or raise its max_loop option, then run scripts/start-test-engine.sh again:" >&2
  echo "       sudo modprobe loop && echo loop | sudo tee /etc/modules-load.d/loop.conf" >&2
  exit 0
fi

if docker compose -f "$REPO_ROOT/jenkins/docker-compose.yml" up -d --build test-engine; then
  echo "  The pipeline's test engine is started (vertair-test-engine)."
else
  echo "  ** The pipeline's test engine did not start; see the lines above. Jenkins runs without it. Correct the cause," >&2
  echo "     then run scripts/start-test-engine.sh again." >&2
fi
exit 0

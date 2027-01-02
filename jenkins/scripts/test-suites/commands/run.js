'use strict';

// `run`: Test runs it inside `timeout`. Runs the first round of the plan's
// suites (REQ-07, REQ-09) and writes .vertair-test-run/passed-suites.txt, the
// passed names in the declaration's order, separated by one space. It prints
// nothing of a suite's output: that goes to the suite's log.
//
// Exit 0 passed, or nothing to run; 1 a suite failed; 3 infrastructure
// failure; 64 when there is no plan.json.

const fs = require('node:fs');
const path = require('node:path');
const { RUN_DIR, EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { createEngine } = require('../engine');
const { stageLimitMinutes, expiresAt } = require('../limit');
const { runSuites } = require('../run');
const sweep = require('./sweep');
const { selectedSuites } = require('./limit');

const PASSED_FILE = 'passed-suites.txt';

function writePassed(cwd, names) {
  const file = path.join(cwd, RUN_DIR, PASSED_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, names.join(' '));
}

async function main(_args, env = {}, { cwd = process.cwd(), out = process.stdout, engine, host, clock } = {}) {
  const plan = readPlan(cwd);
  if (plan === null) {
    process.stderr.write('test-suites: run: there is no plan.json; run `plan` first\n');
    return EXIT.USAGE;
  }
  const suites = selectedSuites(plan);
  if (suites.length > 0 && !env.BUILD_TAG) {
    process.stderr.write('test-suites: run: BUILD_TAG is not set\n');
    return EXIT.USAGE;
  }
  if (suites.length === 0) {
    writePassed(cwd, []);
    return EXIT.PASSED;
  }

  const test = engine || createEngine('test');
  const now = clock ? () => clock.now() : Date.now;
  await sweep.main([], env, { out, engine: test, now });

  const labels = { run: env.BUILD_TAG, expires: expiresAt(now(), stageLimitMinutes(suites)) };
  const outcome = await runSuites({ engine: test, host: host || createEngine('host'), plan, labels, cwd, clock });

  writePassed(cwd, outcome.suites.filter((s) => s.status === 'passed').map((s) => s.name));
  if (outcome.infra) return EXIT.INFRASTRUCTURE;
  if (outcome.suites.some((s) => s.status === 'failed')) return EXIT.FAILED;
  return EXIT.PASSED;
}

module.exports = { main, PASSED_FILE };

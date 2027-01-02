'use strict';

// `run`: Test runs it inside `timeout`. Runs the plan's suites, the first
// round and the second attempts (REQ-07, REQ-09), and writes
// .vertair-test-run/passed-suites.txt, the passed names in the declaration's
// order, separated by one space; a pass on the second attempt counts. When a
// suite passed on the second attempt, it writes .vertair-test-run/description.txt,
// the build's description of REQ-09, one line. It prints nothing of a suite's
// output: that goes to the suite's log.
//
// Before any attempt it checks free disk and memory (REQ-11); when they are
// still short after one clean-up, every selected suite is `not tested`.
//
// Exit 0 passed, or nothing to run; 1 a suite failed; 3 infrastructure
// failure; 64 when there is no plan.json.

const fs = require('node:fs');
const path = require('node:path');
const { RUN_DIR, EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { createEngine } = require('../engine');
const { stageLimitMinutes, expiresAt } = require('../limit');
const { runSuites, notTestedOutcome, isPassed, PASSED_SECOND } = require('../run');
const { checkSpace } = require('../space');
const sweep = require('./sweep');
const { selectedSuites } = require('./limit');

const PASSED_FILE = 'passed-suites.txt';
const DESCRIPTION_FILE = 'description.txt';

// The build's description, word for word (REQ-09).
const description = (names) => `Tests passed on the second attempt: ${names.join(', ')}`;

function writeDescription(cwd, names) {
  const file = path.join(cwd, RUN_DIR, DESCRIPTION_FILE);
  if (names.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${description(names)}\n`);
}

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

  const hostEngine = host || createEngine('host');

  // Before any attempt: free disk and memory against the declared needs
  // (REQ-11). Still short after the clean-up, no suite runs.
  const short = await checkSpace({ engine: test, host: hostEngine, suites, now });
  let outcome;
  if (short) {
    out.write(`${short}\n`);
    outcome = notTestedOutcome(plan, short);
  } else {
    const labels = { run: env.BUILD_TAG, expires: expiresAt(now(), stageLimitMinutes(suites)) };
    outcome = await runSuites({ engine: test, host: hostEngine, plan, labels, cwd, clock });
  }

  writePassed(cwd, outcome.suites.filter((s) => isPassed(s.status)).map((s) => s.name));
  writeDescription(cwd, outcome.suites.filter((s) => s.status === PASSED_SECOND).map((s) => s.name));
  if (outcome.infra) return EXIT.INFRASTRUCTURE;
  if (outcome.suites.some((s) => s.status === 'failed')) return EXIT.FAILED;
  return EXIT.PASSED;
}

module.exports = { main, PASSED_FILE, DESCRIPTION_FILE };

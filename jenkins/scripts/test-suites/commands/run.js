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
// When the run's first call to the test engine cannot reach it, every
// selected suite is `not tested`, the engine's cause (REQ-12).
//
// It ends with the summary of REQ-13: written to test-evidence/summary.txt and
// printed as its last lines. A suite that failed both attempts makes the run a
// test failure, and the suites not tested keep their cause; otherwise any
// cause writes test-evidence/infrastructure with the first cause (REQ-12).
//
// Every printed line and every written file passes through `scrub` (REQ-14),
// and the suites' logs are scrubbed as each attempt ends (S/attempt.js). It
// writes test-evidence/evidence.json (REQ-14), also for a plan with no suite.
//
// Exit 0 passed, or nothing to run; 1 a suite failed; 3 infrastructure
// failure; 64 when there is no plan.json.

const fs = require('node:fs');
const path = require('node:path');
const { RUN_DIR, EVIDENCE_DIR, EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { createEngine } = require('../engine');
const { stageLimitMinutes, expiresAt } = require('../limit');
const { runSuites, notTestedOutcome, isPassed, PASSED_SECOND } = require('../run');
const { checkSpace } = require('../space');
const { writeInfrastructure, watchFirstCall, ENGINE_CAUSE } = require('../causes');
const { buildSummary } = require('../summary');
const { buildEvidence, writeEvidence } = require('../evidence');
const { secretValues, scrub, scrubbingWriter } = require('../scrub');
const sweep = require('./sweep');
const { selectedSuites } = require('./limit');

const PASSED_FILE = 'passed-suites.txt';
const SUMMARY_FILE = 'summary.txt';
const DESCRIPTION_FILE = 'description.txt';

// The build's description, word for word (REQ-09).
const description = (names) => `Tests passed on the second attempt: ${names.join(', ')}`;

function writeDescription(cwd, names, secrets) {
  const file = path.join(cwd, RUN_DIR, DESCRIPTION_FILE);
  if (names.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, scrub(`${description(names)}\n`, secrets));
}

function writePassed(cwd, names, secrets) {
  const file = path.join(cwd, RUN_DIR, PASSED_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, scrub(names.join(' '), secrets));
}

// Writes test-evidence/summary.txt and prints the summary as the last lines.
function writeSummary(cwd, out, raw, secrets) {
  const text = scrub(raw, secrets);
  const file = path.join(cwd, EVIDENCE_DIR, SUMMARY_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}\n`);
  out.write(`${text}\n`);
}

async function main(_args, env = {}, { cwd = process.cwd(), out: rawOut = process.stdout, engine, host, clock } = {}) {
  const secrets = secretValues(env);
  const out = scrubbingWriter(rawOut, secrets);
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
    // Nothing runs: no summary, as no requirement gives one for this run. The
    // evidence holds the plan's scope and cause, and every suite `not run`.
    writePassed(cwd, [], secrets);
    writeEvidence(cwd, buildEvidence({ plan, outcome: notTestedOutcome(plan, null) }), secrets);
    return EXIT.PASSED;
  }

  const test = watchFirstCall(engine || createEngine('test'));
  const now = clock ? () => clock.now() : Date.now;
  await sweep.main([], env, { out, engine: test, now });

  const hostEngine = host || createEngine('host');

  let outcome;
  if (test.noAnswer()) {
    // The run's first call, the sweep's, reached no engine (REQ-12).
    outcome = notTestedOutcome(plan, ENGINE_CAUSE);
  } else {
    // Before any attempt: free disk and memory against the declared needs
    // (REQ-11). Still short after the clean-up, no suite runs.
    const short = await checkSpace({ engine: test, host: hostEngine, suites, now });
    if (short) {
      out.write(`${short}\n`);
      outcome = notTestedOutcome(plan, short);
    } else {
      const labels = { run: env.BUILD_TAG, expires: expiresAt(now(), stageLimitMinutes(suites)) };
      outcome = await runSuites({ engine: test, host: hostEngine, plan, labels, cwd, clock });
    }
  }

  writePassed(cwd, outcome.suites.filter((s) => isPassed(s.status)).map((s) => s.name), secrets);
  writeDescription(cwd, outcome.suites.filter((s) => s.status === PASSED_SECOND).map((s) => s.name), secrets);
  writeEvidence(cwd, buildEvidence({ plan, outcome }), secrets);
  writeSummary(cwd, out, buildSummary({ plan, outcome, buildUrl: env.BUILD_URL, cwd }), secrets);
  // A suite that failed both attempts takes precedence over any cause.
  if (outcome.suites.some((s) => s.status === 'failed')) return EXIT.FAILED;
  const cause = outcome.infra || (outcome.suites.find((s) => s.status === 'not tested') || {}).reason;
  if (cause) {
    writeInfrastructure(cwd, scrub(cause, secrets));
    return EXIT.INFRASTRUCTURE;
  }
  return EXIT.PASSED;
}

module.exports = { main, PASSED_FILE, DESCRIPTION_FILE, SUMMARY_FILE };

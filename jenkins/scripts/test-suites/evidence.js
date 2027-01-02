'use strict';

// The evidence of a build (REQ-14): test-evidence/evidence.json, one object.
//
//   commit, tree, comparedCommit (or null), scope (`changed`, `every`, `none`
//   or `skipped`), cause, paths (each changed path with the suites it
//   selected), record (REQ-05's record for a skip, or null), result, and
//   suites: one entry per suite of the declaration, with name, command, image,
//   status, reason, selectedBy and attempts. Each attempt has number,
//   exitCode, durationSeconds, passed, failed, skipped, failing (names),
//   timedOut and log (the file's name).

const fs = require('node:fs');
const path = require('node:path');
const { EVIDENCE_DIR } = require('./paths');
const { scrubValue } = require('./scrub');

const EVIDENCE_FILE = 'evidence.json';

// The run's result in one word or phrase. No requirement gives its values;
// they follow the statuses of REQ-14 and the exit codes of `run`.
function resultOf(outcome, scope) {
  if (scope === 'skipped') return 'skipped';
  const suites = (outcome && outcome.suites) || [];
  if (suites.some((s) => s.status === 'failed')) return 'failed';
  if ((outcome && outcome.infra) || suites.some((s) => s.status === 'not tested')) return 'infrastructure failure';
  if (suites.every((s) => s.status === 'not run')) return 'nothing to run';
  return 'passed';
}

function attemptEntry(attempt) {
  const results = attempt.results || null;
  return {
    number: attempt.number,
    exitCode: attempt.exitCode === undefined ? null : attempt.exitCode,
    durationSeconds: attempt.durationSeconds || 0,
    passed: results ? results.passed : null,
    failed: results ? results.failed : null,
    skipped: results ? results.skipped : null,
    failing: results ? results.failing || [] : [],
    timedOut: Boolean(attempt.timedOut),
    log: attempt.log || null,
  };
}

// REQ-14's evidence.json object. `outcome` is runSuites' answer, with one
// entry per suite of the declaration. A suite that the outcome does not name
// is `not run`. `record` is REQ-05's record for a skip, otherwise null.
function buildEvidence({ plan, outcome, record = null, scope, result } = {}) {
  const entries = new Map((((outcome && outcome.suites) || [])).map((s) => [s.name, s]));
  const declared = (plan.declaration && plan.declaration.suites) || [];
  const theScope = scope || plan.scope;
  return {
    commit: plan.commit,
    tree: plan.tree,
    comparedCommit: plan.comparedCommit === undefined ? null : plan.comparedCommit,
    scope: theScope,
    cause: plan.cause === undefined ? null : plan.cause,
    paths: (plan.paths || []).map((p) => ({ path: p.path, suites: p.suites || [] })),
    record: record || null,
    result: result || resultOf(outcome, theScope),
    suites: declared.map((suite) => {
      const entry = entries.get(suite.name) || { status: 'not run', reason: null, selectedBy: null, attempts: [] };
      return {
        name: suite.name,
        command: suite.command,
        image: suite.image,
        status: entry.status,
        reason: entry.reason === undefined ? null : entry.reason,
        selectedBy: entry.selectedBy === undefined ? null : entry.selectedBy,
        attempts: (entry.attempts || []).map(attemptEntry),
      };
    }),
  };
}

// Writes test-evidence/evidence.json, every string scrubbed of `secrets`.
function writeEvidence(cwd, evidence, secrets = []) {
  const file = path.join(cwd, EVIDENCE_DIR, EVIDENCE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(scrubValue(evidence, secrets), null, 2)}\n`);
  return file;
}

module.exports = { buildEvidence, writeEvidence, EVIDENCE_FILE };

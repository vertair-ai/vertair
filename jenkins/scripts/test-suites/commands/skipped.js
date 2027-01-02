'use strict';

// `skipped --project <p>`: Resolve runs it after a successful check of the
// tested-tree record in a declared project (REQ-05). It reads
// .vertair-test-run/scope.txt, the suites the build would have run, and the
// record with `tested-tree.sh show <project>`. It writes
// test-evidence/evidence.json with `scope` `skipped` and the record: each suite
// of scope.txt is `not run` because it passed on the same tree, and every
// other suite is `not run` with the reason of a suite that is not selected.
// It writes test-evidence/summary.txt with the result `skipped`, and prints
// REQ-05's line. Every printed line and written file is scrubbed (REQ-14).
// Exit 0, any other on a failure.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EVIDENCE_DIR, RUN_DIR, EXIT } = require('../paths');
const { buildPlan } = require('../plan');
const { buildSummary } = require('../summary');
const { buildEvidence, writeEvidence } = require('../evidence');
const { secretValues, scrub } = require('../scrub');
const { projectArg } = require('./plan');

const SCOPE_FILE = 'scope.txt';
const SUMMARY_FILE = 'summary.txt';
const TESTED_TREE = path.join(__dirname, '..', '..', 'tested-tree.sh');

// The texts of REQ-05, word for word.
const SKIP_REASON = (record) => `passed on the same tree (record of commit ${record.commit}, recorded ${record.recorded})`;
const SKIP_LINE = (record) =>
  `Declared suites: skipped. Tree ${record.tree} passed ${record.suites.join(', ')} in commit ${record.commit}, recorded ${record.recorded}.`;

// The reason of a suite that is not selected, as S/run.js gives it.
function notSelectedReason(plan) {
  if (plan.scope === 'none' && plan.cause) return plan.cause;
  return 'no changed path selects it';
}

// The record's lines, as `tested-tree.sh show` prints them:
// {tree, commit, recorded, suites}.
function parseRecord(text) {
  const record = { tree: null, commit: null, recorded: null, suites: [] };
  for (const line of String(text).split('\n')) {
    const [key, ...rest] = line.trim().split(/\s+/);
    if (key === 'tree' || key === 'commit' || key === 'recorded') record[key] = rest[0] || null;
    else if (key === 'suites') record.suites = rest.filter(Boolean);
  }
  return record;
}

function showRecord(project, { cwd, env }) {
  return execFileSync('bash', [TESTED_TREE, 'show', project], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
}

function readScope(cwd) {
  const text = fs.readFileSync(path.join(cwd, RUN_DIR, SCOPE_FILE), 'utf8');
  return text.split(/\s+/).filter(Boolean);
}

async function main(args, env = {}, { cwd = process.cwd(), out = process.stdout, show = showRecord, lastPassed, git } = {}) {
  const project = projectArg(args);
  if (!project) {
    process.stderr.write('Usage: node test-suites.js skipped --project <p>\n');
    return EXIT.USAGE;
  }
  const secrets = secretValues(env);
  const scope = readScope(cwd);
  const record = parseRecord(show(project, { cwd, env }));
  if (!record.tree || !record.commit || !record.recorded) {
    process.stderr.write(`test-suites: skipped: the record of ${project} has no tree, commit or time\n`);
    return EXIT.INTERNAL;
  }
  const plan = buildPlan({ project, env, cwd, lastPassed, git });
  if (plan.declared === false || plan.valid === false) {
    process.stderr.write(`test-suites: skipped: ${project} has no valid declaration\n`);
    return EXIT.INTERNAL;
  }

  const skipped = new Set(scope);
  const outcome = {
    infra: null,
    suites: plan.declaration.suites.map((suite) => ({
      name: suite.name,
      status: 'not run',
      reason: skipped.has(suite.name) ? SKIP_REASON(record) : notSelectedReason(plan),
      selectedBy: null,
      attempts: [],
    })),
  };

  writeEvidence(cwd, buildEvidence({ plan, outcome, record, scope: 'skipped', result: 'skipped' }), secrets);
  const summary = scrub(buildSummary({ plan, outcome, result: 'skipped', buildUrl: env.BUILD_URL, cwd }), secrets);
  const file = path.join(cwd, EVIDENCE_DIR, SUMMARY_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${summary}\n`);
  out.write(`${scrub(SKIP_LINE(record), secrets)}\n`);
  return EXIT.PASSED;
}

module.exports = { main, parseRecord };

'use strict';

// `lock`: Test calls it in `waitUntil`. When plan.json says `full`, takes the
// install's full-run lock (REQ-10), its time the stage's limit plus 10
// minutes from now. While another build holds it, prints REQ-10's waiting line
// once per build, and marks that in .vertair-test-run/lock-waited.
//
// Exit 0 held or not needed, 1 wait, 2 on an error.

const fs = require('node:fs');
const path = require('node:path');
const { RUN_DIR, EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { stageLimitMinutes } = require('../limit');
const { takeLock } = require('../lock');
const { selectedSuites } = require('./limit');

const WAITED_FILE = 'lock-waited';
const MARGIN_MINUTES = 10;

// The waiting line, word for word (REQ-10).
const waitingLine = (buildUrl, time) =>
  `Declared suites: waiting for the full run of ${buildUrl} to end, at the latest at ${time}.`;

async function main(_args, env = {}, { cwd = process.cwd(), out = process.stdout, now = Date.now } = {}) {
  try {
    const plan = readPlan(cwd);
    if (plan === null || plan.full !== true) return EXIT.PASSED;
    const limit = stageLimitMinutes(selectedSuites(plan));
    const result = takeLock({
      home: env.JENKINS_HOME,
      buildTag: env.BUILD_TAG,
      buildUrl: env.BUILD_URL,
      expiresAt: now() + (limit + MARGIN_MINUTES) * 60 * 1000,
      now: now(),
    });
    if (result.held) return EXIT.PASSED;
    const waited = path.join(cwd, RUN_DIR, WAITED_FILE);
    // A holder still writing its record is named on the next call.
    if (result.holder && !fs.existsSync(waited)) {
      out.write(`${waitingLine(result.holder.buildUrl, result.holder.expiresAt)}\n`);
      fs.mkdirSync(path.dirname(waited), { recursive: true });
      fs.writeFileSync(waited, '');
    }
    return 1;
  } catch (err) {
    process.stderr.write(`test-suites: lock: ${String((err && err.message) || err).replace(/\s*\n\s*/g, ' ')}\n`);
    return EXIT.INVALID;
  }
}

module.exports = { main, WAITED_FILE };

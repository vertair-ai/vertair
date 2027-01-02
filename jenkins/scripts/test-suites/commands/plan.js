'use strict';

// `plan --project <p>`: Test runs it first. Writes .vertair-test-run/plan.json.
// For an invalid declaration, prints REQ-02's lines and writes them to
// test-evidence/summary.txt. Exit 0 declared, 10 not declared, 2 invalid.

const fs = require('node:fs');
const path = require('node:path');
const { EVIDENCE_DIR, RUN_DIR, EXIT } = require('../paths');
const { invalidLines } = require('../declaration');
const { buildPlan, writePlan, PLAN_FILE } = require('../plan');

// The project of `--project <p>`, or null when the words are not that.
function projectArg(args) {
  if (args.length !== 2 || args[0] !== '--project' || !args[1]) return null;
  return args[1];
}

async function main(args, env, { cwd = process.cwd(), out = process.stdout, lastPassed, git } = {}) {
  const project = projectArg(args);
  if (!project) {
    process.stderr.write('Usage: node test-suites.js plan --project <p>\n');
    return EXIT.USAGE;
  }
  fs.rmSync(path.join(cwd, RUN_DIR, PLAN_FILE), { force: true });
  const plan = buildPlan({ project, env, cwd, lastPassed, git });
  if (plan.declared === false) return EXIT.NOT_DECLARED;
  if (plan.valid === false) {
    const text = `${invalidLines(plan.errors).join('\n')}\n`;
    out.write(text);
    fs.mkdirSync(path.join(cwd, EVIDENCE_DIR), { recursive: true });
    fs.writeFileSync(path.join(cwd, EVIDENCE_DIR, 'summary.txt'), text);
    return EXIT.INVALID;
  }
  writePlan(plan, cwd);
  return EXIT.PASSED;
}

module.exports = { main, projectArg };

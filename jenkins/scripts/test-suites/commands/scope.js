'use strict';

// `scope --project <p>`: Resolve runs it in a branch build. Writes
// .vertair-test-run/scope.txt: the names of the suites the build would run,
// separated by one space, in the declaration's order, possibly none.
// Exit 0 declared, 10 not declared, 2 invalid, any other on a failure.

const fs = require('node:fs');
const path = require('node:path');
const { RUN_DIR, EXIT } = require('../paths');
const { buildPlan } = require('../plan');
const { projectArg } = require('./plan');

const SCOPE_FILE = 'scope.txt';

async function main(args, env, { cwd = process.cwd(), lastPassed, git } = {}) {
  const project = projectArg(args);
  if (!project) {
    process.stderr.write('Usage: node test-suites.js scope --project <p>\n');
    return EXIT.USAGE;
  }
  const file = path.join(cwd, RUN_DIR, SCOPE_FILE);
  fs.rmSync(file, { force: true });
  const plan = buildPlan({ project, env, cwd, lastPassed, git });
  if (plan.declared === false) return EXIT.NOT_DECLARED;
  if (plan.valid === false) return EXIT.INVALID;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, plan.selected.map((s) => s.name).join(' '));
  return EXIT.PASSED;
}

module.exports = { main };

'use strict';

// `limit`: prints the stage's limit in whole minutes (REQ-09), one line, from
// .vertair-test-run/plan.json. Exit 0; 64 when there is no plan.json.

const { EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { stageLimitMinutes } = require('../limit');

// The declaration's suites that the plan runs, in the declaration's order.
function selectedSuites(plan) {
  const names = new Set((plan.selected || []).map((s) => s.name));
  return plan.declaration.suites.filter((s) => names.has(s.name));
}

async function main(_args, _env, { cwd = process.cwd(), out = process.stdout } = {}) {
  const plan = readPlan(cwd);
  if (plan === null) {
    process.stderr.write('test-suites: limit: there is no plan.json; run `plan` first\n');
    return EXIT.USAGE;
  }
  out.write(`${stageLimitMinutes(selectedSuites(plan))}\n`);
  return EXIT.PASSED;
}

module.exports = { main, selectedSuites };

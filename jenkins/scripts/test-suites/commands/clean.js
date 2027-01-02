'use strict';

// `clean <BUILD_TAG>`: Test's `post { always }` step. Removes every container,
// network and volume labelled with this run (REQ-07). Without plan.json the
// build declared no run, so it does nothing and calls no engine. Exit 0, also
// when the engine does not answer; then it prints one line with the error.

const { EXIT } = require('../paths');
const { readPlan } = require('../plan');
const { createEngine } = require('../engine');
const { cleanRun } = require('../clean');

async function main(args, _env, { cwd = process.cwd(), out = process.stdout, engine } = {}) {
  if (args.length !== 1 || !args[0]) {
    process.stderr.write('Usage: node test-suites.js clean <BUILD_TAG>\n');
    return EXIT.USAGE;
  }
  if (readPlan(cwd) === null) return EXIT.PASSED;
  const { error } = await cleanRun(engine || createEngine('test'), args[0]);
  if (error) out.write(`test-suites: clean: the test engine did not answer: ${error}\n`);
  return EXIT.PASSED;
}

module.exports = { main };

'use strict';

// `sweep`: removes every container, network and volume whose
// `dev.vertair.test-expires` has passed (REQ-07). `run` calls it at its start,
// and the sweep job every 30 minutes. Exit 0, also when the engine does not
// answer; then it prints one line with the error.

const { EXIT } = require('../paths');
const { createEngine } = require('../engine');
const { sweepExpired } = require('../clean');

async function main(_args, _env, { out = process.stdout, engine, now = Date.now } = {}) {
  const { error } = await sweepExpired(engine || createEngine('test'), Math.floor(now() / 1000));
  if (error) out.write(`test-suites: sweep: the test engine did not answer: ${error}\n`);
  return EXIT.PASSED;
}

module.exports = { main };

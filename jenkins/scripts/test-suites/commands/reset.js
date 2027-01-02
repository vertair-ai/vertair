'use strict';

// `reset`: removes test-evidence/ and .vertair-test-run/ from the current
// folder, the root of the checkout. Resolve calls it first in every build.

const fs = require('node:fs');
const path = require('node:path');
const { EVIDENCE_DIR, RUN_DIR, EXIT } = require('../paths');

async function main(_args, _env, { cwd = process.cwd() } = {}) {
  for (const dir of [EVIDENCE_DIR, RUN_DIR]) {
    fs.rmSync(path.join(cwd, dir), { recursive: true, force: true });
  }
  return EXIT.PASSED;
}

module.exports = { main };

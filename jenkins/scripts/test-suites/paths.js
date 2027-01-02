'use strict';

// The names every track of the declared test suites relies on.

const EVIDENCE_DIR = 'test-evidence';
const RUN_DIR = '.vertair-test-run';
const DECLARATION_FILE = 'vertair-test-suites.json';

const EXIT = Object.freeze({
  PASSED: 0,
  FAILED: 1,
  INVALID: 2,
  INFRASTRUCTURE: 3,
  NOT_DECLARED: 10,
  USAGE: 64,
  INTERNAL: 70,
});

module.exports = { EVIDENCE_DIR, RUN_DIR, DECLARATION_FILE, EXIT };

'use strict';

// T1: a suite's result file (REQ-01).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseResults, readResults } = require('../scripts/test-suites/results');

const TEXT = [
  'pass login works',
  'pass logout works',
  'fail the cart keeps its items',
  'skip payment with a card',
  'pass search finds a word',
  'ok something else',
  '',
].join('\n');

test('three pass, one fail, one skip and one unreadable line give those counts and the failing name', () => {
  assert.deepEqual(parseResults(TEXT), {
    passed: 3,
    failed: 1,
    skipped: 1,
    failing: ['the cart keeps its items'],
    unreadable: 1,
  });
});

test('readResults reads the file, and gives null when it does not exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-results-'));
  try {
    const file = path.join(dir, 'results.txt');
    fs.writeFileSync(file, TEXT);
    assert.equal(readResults(file).passed, 3);
    assert.equal(readResults(path.join(dir, 'missing.txt')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

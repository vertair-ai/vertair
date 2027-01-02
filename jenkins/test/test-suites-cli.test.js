'use strict';

// T1: the runner's entry, jenkins/scripts/test-suites.js, with the commands
// `validate` and `reset`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ENTRY = path.join(__dirname, '..', 'scripts', 'test-suites.js');

function run(args, cwd) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ts-cli-'));
}

const VALID = {
  suites: [{ name: 'api', image: 'node:22', command: 'npm test', paths: ['services/api/'] }],
};

test('validate exits 0 for a valid file, by default vertair-test-suites.json', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'vertair-test-suites.json'), JSON.stringify(VALID));
    assert.equal(run(['validate'], dir).code, 0);
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify(VALID));
    assert.equal(run(['validate', 'other.json'], dir).code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validate exits 2 for an invalid file and prints the lines of REQ-02', () => {
  const dir = tempDir();
  try {
    const doc = { suites: [{ ...VALID.suites[0], image: 'node 22' }], shared: 'x' };
    fs.writeFileSync(path.join(dir, 'vertair-test-suites.json'), JSON.stringify(doc));
    const r = run(['validate'], dir);
    assert.equal(r.code, 2);
    assert.equal(
      r.stdout,
      [
        'Declared suites: the declaration is invalid. No suite ran.',
        'vertair-test-suites.json: suites[0].image: must be an image reference with no spaces.',
        'vertair-test-suites.json: shared: must be a list.',
        '',
      ].join('\n'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reset removes test-evidence/ and .vertair-test-run/', () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, 'test-evidence'));
    fs.writeFileSync(path.join(dir, 'test-evidence', 'summary.txt'), 'x');
    fs.mkdirSync(path.join(dir, '.vertair-test-run', 'results'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
    assert.equal(run(['reset'], dir).code, 0);
    assert.equal(fs.existsSync(path.join(dir, 'test-evidence')), false);
    assert.equal(fs.existsSync(path.join(dir, '.vertair-test-run')), false);
    assert.equal(fs.existsSync(path.join(dir, 'keep.txt')), true);
    assert.equal(run(['reset'], dir).code, 0, 'also when there is nothing to remove');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no command prints the usage and exits 0', () => {
  const r = run([], os.tmpdir());
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Usage: /);
});

test('an unknown command, or one whose module does not exist yet, exits 64', () => {
  assert.equal(run(['bogus'], os.tmpdir()).code, 64);
  assert.equal(run(['../paths'], os.tmpdir()).code, 64);
});

test('an error that escapes a command prints one line and exits 70', () => {
  const dir = tempDir();
  try {
    const r = run(['validate', 'missing.json'], dir);
    assert.equal(r.code, 70);
    assert.equal(r.stderr.trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

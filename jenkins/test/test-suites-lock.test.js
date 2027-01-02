'use strict';

// The full-run lock (REQ-10), with a temporary JENKINS_HOME.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writePlan } = require('../scripts/test-suites/plan');
const { takeLock, releaseLock } = require('../scripts/test-suites/lock');
const lock = require('../scripts/test-suites/commands/lock');
const unlock = require('../scripts/test-suites/commands/unlock');

const START = Date.parse('2027-01-02T10:00:00.000Z');

function suite(name) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [] };
}

function plan(full) {
  const suites = [suite('web'), suite('api')];
  return {
    commit: 'a'.repeat(40), tree: null, comparedCommit: null, scope: full ? 'every' : 'changed', cause: null, othersCount: 0, paths: [],
    selected: (full ? suites : suites.slice(0, 1)).map((s) => ({ name: s.name, selectedBy: null })),
    full, declaration: { suites },
  };
}

const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

// One build: its own workspace with plan.json, the shared JENKINS_HOME.
function build(home, number, full = true) {
  const cwd = tmp('t5b-ws-');
  writePlan(plan(full), cwd);
  const env = { JENKINS_HOME: home, BUILD_TAG: `jenkins-vertair-source-dev-${number}`, BUILD_URL: `https://jenkins.example/job/vertair-source/job/dev/${number}/` };
  const lines = [];
  const out = { write: (t) => lines.push(t) };
  return { cwd, env, lines, lock: (now = () => START) => lock.main([], env, { cwd, out, now }), unlock: () => unlock.main([], env) };
}

// Our own copy of REQ-10's line.
const WAITING = (url, time) => `Declared suites: waiting for the full run of ${url} to end, at the latest at ${time}.\n`;

test('(a) of two full runs that take the lock together, one holds it; the other waits, says so once, and holds it after unlock', async () => {
  const home = tmp('t5b-home-');
  const first = build(home, 1);
  const second = build(home, 2);
  const codes = await Promise.all([first.lock(), second.lock()]);
  assert.deepEqual(codes.slice().sort(), [0, 1], `exit codes ${codes}`);
  const [holder, waiter] = codes[0] === 0 ? [first, second] : [second, first];

  // Stage limit 10 + 20 + 10 = 40 minutes, plus 10.
  const expires = '2027-01-02T10:50:00.000Z';
  assert.equal(await waiter.lock(), 1);
  assert.equal(await waiter.lock(), 1);
  assert.deepEqual(waiter.lines, [WAITING(holder.env.BUILD_URL, expires)]);
  assert.ok(fs.existsSync(path.join(waiter.cwd, '.vertair-test-run', 'lock-waited')));
  assert.deepEqual(holder.lines, []);

  assert.equal(await holder.unlock(), 0);
  assert.equal(await waiter.lock(), 0);
  const record = JSON.parse(fs.readFileSync(path.join(home, 'vertair-full-test-run', 'holder.json'), 'utf8'));
  assert.deepEqual(record, { buildTag: waiter.env.BUILD_TAG, buildUrl: waiter.env.BUILD_URL, expiresAt: expires });
});

test('(b) a run that is not full takes no lock and exits 0, also beside a full run', async () => {
  const home = tmp('t5b-home-');
  const full = build(home, 1);
  const partial = build(home, 2, false);
  assert.equal(await full.lock(), 0);
  assert.equal(await partial.lock(), 0);
  assert.deepEqual(partial.lines, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'vertair-full-test-run', 'holder.json'), 'utf8')).buildTag, full.env.BUILD_TAG);

  const alone = tmp('t5b-home-');
  assert.equal(await build(alone, 3, false).lock(), 0);
  assert.ok(!fs.existsSync(path.join(alone, 'vertair-full-test-run')));
});

test('(c) a lock whose time has passed is taken over once; unlock by a build that does not hold it leaves it', async () => {
  const home = tmp('t5b-home-');
  const dead = build(home, 1);
  assert.equal(await dead.lock(), 0); // The build that a restart ended.

  const later = build(home, 2);
  const other = build(home, 3);
  assert.equal(await later.lock(() => START + 49 * 60 * 1000), 1, 'not yet past its time');
  const after = () => START + 51 * 60 * 1000;
  const codes = await Promise.all([later.lock(after), other.lock(after)]);
  assert.deepEqual(codes.slice().sort(), [0, 1], `exactly one takes it over: ${codes}`);
  const taker = codes[0] === 0 ? later : other;

  assert.equal(await dead.unlock(), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'vertair-full-test-run', 'holder.json'), 'utf8')).buildTag, taker.env.BUILD_TAG);
  assert.deepEqual(releaseLock({ home, buildTag: dead.env.BUILD_TAG }).released, false);
  assert.deepEqual(fs.readdirSync(home), ['vertair-full-test-run'], 'the dead lock is removed');

  // The module directly: the same take-over, once.
  const h2 = tmp('t5b-home-');
  assert.deepEqual(takeLock({ home: h2, buildTag: 'x', buildUrl: 'u', expiresAt: START, now: START - 1 }), { held: true });
  const waiting = takeLock({ home: h2, buildTag: 'y', buildUrl: 'v', expiresAt: START + 60000, now: START - 1 });
  assert.equal(waiting.held, false);
  assert.equal(waiting.holder.buildUrl, 'u');
  assert.deepEqual(takeLock({ home: h2, buildTag: 'y', buildUrl: 'v', expiresAt: START + 60000, now: START + 1 }), { held: true });
  assert.equal(takeLock({ home: h2, buildTag: 'z', buildUrl: 'w', expiresAt: START + 60000, now: START + 2 }).held, false);
});

test('lock exits 2 on an error, and unlock without a lock exits 0', async () => {
  const cwd = tmp('t5b-ws-');
  writePlan(plan(true), cwd);
  const errors = [];
  const write = process.stderr.write;
  process.stderr.write = (t) => errors.push(t);
  try {
    assert.equal(await lock.main([], { BUILD_TAG: 't' }, { cwd, out: { write() {} } }), 2);
  } finally {
    process.stderr.write = write;
  }
  assert.match(errors.join(''), /JENKINS_HOME is not set/);
  assert.equal(await unlock.main([], { JENKINS_HOME: tmp('t5b-home-'), BUILD_TAG: 't' }), 0);
});

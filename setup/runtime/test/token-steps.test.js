// A step's counts (Build Cost Telemetry REQ-02, R2): each place that ends a
// step sends `tokens`, the sums of the harness turns that ran for that step
// with `complete`, or null when unknown.
//
// These tests start no runtime and no Redis. The decision's turns run under
// the init program's stand-in, with the suite's harness stand-in on PATH only
// while a test runs, and their steps are recorded by an in-process recorder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SETUP_DIR, eventLines, tempDir, harnessHome, harnessTotals } from './support.js';
import { startFakeCore } from './fake-core.js';
import { stepTokens, zeroTokens } from '../prompt-side.ts';
import { decider } from '../decide.ts';

const require = createRequire(import.meta.url);
const snapshots = require(path.join(SETUP_DIR, 'dispatch-snapshot.js'));

const harness = harnessHome();
const home = tempDir('token-steps-');
after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(harness.dir, { recursive: true, force: true });
});

// The binding's output entry names where a closing event holds its totals.
const ENTRY = JSON.parse(fs.readFileSync(path.join(SETUP_DIR, 'binding', 'tables.json'), 'utf8')).output;
const nest = (keys, value) => keys.reduceRight((inner, key) => ({ [key]: inner }), value);

const ONE = { input: 10, output: 20, cacheWrite: 30, cacheRead: 40 };
const TWO = { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
const ZERO = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, complete: true };

test('BCT REQ-02: the helper gives four zeros for no turn, sums when all are known, partial sums, and null', () => {
  assert.deepEqual(stepTokens([]), ZERO);
  assert.deepEqual(zeroTokens(), ZERO);
  assert.deepEqual(stepTokens([ONE, TWO]), { input: 11, output: 22, cacheWrite: 33, cacheRead: 44, complete: true });
  assert.deepEqual(stepTokens([ONE]), { ...ONE, complete: true });
  assert.deepEqual(stepTokens([ONE, null]), { ...ONE, complete: false });
  assert.deepEqual(stepTokens([null, TWO, undefined]), { ...TWO, complete: false });
  assert.equal(stepTokens([null]), null);
  assert.equal(stepTokens([null, undefined]), null);
  assert.deepEqual(Object.keys(stepTokens([{ ...ONE, extra: 9 }])).sort(), ['cacheRead', 'cacheWrite', 'complete', 'input', 'output']);
});

test('BCT REQ-02: the fake Core keeps a step\'s counts, null when absent, and refuses any other form', async () => {
  const core = await startFakeCore();
  try {
    const token = core.addProject('p');
    core.addThread('T', 'p');
    const call = async (method, url, body) => {
      const res = await fetch(core.url + url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const start = async () => (await call('POST', '/a2a/tasks/T/steps', {})).body;
    const fresh = await start();
    assert.equal(fresh.tokens, null, 'a new step has null');
    assert.equal((await call('PATCH', `/a2a/tasks/T/steps/${fresh.id}`, { outcome: 'completed' })).body.tokens, null, 'an end without the field stores null');
    const kept = await start();
    const sent = { ...ONE, complete: false };
    assert.deepEqual((await call('PATCH', `/a2a/tasks/T/steps/${kept.id}`, { outcome: 'completed', tokens: sent })).body.tokens, sent);
    const unknown = await start();
    assert.equal((await call('PATCH', `/a2a/tasks/T/steps/${unknown.id}`, { outcome: 'failed', tokens: null })).body.tokens, null);
    for (const [what, tokens] of [
      ['four keys', { ...ONE }],
      ['a sixth key', { ...ONE, complete: true, extra: 1 }],
      ['a negative count', { ...ONE, input: -1, complete: true }],
      ['a count that is not whole', { ...ONE, input: 1.5, complete: true }],
      ['a string count', { ...ONE, input: '1', complete: true }],
      ['a complete that is not a boolean', { ...ONE, complete: 'yes' }],
      ['zero', 0],
      ['an array', []],
    ]) {
      const step = await start();
      const refused = await call('PATCH', `/a2a/tasks/T/steps/${step.id}`, { outcome: 'completed', tokens });
      assert.deepEqual([refused.status, refused.body.error], [400, 'invalid'], what);
      assert.equal(core.thread('T').steps.find(s => s.id === step.id).endedAt, null, `${what}: the step stays open`);
    }
  } finally {
    await core.close();
  }
});

// A recorder of the steps the runtime starts and ends.
function recorder() {
  const steps = [];
  return {
    steps,
    async startStep(threadId, body) {
      const step = { id: `S${steps.length + 1}`, threadId, ...body, ended: null };
      steps.push(step);
      return step;
    },
    async endStep(threadId, stepId, body) {
      const step = steps.find(s => s.id === stepId);
      step.ended = body;
      return step;
    },
  };
}

let threads = 0;
// Runs `fn` with the harness stand-in on PATH and the snapshot's source set,
// and puts both back after.
async function withStandIn(fn) {
  const saved = { PATH: process.env.PATH, TEST_RECORD: process.env.TEST_RECORD, VERTAIR_CHECKOUT_DIR: process.env.VERTAIR_CHECKOUT_DIR };
  const createSnapshot = snapshots.createSnapshot;
  snapshots.createSnapshot = (options = {}) => createSnapshot({ source: SETUP_DIR, ...options });
  Object.assign(process.env, { PATH: `${harness.bin}:${process.env.PATH}`, TEST_RECORD: harness.record, VERTAIR_CHECKOUT_DIR: '/nonexistent-checkout' });
  const error = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    snapshots.createSnapshot = createSnapshot;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

// A decision whose prompt makes the stand-in print `lines`.
async function decideWith(lines, models) {
  threads += 1;
  const threadId = `TOKEN-STEPS-${process.pid}-${threads}`;
  const core = recorder();
  const decide = decider({
    env: { core, project: 'token-steps', redisHost: 'nowhere', token: 't', timings: { turnWallMs: 30000, cancelGraceMs: 500 } },
    threadId, contextId: threadId, agentId: 'backend-agent', model: 'm',
  });
  const closing = { type: 'result', subtype: 'success', is_error: false, result: 'x', ...lines, ...(models ? nest(ENTRY.tokens.models, harnessTotals(models)) : {}) };
  const events = [{ type: 'system', subtype: 'init', claude_code_version: '9.9.9' }, closing];
  const outcome = await withStandIn(() => decide({ prompt: `STUB events ${eventLines(events)}`, schema: { type: 'object' } }).then(
    answer => ({ answer }), err => ({ error: err.message })));
  assert.equal(core.steps.length, 1, 'one step: the decision\'s own');
  return { outcome, step: core.steps[0] };
}

test('BCT REQ-02: a completed decision ends its own step with its turn\'s counts', async () => {
  const { outcome, step } = await decideWith({ structured_output: { pick: 'a' } }, { m: ONE });
  assert.deepEqual(outcome, { answer: { pick: 'a' } });
  assert.equal(step.ended.outcome, 'completed');
  assert.deepEqual(step.ended.tokens, { ...ONE, complete: true });
});

test('BCT REQ-02: a decision that fails ends its step with its turn\'s counts', async () => {
  // A closing event with counts and no answer: the decision fails.
  const { outcome, step } = await decideWith({}, { m: TWO });
  assert.match(outcome.error, /decide\(\) failed/);
  assert.equal(step.ended.outcome, 'failed');
  assert.deepEqual(step.ended.tokens, { ...TWO, complete: true });
});

test('BCT REQ-02: a decision whose turn has unknown counts ends its step with null', async () => {
  const { step } = await decideWith({ structured_output: { pick: 'a' } }, undefined);
  assert.equal(step.ended.outcome, 'completed');
  assert.equal(step.ended.tokens, null);
});

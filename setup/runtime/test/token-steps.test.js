// A step's counts (Build Cost Telemetry REQ-02, R2): each place that ends a
// step sends `tokens`, the sums of the harness turns that ran for that step
// with `complete`, or null when unknown.
//
// These tests start no runtime and no Redis. The first decision tests run
// their turns under the init program's stand-in, with the suite's harness
// stand-in on PATH only while a test runs, and their steps are recorded by an
// in-process recorder. The others run each dispatch through
// test/loop-driver.ts against the fake Core, under the conformance stand-in
// (stubHome), and read the steps the fake Core kept.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  dispatchPrompt, eventLines, GLOBAL_MODULES, HARNESS_COMMAND, harnessHome, harnessTotals, removeScratch, SETUP_DIR, taskEnvelope, tempDir,
  TEST_MODULES, tokensDirective,
} from './support.js';
import { stubHome } from '../conformance/support.js';
import { createCoreClient } from '../core-client.ts';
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
  removeScratch();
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

const DRIVER = path.join(import.meta.dirname, 'loop-driver.ts');
const THREE = { input: 100, output: 200, cacheWrite: 300, cacheRead: 400 };
const known = counts => ({ ...counts, complete: true });
const plus = (...all) => all.reduce((sum, t) => Object.fromEntries(Object.keys(ONE).map(k => [k, sum[k] + t[k]])));

// The lines of one turn, which ends with `counts`, or with none when they are
// undefined, and with `answer` as its structured answer when it has one.
const turnLines = (counts, answer) => [
  { type: 'system', subtype: 'init', claude_code_version: '0.0.0-stand-in' },
  {
    type: 'result', subtype: 'success', is_error: false, result: 'done',
    ...(answer === undefined ? {} : { structured_output: answer }),
    ...(counts ? nest(ENTRY.tokens.models, harnessTotals({ m: counts })) : {}),
  },
].map(event => JSON.stringify(event));

// A harness stand-in whose turns, coding or structured, print the entries of
// `turns` in order: the n-th turn started prints the n-th list of lines.
function inOrder(home, turns) {
  const list = path.join(home.dir, 'turns.json');
  fs.writeFileSync(list, JSON.stringify(turns));
  fs.writeFileSync(path.join(home.bin, HARNESS_COMMAND), `#!/usr/bin/env node
const fs = require('fs');
fs.readFileSync(0);
const list = ${JSON.stringify(list)};
const [next, ...rest] = JSON.parse(fs.readFileSync(list, 'utf8'));
fs.writeFileSync(list, JSON.stringify(rest));
fs.writeSync(1, next.map(line => line + '\\n').join(''));
`, { mode: 0o755 });
  return () => JSON.parse(fs.readFileSync(list, 'utf8')).length;
}

// Runs one dispatch to `agent` through the loop driver. `turns` replaces the
// scripted answers by inOrder()'s stand-in; `before` runs ahead of it, with
// the envelope and a client of Core; `envelopeOf` changes the envelope.
async function dispatch(agent, body, { answers = [], turns, tools = ['read-file'], extra = [], timings, inject = [], before, envelopeOf = e => e } = {}) {
  const core = await startFakeCore();
  try {
    const project = `token-steps-${crypto.randomUUID().slice(0, 8)}`;
    const token = core.addProject(project);
    const taskId = crypto.randomUUID();
    core.addThread(taskId, project);
    const home = stubHome(answers);
    const left = turns ? inOrder(home, turns) : () => 0;
    const envelope = envelopeOf(taskEnvelope(project, taskId, dispatchPrompt(body, { agent, tools, extra })));
    await before?.(envelope, createCoreClient({ baseUrl: core.url, token }));
    const messages = inject.map(text => ({ kind: 'message', messageId: crypto.randomUUID(), taskId, role: 'user', parts: [{ kind: 'text', text }] }));
    const result = path.join(home.dir, 'reports.json');
    await new Promise((resolve, reject) => {
      const plan = { coreUrl: core.url, token, project, dispatches: [{ envelope, inject: messages }], ...(timings ? { timings } : {}) };
      const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), DRIVER, JSON.stringify(plan), result], {
        env: {
          ...process.env, VERTAIR_CHECKOUT_DIR: '/nonexistent-checkout', NODE_PATH: GLOBAL_MODULES, PATH: `${home.bin}:${process.env.PATH}`,
          HOME: path.join(home.dir, 'home'), TMPDIR: home.tmp, TEST_RECORD: home.record, STUB_ANSWERS: home.script,
          VERTAIR_CORE_URL: core.url, PROJECT_NAME: project, VERTAIR_MODULES_PATH: TEST_MODULES,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr.on('data', c => { err += c; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
      child.on('exit', code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`the loop driver exited ${code}:\n${err}`)); else resolve();
      });
    });
    assert.equal(left(), 0, 'every listed turn ran');
    const steps = core.thread(taskId).steps;
    assert.ok(steps.every(s => s.endedAt), 'every step has ended');
    return {
      steps, thread: id => core.thread(id),
      turn: steps.find(s => s.session === envelope.messageId && s.detail?.turn === 1),
      ofKind: kind => steps.filter(s => s.detail?.kind === kind),
    };
  } finally {
    await core.close();
  }
}

test('BCT REQ-02: a coding turn\'s step holds the four counts of its closing event, over its models', async () => {
  for (const agent of ['backend-agent', 'ns-agent']) {
    const { turn } = await dispatch(agent, `${tokensDirective({ a: ONE, b: TWO })}\nwork`);
    assert.equal(turn.outcome, 'completed', agent);
    assert.deepEqual(turn.tokens, known(plus(ONE, TWO)), agent);
  }
});

test('BCT REQ-02: a failed coding turn that printed its counts keeps them, and a turn with none has null', async () => {
  const failed = await dispatch('backend-agent', `${tokensDirective({ m: ONE })}\nSTUB exit 1\nwork`);
  assert.equal(failed.turn.outcome, 'failed');
  assert.deepEqual(failed.turn.tokens, known(ONE));
  const without = await dispatch('backend-agent', 'work');
  assert.equal(without.turn.outcome, 'completed');
  assert.equal(without.turn.tokens, null);
});

test('BCT REQ-02: a cancelled turn that printed no closing event has null, not zeros', async () => {
  const { turn } = await dispatch('backend-agent', `${tokensDirective({ m: ONE })}\nSTUB sleep 30000\nwork`, { timings: { turnWallMs: 1000 } });
  assert.deepEqual([turn.outcome, turn.detail.reason], ['cancelled', 'timeout']);
  assert.equal(turn.tokens, null);
});

test('BCT REQ-02: in a prompt-backed session each turn counts once, on its own step, and the outer step has zeros', async () => {
  const { steps, turn, ofKind } = await dispatch('prompt-agent', 'work', {
    tools: ['add-numbers', 'summarize'],
    answers: [
      {
        events: turnLines(ONE, {
          text: 'calling', toolCalls: [{ name: 'add-numbers', args: { a: 1, b: 2 } }, { name: 'summarize', args: { subject: 'the brief' } }, { name: 'add-numbers', args: { a: 3, b: 4 } }],
        }),
      },
      { match: 'Summarize the brief', events: turnLines(TWO, { text: 'a summary' }) },
      { events: turnLines(THREE, { text: 'done' }) },
    ],
  });
  assert.equal(turn.outcome, 'completed');
  assert.deepEqual(ofKind('model').map(s => s.tokens), [known(ONE), known(THREE)]);
  assert.deepEqual(ofKind('tool').map(s => [s.detail.name, s.tokens]), [['add-numbers', ZERO], ['summarize', known(TWO)], ['add-numbers', ZERO]]);
  assert.deepEqual(turn.tokens, ZERO);
  assert.deepEqual(plus(...steps.map(s => s.tokens)), plus(ONE, TWO, THREE), 'the steps\' sum is the three turns\' sum');
});

test('BCT REQ-02: a failed model call keeps its counts on the model\'s step, and the outer step has zeros', async () => {
  const { turn, ofKind } = await dispatch('prompt-agent', 'work', { tools: [], answers: [{ events: turnLines(ONE), exit: 1 }] });
  assert.equal(turn.outcome, 'failed');
  assert.deepEqual(ofKind('model').map(s => [s.outcome, s.tokens]), [['failed', known(ONE)]]);
  assert.deepEqual(turn.tokens, ZERO);
});

test('BCT REQ-02: a prompt tool whose turn fails keeps the turn\'s counts on the tool\'s step', async () => {
  const { ofKind } = await dispatch('prompt-agent', 'work', {
    tools: ['summarize'],
    answers: [
      { events: turnLines(ONE, { text: 'calling', toolCalls: [{ name: 'summarize', args: { subject: 'the brief' } }] }) },
      { match: 'Summarize the brief', events: turnLines(TWO), exit: 1 },
      { events: turnLines(THREE, { text: 'done' }) },
    ],
  });
  const [tool] = ofKind('tool');
  assert.equal(tool.toolResults[0].status, 'error');
  assert.deepEqual(tool.tokens, known(TWO));
});

test('BCT REQ-02: a handler\'s step holds the sum of its turns, and the known part when one is unknown', async () => {
  const both = await dispatch('listed-turns-agent', 'RUN turn turn', { turns: [turnLines(ONE), turnLines(TWO)] });
  assert.equal(both.turn.outcome, 'completed');
  assert.deepEqual(both.turn.tokens, known(plus(ONE, TWO)));
  for (const turns of [[turnLines(ONE), turnLines()], [turnLines(), turnLines(ONE)]]) {
    const { turn } = await dispatch('listed-turns-agent', 'RUN turn turn', { turns });
    assert.deepEqual(turn.tokens, { ...ONE, complete: false });
  }
});

test('BCT REQ-02: a handler that throws after its turns keeps their counts, and one that ran none has zeros', async () => {
  const after = await dispatch('listed-turns-agent', 'RUN turn turn throw', { turns: [turnLines(ONE), turnLines(TWO)] });
  assert.deepEqual([after.turn.outcome, after.turn.detail.reason], ['failed', 'handler_error']);
  assert.deepEqual(after.turn.tokens, known(plus(ONE, TWO)));
  const none = await dispatch('throwing-agent', 'work');
  assert.equal(none.turn.detail.reason, 'handler_error');
  assert.deepEqual(none.turn.tokens, ZERO);
});

test('BCT REQ-02: a decision made in a handler counts on its own step only', async () => {
  const { turn, ofKind } = await dispatch('listed-turns-agent', 'RUN turn decide', { turns: [turnLines(ONE), turnLines(TWO, { choice: 'a' })] });
  assert.equal(turn.outcome, 'completed');
  assert.deepEqual(ofKind('decision').map(s => s.tokens), [known(TWO)]);
  assert.deepEqual(turn.tokens, known(ONE));
});

test('BCT REQ-02: a child\'s turn counts on the child\'s own step, and its message to the parent has zeros', async () => {
  const { steps, turn, ofKind, thread } = await dispatch('limit-parent-agent', 'start a helper', {
    tools: [],
    answers: [
      { events: turnLines(ONE, { text: 'creating', toolCalls: [{ name: 'subagent_create', args: { as: 'limited-helper', message: tokensDirective({ m: TWO }) } }] }) },
      { events: turnLines(ONE, { text: 'done' }) },
      // The child's message, when it reaches the running session, is one more
      // turn of it.
      { events: turnLines(ONE, { text: 'noted' }) },
    ],
  });
  const told = steps.flatMap(s => s.messages || []).find(m => m.metadata?.subagent);
  assert.ok(told, 'the parent has the child\'s message');
  const child = thread(told.metadata.subagent.id).steps.find(s => s.detail?.turn === 1);
  assert.equal(child.outcome, 'completed');
  assert.deepEqual(child.tokens, known(TWO));
  assert.deepEqual(turn.tokens, ZERO);
  assert.ok(ofKind('model').every(s => s.tokens.input === ONE.input), 'no parent step holds the child\'s counts');
  for (const s of [...ofKind('tool'), ...ofKind('queued')]) assert.deepEqual(s.tokens, ZERO);
});

test('BCT REQ-02: a message kept at the turn cap has zeros', async () => {
  const { ofKind, turn } = await dispatch('backend-agent', `${tokensDirective({ m: ONE })}\nSTUB sleep 800\nwork`, { extra: ['Max session turns: 1'], inject: ['one', 'two'] });
  assert.equal(turn.stop, 'turn-cap');
  assert.deepEqual(turn.tokens, known(ONE));
  assert.deepEqual(ofKind('queued').map(s => s.tokens), [ZERO, ZERO]);
});

test('BCT REQ-02: a message a prompt-backed session drains has zeros', async () => {
  const { ofKind } = await dispatch('prompt-agent', 'work', {
    tools: ['add-numbers'], inject: ['one more thing'],
    answers: [
      { sleepMs: 800, events: turnLines(ONE, { text: 'adding', toolCalls: [{ name: 'add-numbers', args: { a: 1, b: 2 } }] }) },
      { events: turnLines(TWO, { text: 'done' }) },
    ],
  });
  assert.deepEqual(ofKind('queued').map(s => [s.messages.length, s.tokens]), [[1, ZERO]]);
  assert.deepEqual(ofKind('model').map(s => s.tokens), [known(ONE), known(TWO)]);
});

test('BCT REQ-02: a dispatch that starts no turn has zeros', async () => {
  const unusable = await dispatch('backend-agent', 'work', { envelopeOf: e => ({ ...e, payload: { ...e.payload, parts: [] } }) });
  assert.equal(unusable.turn.outcome, 'failed');
  assert.deepEqual(unusable.turn.tokens, ZERO);
  const unknown = await dispatch('ghost-agent', 'work');
  assert.equal(unknown.turn.detail.reason, 'unknown_agent');
  assert.deepEqual(unknown.turn.tokens, ZERO);
});

test('BCT REQ-02: a step that a lost session left open ends with null', async () => {
  const { steps } = await dispatch('backend-agent', `${tokensDirective({ m: ONE })}\nwork`, {
    before: ({ taskId, messageId }, client) => client.startStep(taskId, { messageId, session: messageId, detail: { turn: 1 } }),
  });
  assert.deepEqual(steps.map(s => [s.outcome, s.detail.reason, s.tokens]), [['failed', 'interrupted', null]]);
});

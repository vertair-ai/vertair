// A limit stop's step and report (Quota-Aware Dispatch REQ-02 steps, REQ-03,
// REQ-04's runtime item; track R4): a limited turn ends its step `limited`
// with `resetAt` stored before the report, a missing or unusable reset time
// gives the turn's end plus the runtime's default wait, a redelivered
// dispatch repeats the report from the stored step without a harness, and a
// limit inside a handler, a decision, a prompt tool or a child is carried as
// the requirement says.
//
// Until the binding's real entry has its limit fields (R5), each dispatch
// runs through test/loop-driver.ts with the binding's output entry plus a
// `limit` of invented field names, against the fake Core, under the
// conformance stand-in (stubHome). A coding turn prints the stop with
// `STUB events`; a decision or a prompt tool prints it from the stand-in's
// script. No Redis, database or runtime process is started.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import { dispatchPrompt, eventLines, GLOBAL_MODULES, HARNESS_COMMAND, removeScratch, taskEnvelope, TEST_MODULES } from './support.js';
import { stubHome } from '../conformance/support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

const TABLES = JSON.parse(fs.readFileSync(new URL('../../binding/tables.json', import.meta.url), 'utf8'));
// The binding's entry, with a limit of invented field names.
const ENTRY = {
  ...TABLES.output,
  limit: {
    error: 'quota_hit',
    information: { event: { kind: 'METER', path: ['gauge'] }, message: ['meter'] },
    status: ['state'], rejected: 'denied', allowed: 'fine', kind: ['window'], kinds: ['daily'], reset: ['until'],
  },
};
const MINUTE = 60 * 1000;
const ahead = () => Math.floor(Date.now() / 1000) + 3 * 3600;
const iso = seconds => new Date(seconds * 1000).toISOString();

// A limit stop in the entry's format: the main agent's last message has the
// limit's error and carries its limit information.
function stopEvents(until) {
  const meter = { state: 'denied', window: 'daily', ...(until === undefined ? {} : { until }) };
  return [
    { type: 'system', subtype: 'init', claude_code_version: '0.0.0-stand-in' },
    { type: 'assistant', parent_tool_use_id: null, error: 'quota_hit', meter, message: { role: 'assistant', content: [{ type: 'text', text: 'out of quota' }] } },
    { type: 'result', subtype: 'success', is_error: true, result: 'out of quota' },
  ];
}
const stopLines = until => stopEvents(until).map(event => JSON.stringify(event));
const stopDirective = (until, exit = 1) => `STUB events ${eventLines(stopEvents(until))}\nSTUB exit ${exit}`;

const DRIVER = path.join(import.meta.dirname, 'loop-driver.ts');

// Runs the plan's dispatches through the loop driver; answers the reports.
function drive(home, plan, env = {}) {
  const resultFile = path.join(home.dir, 'reports.json');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), DRIVER, JSON.stringify({ coreUrl: core.url, output: ENTRY, ...plan }), resultFile], {
      env: {
        ...process.env, VERTAIR_CHECKOUT_DIR: '/nonexistent-checkout', NODE_PATH: GLOBAL_MODULES, PATH: `${home.bin}:${process.env.PATH}`,
        HOME: path.join(home.dir, 'home'), TMPDIR: home.tmp, TEST_RECORD: home.record, STUB_ANSWERS: home.script,
        VERTAIR_CORE_URL: core.url, PROJECT_NAME: plan.project, VERTAIR_MODULES_PATH: TEST_MODULES, ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stdout.resume();
    child.stderr.on('data', c => { err += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('exit', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`the loop driver exited ${code}:\n${err}`));
      resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
    });
  });
}

function setup() {
  const project = `limit-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  return { project, token, taskId };
}

// One dispatch to `agent`, with `body` as its prompt's text; `twice`
// delivers the same envelope again after it.
async function dispatch(agent, body, { answers = [], tools = ['read-file'], timings, twice = false } = {}) {
  const ctx = setup();
  const home = stubHome(answers);
  const envelope = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt(body, { agent, tools }));
  const dispatches = [{ envelope, inject: [] }, ...(twice ? [{ envelope, inject: [] }] : [])];
  const reports = await drive(home, { token: ctx.token, project: ctx.project, ...(timings ? { timings } : {}), dispatches });
  const steps = core.thread(ctx.taskId).steps;
  return { ctx, home, envelope, reports, steps, turn: steps.find(s => s.session === envelope.messageId && s.detail?.turn === 1) };
}

const limitReport = (envelope, resetAt) => ({ correlationId: envelope.messageId, messageId: `${envelope.messageId}:status`, status: 'limited', resetAt });
// The reset time less the step's recorded end. The reset is taken at the
// turn's end, just before its step's end is recorded.
const waited = turn => Date.parse(turn.detail.resetAt) - Date.parse(turn.endedAt);
const about = (ms, wait) => ms <= wait && ms > wait - 5000;

for (const exit of [0, 1]) {
  test(`REQ-02, REQ-03: a coding turn's limit stop with exit status ${exit} ends its step limited with the reset time ahead, and its report is a limit report with exactly that time`, async () => {
    const until = ahead();
    const { envelope, reports, turn, home } = await dispatch('backend-agent', `${stopDirective(until, exit)}\nwork`);
    assert.equal(home.starts().length, 1);
    assert.equal(turn.outcome, 'limited');
    assert.equal(turn.detail.resetAt, iso(until));
    assert.equal(turn.detail.resetAtDefaulted, undefined);
    assert.equal(turn.detail.reason, undefined, 'a limited step has no failure reason');
    assert.deepEqual(reports, [limitReport(envelope, iso(until))]);
  });
}

for (const [name, until] of [['no reset time', undefined], ['a past reset time', 1000000000], ['an unreadable reset time', 'soon']]) {
  test(`REQ-03: a limit stop with ${name} resets at the turn's end plus the configured default wait, and its detail says the default was used`, async () => {
    const { envelope, reports, turn } = await dispatch('backend-agent', `${stopDirective(until)}\nwork`, { timings: { limitWaitMs: 7 * MINUTE } });
    assert.equal(turn.outcome, 'limited');
    assert.equal(turn.detail.resetAtDefaulted, true);
    assert.ok(about(waited(turn), 7 * MINUTE), `the reset is the turn's end plus 7 minutes, not ${waited(turn)} ms`);
    assert.deepEqual(reports, [limitReport(envelope, turn.detail.resetAt)]);
  });
}

test('REQ-03: with no wait in its timings, the loop waits 30 minutes', async () => {
  const { turn } = await dispatch('backend-agent', `${stopDirective(undefined)}\nwork`);
  assert.equal(turn.detail.resetAtDefaulted, true);
  assert.ok(about(waited(turn), 30 * MINUTE), `the reset is the turn's end plus 30 minutes, not ${waited(turn)} ms`);
});

test('REQ-03: a dispatch redelivered after a limited step sends the same report, with the same id and time, and starts no harness', async () => {
  const until = ahead();
  const { envelope, reports, home } = await dispatch('backend-agent', `${stopDirective(until)}\nwork`, { twice: true });
  assert.equal(home.starts().length, 1, 'the redelivery starts no harness');
  assert.deepEqual(reports, [limitReport(envelope, iso(until)), limitReport(envelope, iso(until))]);
});

test('REQ-03: a redelivery repeats a defaulted reset time as it was stored', async () => {
  const { envelope, reports, home, turn } = await dispatch('backend-agent', `${stopDirective(undefined)}\nwork`, { twice: true });
  assert.equal(home.starts().length, 1);
  assert.deepEqual(reports, [limitReport(envelope, turn.detail.resetAt), limitReport(envelope, turn.detail.resetAt)]);
});

test('REQ-02: a harness turn that stops at the limit in a handler that then throws ends the step limited, not handler_error', async () => {
  const until = ahead();
  const { envelope, reports, turn } = await dispatch('late-throwing-agent', `${stopDirective(until)}\nwork`);
  assert.equal(turn.outcome, 'limited');
  assert.equal(turn.detail.reason, undefined);
  assert.equal(turn.detail.resetAt, iso(until));
  assert.deepEqual(reports, [limitReport(envelope, iso(until))]);
});

test('REQ-02: any other throw after a harness turn still fails with handler_error', async () => {
  const { reports, turn } = await dispatch('late-throwing-agent', 'work');
  assert.deepEqual([turn.outcome, turn.detail.reason, turn.detail.diagnostic], ['failed', 'handler_error', 'the handler threw after its turn']);
  assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'handler_error']]);
});

test('REQ-02: a decision turn that stops at the limit ends its own step and its handler\'s step limited', async () => {
  const until = ahead();
  const { envelope, reports, turn, steps } = await dispatch('decide-agent', 'decide', {
    tools: [], answers: [{ match: 'DECIDE during', events: stopLines(until), exit: 1 }],
  });
  const decision = steps.find(s => s.detail?.kind === 'decision');
  assert.equal(decision.outcome, 'limited');
  assert.equal(decision.detail.resetAt, iso(until));
  assert.equal(turn.outcome, 'limited');
  assert.equal(turn.detail.resetAt, iso(until));
  assert.deepEqual(reports, [limitReport(envelope, iso(until))]);
});

test('REQ-02: a prompt tool that stops at the limit gives its call an error result, and the session goes on', async () => {
  const { reports, turn, steps } = await dispatch('prompt-agent', 'use the tool', {
    tools: ['summarize'],
    answers: [
      { answer: { text: 'summarizing', toolCalls: [{ name: 'summarize', args: { subject: 'the brief' } }] } },
      { match: 'Summarize the brief', events: stopLines(ahead()), exit: 1 },
      { answer: { text: 'went on' } },
    ],
  });
  const tool = steps.find(s => s.detail?.kind === 'tool');
  assert.equal(tool.toolResults[0].status, 'error');
  assert.match(String(tool.toolResults[0].result), /summarize/);
  assert.equal(steps.filter(s => s.detail?.kind === 'model').length, 2, 'the session made its next model call');
  assert.equal(turn.outcome, 'completed');
  assert.deepEqual(reports.map(r => r.status), ['completed']);
});

test('REQ-02: the next model call of a prompt-backed side that meets the limit ends its record and its step limited', async () => {
  const until = ahead();
  const { envelope, reports, turn, steps } = await dispatch('prompt-agent', 'answer', {
    tools: [], answers: [{ events: stopLines(until), exit: 1 }],
  });
  const model = steps.find(s => s.detail?.kind === 'model');
  assert.equal(model.outcome, 'limited');
  assert.equal(model.detail.resetAt, iso(until));
  assert.equal(turn.outcome, 'limited');
  assert.equal(turn.detail.resetAt, iso(until));
  assert.deepEqual(reports, [limitReport(envelope, iso(until))]);
});

test('REQ-02: a child that stops at the limit sends no report, ends its step limited, and its parent\'s message names the reset', async () => {
  const until = ahead();
  const { envelope, reports, steps, ctx } = await dispatch('limit-parent-agent', 'start a helper', {
    tools: [],
    answers: [
      { answer: { text: 'creating', toolCalls: [{ name: 'subagent_create', args: { as: 'limited-helper', message: stopDirective(until) } }] } },
      { answer: { text: 'done' } },
      // The child's message, when it reaches the running session, is one
      // more turn of it.
      { answer: { text: 'noted' } },
    ],
  });
  assert.deepEqual(reports.map(r => [r.correlationId, r.status]), [[envelope.messageId, 'completed']], 'the child makes no report');
  const told = core.thread(ctx.taskId).steps.flatMap(s => s.messages || []).find(m => m.metadata?.subagent);
  assert.ok(told, `the parent has the child's message among ${steps.length} steps`);
  assert.equal(told.metadata.subagent.outcome, 'limited');
  assert.match(told.parts[0].text, /stopped at the usage limit/);
  assert.ok(told.parts[0].text.includes(iso(until)), 'the message names the reset time');
  const child = core.thread(told.metadata.subagent.id).steps.find(s => s.detail?.turn === 1);
  assert.equal(child.outcome, 'limited');
  assert.equal(child.detail.resetAt, iso(until));
});

// Quota-Aware Dispatch REQ-04, the runtime's item: the session that resumes
// an item after a limit stop runs in the item's working tree as the stopped
// turn left it. The stand-in here, a writer's harness, writes `left.txt` into
// its working directory and stops at the limit when its prompt says
// `LEAVE`; otherwise it records what it finds there.
const WRITER_HARNESS = `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const prompt = fs.readFileSync(0, 'utf8');
const record = entry => fs.appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
const status = () => execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
if (/LEAVE/.test(prompt)) {
  fs.writeFileSync('left.txt', 'left by the stopped turn\\n');
  record({ kind: 'start', cwd: process.cwd(), status: status() });
  process.stdout.write(Buffer.from(/STUB events ([A-Za-z0-9+/=]+)/.exec(prompt)[1], 'base64'));
  process.exit(1);
}
record({ kind: 'start', cwd: process.cwd(), status: status(), left: fs.existsSync('left.txt') ? fs.readFileSync('left.txt', 'utf8') : null });
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'resumed' }) + '\\n');
`;

test('REQ-04: a resumed session finds a file that the stopped turn left uncommitted in the item\'s tree', async () => {
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-tree-'));
  const origin = path.join(root, 'origin.git');
  const checkout = path.join(root, 'checkout');
  const trees = path.join(root, 'trees');
  fs.mkdirSync(trees);
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['clone', '--quiet', origin, checkout], { stdio: 'ignore' });
  fs.writeFileSync(path.join(checkout, 'README'), 'base\n');
  git(checkout, 'add', 'README');
  git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'base');
  git(checkout, 'push', '--quiet', 'origin', 'HEAD:main', 'HEAD:dev');
  try {
    const ctx = setup();
    const home = stubHome();
    fs.writeFileSync(path.join(home.bin, HARNESS_COMMAND), WRITER_HARNESS, { mode: 0o755 });
    const until = ahead();
    const tools = ['read-file', 'write-file'];
    const stopped = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt(`LEAVE\n${stopDirective(until)}`, { tools }));
    const resumed = taskEnvelope(ctx.project, ctx.taskId, dispatchPrompt('resume', { tools }));
    const reports = await drive(home, {
      token: ctx.token, project: ctx.project, dispatches: [{ envelope: stopped, inject: [] }, { envelope: resumed, inject: [] }],
    }, { VERTAIR_CHECKOUT_DIR: checkout, VERTAIR_TREES_DIR: trees, GH_TOKEN: 'test-repository-token', GITHUB_TOKEN: 'test-repository-token' });
    assert.deepEqual(reports.map(r => r.status), ['limited', 'completed']);
    const [first, second] = home.starts();
    assert.equal(second.cwd, first.cwd, 'the resumed session runs in the same tree');
    assert.ok(second.cwd.startsWith(trees), `the turn ran in a tree under ${trees}, not ${second.cwd}`);
    assert.match(second.status, /\?\? left\.txt/);
    assert.equal(second.left, 'left by the stopped turn\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

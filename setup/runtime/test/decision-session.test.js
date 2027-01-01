// The session of a decision (Build Cost Telemetry REQ-02, R3): the step that
// decide() starts carries the session the agent's side runs in, or none
// outside a session, and a redelivered dispatch still reports the outcome of
// its session's own turns, the steps whose detail holds `turn`.
//
// Each dispatch runs through test/loop-driver.ts against the fake Core, under
// the conformance stand-in (stubHome), as test/token-steps.test.js and
// test/limit-report.test.js run theirs; delivering the same envelope twice
// gives the repeated report. No Redis, database or runtime process is
// started.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import { dispatchPrompt, GLOBAL_MODULES, harnessTotals, removeScratch, SETUP_DIR, taskEnvelope, TEST_MODULES, tokensDirective } from './support.js';
import { stubHome } from '../conformance/support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

const DRIVER = path.join(import.meta.dirname, 'loop-driver.ts');
// The binding's output entry names where a closing event holds its totals.
const ENTRY = JSON.parse(fs.readFileSync(path.join(SETUP_DIR, 'binding', 'tables.json'), 'utf8')).output;
const nest = (keys, value) => keys.reduceRight((inner, key) => ({ [key]: inner }), value);

const ONE = { input: 10, output: 20, cacheWrite: 30, cacheRead: 40 };
const TWO = { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
const known = counts => ({ ...counts, complete: true });

// The lines of a structured turn whose closing event has `answer` and `counts`.
const answerLines = (answer, counts) => [
  { type: 'system', subtype: 'init', claude_code_version: '0.0.0-stand-in' },
  { type: 'result', subtype: 'success', is_error: false, result: 'done', structured_output: answer, ...nest(ENTRY.tokens.models, harnessTotals({ m: counts })) },
].map(event => JSON.stringify(event));

// One dispatch to `agent`, with `body` as its prompt's text; `twice`
// delivers the same envelope again after it. `timings` replace the driver's
// own; `allEnded: false` leaves out the check that every step has ended.
async function dispatch(agent, body, { answers = [], tools = ['read-file'], twice = false, timings, allEnded = true } = {}) {
  const project = `decision-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome(answers);
  const envelope = taskEnvelope(project, taskId, dispatchPrompt(body, { agent, tools }));
  const dispatches = [{ envelope, inject: [] }, ...(twice ? [{ envelope, inject: [] }] : [])];
  const resultFile = path.join(home.dir, 'reports.json');
  const reports = await new Promise((resolve, reject) => {
    const plan = { coreUrl: core.url, token, project, dispatches, ...(timings ? { timings } : {}) };
    const child = spawn(process.execPath, ['-r', path.join(home.dir, 'preload.cjs'), DRIVER, JSON.stringify(plan), resultFile], {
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
      if (code !== 0) return reject(new Error(`the loop driver exited ${code}:\n${err}`));
      resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
    });
  });
  const steps = core.thread(taskId).steps;
  if (allEnded) assert.ok(steps.every(s => s.endedAt), 'every step has ended');
  return {
    envelope, reports, home, steps, thread: id => core.thread(id),
    turn: steps.find(s => s.session === envelope.messageId && s.detail?.turn === 1),
    decisions: steps.filter(s => s.detail?.kind === 'decision'),
  };
}

const report = r => [r.correlationId, r.messageId, r.status, r.reason];
const decided = steps => steps.map(s => [s.session, s.messageId, s.outcome, s.tokens]);

test('BCT REQ-02: a decision in a handler carries the dispatch\'s session, and its step has its own counts', async () => {
  const { envelope, turn, decisions } = await dispatch('listed-turns-agent', `${tokensDirective({ m: ONE })}\nRUN turn decide`, {
    answers: [{ match: 'DECIDE listed', events: answerLines({ choice: 'a' }, TWO) }],
  });
  assert.equal(turn.outcome, 'completed');
  assert.deepEqual(turn.tokens, known(ONE));
  assert.deepEqual(decided(decisions), [[envelope.messageId, null, 'completed', known(TWO)]]);
});

test('BCT REQ-02: a decision in a tool of a prompt-backed session carries that session, and its step has its own counts', async () => {
  const { envelope, turn, decisions, steps } = await dispatch('prompt-agent', 'ask', {
    tools: ['ask-decision'],
    answers: [
      { answer: { text: 'asking', toolCalls: [{ name: 'ask-decision', args: {} }] } },
      { match: 'DECIDE tool', events: answerLines({ choice: 'b' }, TWO) },
      { answer: { text: 'done' } },
    ],
  });
  assert.equal(turn.outcome, 'completed');
  const [tool] = steps.filter(s => s.detail?.kind === 'tool');
  assert.equal(tool.toolResults[0].status, 'success');
  assert.deepEqual(decided(decisions), [[envelope.messageId, null, 'completed', known(TWO)]]);
});

test('BCT REQ-02: a decision made after the handler\'s step has ended carries no session', async () => {
  const { envelope, decisions } = await dispatch('decide-agent', 'decide', {
    tools: [],
    answers: [
      { match: 'DECIDE during', events: answerLines({ choice: 'a' }, ONE) },
      { match: 'DECIDE after', events: answerLines({ choice: 'b' }, TWO) },
    ],
  });
  const of = prompt => decisions.filter(s => s.detail.request.prompt === prompt);
  assert.deepEqual(decided(of('DECIDE during')), [[envelope.messageId, null, 'completed', known(ONE)]]);
  assert.deepEqual(decided(of('DECIDE after')), [[null, null, 'completed', known(TWO)]]);
});

test('BCT REQ-02: a decision in a child thread carries the child\'s own session', async () => {
  const { envelope, steps, thread, decisions } = await dispatch('decide-parent-agent', 'start a decider', {
    tools: [],
    answers: [
      { answer: { text: 'creating', toolCalls: [{ name: 'subagent_create', args: { as: 'decider', message: 'RUN decide' } }] } },
      { answer: { text: 'done' } },
      // The child's message, when it reaches the running session, is one
      // more turn of it.
      { answer: { text: 'noted' } },
      { match: 'DECIDE listed', events: answerLines({ choice: 'c' }, TWO) },
    ],
  });
  assert.equal(decisions.length, 0, 'the parent\'s thread has no decision');
  assert.ok(steps.filter(s => s.session).every(s => s.session === envelope.messageId));
  const told = steps.flatMap(s => s.messages || []).find(m => m.metadata?.subagent);
  assert.ok(told, 'the parent has the child\'s message');
  const childId = told.metadata.subagent.id;
  const childSteps = thread(childId).steps;
  assert.deepEqual(decided(childSteps.filter(s => s.detail?.kind === 'decision')), [[`${childId}:start`, null, 'completed', known(TWO)]]);
  assert.equal(childSteps.find(s => s.detail?.turn === 1).session, `${childId}:start`);
});

test('BCT REQ-02: a session that makes a completed decision and then fails is reported failed again on redelivery, with no harness', async () => {
  const { envelope, reports, home, turn, decisions } = await dispatch('listed-turns-agent', 'RUN turn decide throw', {
    answers: [{ match: 'DECIDE listed', events: answerLines({ choice: 'a' }, TWO) }],
    twice: true,
  });
  assert.deepEqual([turn.outcome, turn.detail.reason], ['failed', 'handler_error']);
  assert.deepEqual(decisions.map(s => [s.session, s.outcome]), [[envelope.messageId, 'completed']]);
  assert.ok(decisions[0].seq > turn.seq, 'the decision\'s step is the session\'s last');
  const expected = [envelope.messageId, `${envelope.messageId}:status`, 'failed', 'handler_error'];
  assert.deepEqual(reports.map(report), [expected, expected]);
  assert.deepEqual(reports[1], reports[0], 'the same reason and diagnostic');
  assert.equal(home.starts().length, 2, 'one harness turn and one decision, and none for the redelivery');
});

test('BCT REQ-02: a session that catches a failed decision and completes is reported completed again on redelivery', async () => {
  const { envelope, reports, home, turn, decisions } = await dispatch('listed-turns-agent', 'RUN turn caught', {
    answers: [{ match: 'DECIDE listed', exit: 1 }],
    twice: true,
  });
  assert.equal(turn.outcome, 'completed');
  assert.deepEqual(decisions.map(s => [s.session, s.outcome]), [[envelope.messageId, 'failed']]);
  const expected = [envelope.messageId, `${envelope.messageId}:status`, 'completed', undefined];
  assert.deepEqual(reports.map(report), [expected, expected]);
  assert.equal(home.starts().length, 2, 'one harness turn and one decision, and none for the redelivery');
});

test('BCT REQ-02: a handler that returns while its decision is still open is reported with its turn\'s own outcome on redelivery', async () => {
  const { envelope, reports, home, turn, decisions } = await dispatch('listed-turns-agent', 'RUN turn open', {
    answers: [{ match: 'DECIDE listed', sleepMs: 3000, events: answerLines({ choice: 'a' }, TWO) }],
    twice: true,
  });
  assert.equal(turn.outcome, 'completed');
  // The redelivery found the decision open and ended it, as it ends every
  // open step of the thread.
  assert.deepEqual(decisions.map(s => [s.session, s.outcome, s.detail.reason]), [[envelope.messageId, 'failed', 'interrupted']]);
  const expected = [envelope.messageId, `${envelope.messageId}:status`, 'completed', undefined];
  assert.deepEqual(reports.map(report), [expected, expected]);
  assert.equal(home.starts().length, 2, 'one harness turn and one decision, and none for the redelivery');
});

// BCT REQ-05: a decision's step end that Core refuses with `status` is sent
// again as the loop's own ends are (Concurrent Sessions REQ-09). The hook
// refuses the first `times` ends of a decision and lets every other write
// through.
function refuseDecisionEnds(status, times) {
  let refused = 0;
  core.hooks.beforeWrite = ({ method, body }) => {
    if (method !== 'PATCH' || body?.detail?.kind !== 'decision' || refused >= times) return null;
    refused += 1;
    return status;
  };
}
// The tries to record the end of `step`, with the status each was answered.
const endsSent = step => core.events.filter(e => e.method === 'PATCH' && e.path.endsWith(`/steps/${encodeURIComponent(step.id)}`)).map(e => e.status);
// The driver's default of 1000 leaves no time for a second try.
const RETRYING = { stepEndRetryMs: 10000 };

test('BCT REQ-05: a handler\'s decision whose end Core refuses once with 503 is ended on the second try', async () => {
  refuseDecisionEnds(503, 1);
  try {
    const { envelope, reports, turn, decisions } = await dispatch('listed-turns-agent', `${tokensDirective({ m: ONE })}\nRUN turn decide`, {
      answers: [{ match: 'DECIDE listed', events: answerLines({ choice: 'a' }, TWO) }],
      timings: RETRYING,
    });
    assert.equal(turn.outcome, 'completed');
    assert.deepEqual(decided(decisions), [[envelope.messageId, null, 'completed', known(TWO)]]);
    assert.deepEqual(reports.map(r => r.status), ['completed']);
    assert.deepEqual(endsSent(decisions[0]), [503, 200], 'the end was sent exactly twice');
  } finally {
    core.hooks.beforeWrite = null;
  }
});

test('BCT REQ-05: a decision in a tool of a prompt-backed session whose end Core refuses once with 503 is ended on the second try', async () => {
  refuseDecisionEnds(503, 1);
  try {
    const { envelope, reports, turn, decisions } = await dispatch('prompt-agent', 'ask', {
      tools: ['ask-decision'],
      answers: [
        { answer: { text: 'asking', toolCalls: [{ name: 'ask-decision', args: {} }] } },
        { match: 'DECIDE tool', events: answerLines({ choice: 'b' }, TWO) },
        { answer: { text: 'done' } },
      ],
      timings: RETRYING,
    });
    assert.equal(turn.outcome, 'completed');
    assert.deepEqual(decided(decisions), [[envelope.messageId, null, 'completed', known(TWO)]]);
    assert.deepEqual(reports.map(r => r.status), ['completed']);
    assert.deepEqual(endsSent(decisions[0]), [503, 200], 'the end was sent exactly twice');
  } finally {
    core.hooks.beforeWrite = null;
  }
});

test('BCT REQ-05: a decision\'s end that Core refuses with 400 is sent once', async () => {
  refuseDecisionEnds(400, Infinity);
  try {
    const { decisions } = await dispatch('listed-turns-agent', `${tokensDirective({ m: ONE })}\nRUN turn decide`, {
      answers: [{ match: 'DECIDE listed', events: answerLines({ choice: 'a' }, TWO) }],
      timings: RETRYING,
      allEnded: false,
    });
    assert.equal(decisions.length, 1);
    assert.deepEqual(endsSent(decisions[0]), [400], 'the end was sent exactly once');
  } finally {
    core.hooks.beforeWrite = null;
  }
});

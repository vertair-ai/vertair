'use strict';

// Quota-Aware Dispatch REQ-05 and REQ-06 through the real gate, the real
// admission queue, the real limits.js and the real pass of offers, in the
// world of verificationWorld.js: a Core stand-in, a Redis stand-in and a clock
// that a check moves on. The pause's timers are pause.js's own, given the
// real queue and the real offer; only setTimeout is this file's, so that a
// timer fires when the test moves the clock past it.
const test = require('node:test');
const assert = require('node:assert/strict');

const { w, world, nextId, building, reports, PROJECT, SECOND, MINUTE } = require('./support/verificationWorld');
const admission = require('../src/admission');
const pause = require('../src/pause');
const { reworkKeyOf } = require('../src/prompt');
const { offerHeldWork, handleBlockedClearedSideEffect } = require('../src/dispatchConsumer');
const { _handleTaskStatus: handleTaskStatus, _handlePipelineRetry: handlePipelineRetry } = require('../src/gateway');

// The pause's timers, fired when the clock passes them.
function timers(t) {
  const pending = new Map();
  let n = 0;
  const start = () => pause.startPauseTimers({
    inQueue: admission.inProjectQueue,
    offer: offerHeldWork,
    setTimer: (fn, ms) => { n += 1; const id = { n, due: Date.now() + ms, fn, unref() {} }; pending.set(n, id); return id; },
    clearTimer: id => { if (id) pending.delete(id.n); },
  });
  // Moves the clock on by `ms`, fires each timer due by then, and lets its
  // section, its offer and Core's events finish.
  const advance = async ms => {
    w.offset += ms;
    for (;;) {
      const due = [...pending.values()].filter(id => id.due <= Date.now()).sort((a, b) => a.due - b.due)[0];
      if (!due) break;
      pending.delete(due.n);
      due.fn();
      await settleAll();
    }
    await settleAll();
  };
  t.after(() => pause.stopPauseTimers());
  return { start, advance, pending };
}

// Lets every section and pass that is under way end, and Core's events reach
// the dispatch consumer. Starts no pass of offers of its own.
async function settleAll() {
  for (let i = 0; i < 20; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 2));
    await admission.inProjectQueue(PROJECT, async () => {});
    await w.settle();
  }
}

const iso = ms => new Date(ms).toISOString();
const pauseOf = () => { const value = w.redis.get(pause.pauseKey(PROJECT)); return value ? JSON.parse(value) : null; };
const holdOf = id => JSON.parse(w.redis.get(admission.recordsKey('holds', PROJECT)) || '{}')[id];
const sentCount = id => w.sentTo(id).length;

// The `limited` report of the item's latest dispatch, as the runtime sends it.
function limitReport(id, resetAt, reportId = nextId('report')) {
  return {
    kind: 'task_status', project: PROJECT, messageId: reportId, taskId: id, contextId: 'ctx',
    correlationId: w.sentTo(id).at(-1).envelopeId,
    payload: { status: 'limited', resetAt, ticket_key: id, agent_name: 'backend-agent' },
  };
}
async function limit(id, resetAt, reportId) {
  const report = limitReport(id, resetAt, reportId);
  await handleTaskStatus(structuredClone(report), PROJECT);
  await settleAll();
  return report;
}

// Item A dispatched, and a usage limit stopping its turn with a reset 30
// minutes ahead.
async function pausedWorld(t) {
  world(t);
  const clock = timers(t);
  await clock.start();
  w.add('A', { status: 'ready' });
  await w.settle();
  assert.equal(sentCount('A'), 1);
  w.startTurn('A');
  const resetAt = iso(Date.now() + 30 * MINUTE);
  const report = await limit('A', resetAt);
  assert.equal(pauseOf().resetAt, resetAt);
  return { clock, resetAt, report };
}

test('QAD REQ-05, REQ-06: arrivals during a pause are held with one comment naming the reset, and at the reset each is dispatched once', async t => {
  const { clock, resetAt } = await pausedWorld(t);
  for (const id of ['B', 'C', 'D']) w.add(id, { status: 'ready' });
  await settleAll();
  for (const id of ['B', 'C', 'D']) {
    assert.equal(sentCount(id), 0, `${id} is not dispatched during the pause`);
    assert.deepEqual(holdOf(id).reasons.map(reason => reason.kind), ['usage-limit']);
    const named = w.comments(id).filter(body => body.includes(resetAt));
    assert.equal(named.length, 1, `${id} has one hold comment that names the reset`);
  }
  // A timer that fires before the reset ends nothing; an offer runs the gate
  // and dispatches nothing.
  await clock.advance(10 * MINUTE);
  await offerHeldWork(PROJECT);
  assert.ok(pauseOf());
  for (const id of ['A', 'B', 'C', 'D']) assert.equal(sentCount(id), id === 'A' ? 1 : 0);

  await clock.advance(20 * MINUTE);
  assert.equal(pauseOf(), null);
  assert.equal(w.made('recordActivity'), 2);
  for (const id of ['A', 'B', 'C', 'D']) assert.equal(sentCount(id), id === 'A' ? 2 : 1, `${id} is dispatched once at the reset`);
  await clock.advance(10 * MINUTE);
  for (const id of ['A', 'B', 'C', 'D']) assert.equal(sentCount(id), id === 'A' ? 2 : 1, `${id} is not dispatched again`);
});

test('QAD REQ-06: at the reset an item whose write set overlaps one in flight stays held', async t => {
  const { clock } = await pausedWorld(t);
  w.add('B', { status: 'ready', writes_files: ['src/A/'] });
  await settleAll();
  assert.equal(sentCount('B'), 0);
  await clock.advance(30 * MINUTE);
  assert.equal(pauseOf(), null);
  assert.equal(sentCount('A'), 2);
  assert.equal(sentCount('B'), 0);
  assert.ok(holdOf('B'), 'B stays held behind A');
});

test('QAD REQ-05: a report handled after its reset starts no pause, and its item is dispatched once', async t => {
  world(t);
  const clock = timers(t);
  await clock.start();
  w.add('A', { status: 'ready' });
  await w.settle();
  w.startTurn('A');
  const report = await limit('A', iso(Date.now() - MINUTE));
  assert.equal(pauseOf(), null);
  assert.equal(sentCount('A'), 2);
  await handleTaskStatus(structuredClone(report), PROJECT);
  await settleAll();
  assert.equal(sentCount('A'), 2);
});

test('QAD REQ-05: three concurrent reports in each of the six orders leave one pause at the latest reset', async t => {
  const permutations = list => (list.length <= 1 ? [list]
    : list.flatMap((item, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [item, ...rest])));
  for (const order of permutations([20, 45, 30])) {
    world(t);
    const clock = timers(t);
    await clock.start();
    for (const id of ['A', 'B', 'C']) w.add(id, { status: 'ready' });
    await w.settle();
    const base = Date.now();
    const reports = order.map((minutes, i) => limitReport(['A', 'B', 'C'][i], iso(base + minutes * MINUTE)));
    await Promise.all(reports.map(report => handleTaskStatus(structuredClone(report), PROJECT)));
    await settleAll();
    assert.equal(pauseOf().resetAt, iso(base + 45 * MINUTE), `order ${order}`);
    assert.equal(clock.pending.size, 1, 'one timer');
    pause.stopPauseTimers();
  }
});

test('QAD REQ-06: a restart during the pause dispatches nothing early and loses no hold; the pause then ends at its reset', async t => {
  const { clock } = await pausedWorld(t);
  w.add('B', { status: 'ready' });
  await settleAll();
  pause.stopPauseTimers();
  w.restart();
  await clock.start();
  await settleAll();
  assert.ok(pauseOf());
  assert.equal(sentCount('A'), 1);
  assert.equal(sentCount('B'), 0);
  assert.ok(holdOf('A') && holdOf('B'));
  await clock.advance(30 * MINUTE);
  assert.equal(pauseOf(), null);
  assert.equal(sentCount('A'), 2);
  assert.equal(sentCount('B'), 1);
});

test('QAD REQ-06: a restart after the reset ends the pause at start-up, before the start-up offer, and dispatches each item once', async t => {
  const { clock } = await pausedWorld(t);
  w.add('B', { status: 'ready' });
  await settleAll();
  pause.stopPauseTimers();
  w.offset += 31 * MINUTE;
  w.restart();
  await clock.start();
  assert.equal(pauseOf(), null, 'the pause ended within startPauseTimers');
  assert.equal(sentCount('A'), 1, 'startPauseTimers made no offer');
  // The start-up offer, which startDispatchConsumers makes.
  await offerHeldWork(PROJECT);
  await settleAll();
  assert.equal(sentCount('A'), 2);
  assert.equal(sentCount('B'), 1);
  await clock.advance(10 * MINUTE);
  assert.equal(sentCount('A'), 2);
  assert.equal(sentCount('B'), 1);
});

test('QAD REQ-06: a limit report after the resume starts a new pause, and the item is dispatched again after its reset', async t => {
  const { clock } = await pausedWorld(t);
  await clock.advance(30 * MINUTE);
  assert.equal(sentCount('A'), 2);
  w.startTurn('A');
  const second = await limit('A', iso(Date.now() + 20 * MINUTE));
  assert.equal(pauseOf().id, `pause:${second.messageId}`);
  assert.equal(sentCount('A'), 2);
  await clock.advance(20 * MINUTE);
  assert.equal(pauseOf(), null);
  assert.equal(sentCount('A'), 3);
  assert.ok(!w.items.A.history.some(row => row.field === 'status' && row.new_value === 'failed'));
});

// ---------------------------------------------------------------------------
// REQ-05 and REQ-06 on the six other dispatch paths
// ---------------------------------------------------------------------------

// Z dispatched, and a usage limit stopping its turn with a reset 30 minutes
// ahead, so the project pauses while A waits on its path.
async function pauseByZ() {
  await building('Z');
  const resetAt = iso(Date.now() + 30 * MINUTE);
  w.endTurn('Z', 'limited', { resetAt });
  await limit('Z', resetAt);
  assert.equal(pauseOf().resetAt, resetAt);
  return resetAt;
}

// The quiet end of a test: no event left, and one more pass of offers.
async function quiet() {
  await settleAll();
  await offerHeldWork(PROJECT);
  await settleAll();
}

const namesReset = (id, resetAt) => w.comments(id).filter(body => body.includes(resetAt)).length;

// The attempt on `path` is held by the pause: nothing sent, one hold of that
// path naming the pause, and one hold comment naming the reset.
function heldByPause(id, path, resetAt, sent) {
  assert.equal(sentCount(id), sent, `${path}: not dispatched during the pause`);
  const hold = holdOf(id);
  assert.ok(hold, `${path}: held`);
  assert.equal(hold.path, path);
  assert.ok(hold.reasons.some(reason => reason.kind === 'usage-limit' && reason.resetAt === resetAt), JSON.stringify(hold.reasons));
  assert.equal(namesReset(id, resetAt), 1, `${path}: one hold comment that names the reset`);
}

// The clock past the reset, the pause's own timer firing, and the quiet end.
async function pastReset(clock, resetAt) {
  await clock.advance(Date.parse(resetAt) - Date.now() + MINUTE);
  assert.equal(pauseOf(), null);
  await quiet();
}

// After the reset, the attempt went out exactly once and nothing more holds or names it.
function dispatchedOnce(id, path, resetAt, sent) {
  assert.equal(sentCount(id), sent + 1, `${path}: dispatched exactly once at the reset`);
  assert.equal(holdOf(id), undefined, `${path}: no hold is left`);
  assert.equal(namesReset(id, resetAt), 1, `${path}: no further comment names the reset`);
}

// A in review with pull request 1, its builder's turn over.
async function inReview(pullOver) {
  await building('A');
  w.records_pr('A', 1);
  w.pull(1, undefined, pullOver);
  w.endTurn('A');
  w.move('A', 'in-review');
  await w.settle();
}

async function pathWorld(t) {
  world(t);
  const clock = timers(t);
  await clock.start();
  return clock;
}

test('QAD REQ-05, REQ-06 [rework]: a person\'s rework during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await inReview();
  const resetAt = await pauseByZ();
  w.move('A', 'in-progress');
  await settleAll();
  heldByPause('A', 'rework', resetAt, 1);
  await pastReset(clock, resetAt);
  dispatchedOnce('A', 'rework', resetAt, 1);
});

test('QAD REQ-05, REQ-06 [cleared-block]: a cleared block during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await building('A');
  const resetAt = await pauseByZ();
  await handleBlockedClearedSideEffect('A', { messageId: 'unblock-A' });
  await settleAll();
  heldByPause('A', 'cleared-block', resetAt, 1);
  await pastReset(clock, resetAt);
  dispatchedOnce('A', 'cleared-block', resetAt, 1);
  assert.ok(w.sentTo('A').at(-1).prompt.includes('BLOCKED marker'), 'the prompt of a cleared block');
});

test('QAD REQ-05, REQ-06 [pipeline-retry]: a pipeline retry during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await inReview();
  const resetAt = await pauseByZ();
  await handlePipelineRetry({
    type: 'pipeline_retry', workItemId: 'A', build_url: 'https://ci.acme.test/job/PR-1/7/', build_number: 7,
    failed_stage: 'Unit tests', failure_log: 'expected 404, got 500',
  }, { messageId: 'retry-1', project: PROJECT }, PROJECT);
  await settleAll();
  heldByPause('A', 'pipeline-retry', resetAt, 1);
  await pastReset(clock, resetAt);
  dispatchedOnce('A', 'pipeline-retry', resetAt, 1);
  assert.ok(w.sentTo('A').at(-1).prompt.includes('Failed stage: Unit tests'), 'the prompt of the retry');
});

test('QAD REQ-05, REQ-06 [conflict]: a conflict redispatch during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await inReview({ mergeable: 'CONFLICTING' });
  const resetAt = await pauseByZ();
  // The conflict check, past the conflict's grace, finds the pull request conflicting.
  await w.check(10 * MINUTE);
  await settleAll();
  heldByPause('A', 'conflict', resetAt, 1);
  await pastReset(clock, resetAt);
  dispatchedOnce('A', 'conflict', resetAt, 1);
  assert.match(w.sentTo('A').at(-1).prompt, /pull\/1/);
});

test('QAD REQ-05, REQ-06 [re-prompt]: a re-prompt during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await building('A');
  const resetAt = await pauseByZ();
  // A's session ends `completed` with nothing submitted.
  w.endTurn('A');
  await w.report('A', 'completed');
  await settleAll();
  heldByPause('A', 're-prompt', resetAt, 1);
  await pastReset(clock, resetAt);
  dispatchedOnce('A', 're-prompt', resetAt, 1);
  assert.ok(w.sentTo('A').at(-1).prompt.includes('## YOUR LAST SESSION DID NOT REPORT'), 'the prompt of a re-prompt');
});

test('QAD REQ-05, REQ-06 [failed-verification]: a failed-verification dispatch during a pause is held once with one comment naming the reset, and at the reset is dispatched once', async t => {
  const clock = await pathWorld(t);
  await building('A');
  w.pull(1);
  await reports();
  w.endTurn('A');
  const [verification] = w.verifications();
  assert.equal(verification.status, 'in-progress');
  const resetAt = await pauseByZ();
  // The verifier's turn, long enough after the builder's that its grace is over, fails a criterion.
  w.offset += 3 * MINUTE;
  await w.turn(verification.id, 'fail', [
    { criterion: 'An unknown id answers 404.', verdict: 'fail', proof: 'GET /orders/9 answered 500' },
    { criterion: 'The list is sorted.', verdict: 'pass', proof: 'sorted output' },
  ]);
  await w.checks(2);
  await settleAll();
  heldByPause('A', 'failed-verification', resetAt, 1);
  await pastReset(clock, resetAt);
  await w.checks(2);
  await quiet();
  dispatchedOnce('A', 'failed-verification', resetAt, 1);
  assert.ok(reworkKeyOf(w.sentTo('A').at(-1).prompt), 'the prompt of a rework');
});

// ---------------------------------------------------------------------------
// REQ-05: the pause belongs to its own project
// ---------------------------------------------------------------------------

test('QAD REQ-05: with project P paused, project Q still dispatches through the real gate, and Q has no pause record', async t => {
  const clock = await pathWorld(t);
  const resetAt = await pauseByZ();
  w.add('B', { status: 'ready' });
  w.add('Q1', { status: 'ready', project: SECOND });
  await settleAll();
  await offerHeldWork(SECOND);
  await settleAll();
  assert.equal(sentCount('B'), 0, 'P\'s arrival is held');
  assert.equal(sentCount('Q1'), 1, 'Q\'s arrival is dispatched');
  assert.equal(w.redis.get(pause.pauseKey(SECOND)), undefined, 'Q has no pause record');
  assert.deepEqual(JSON.parse(w.redis.get(admission.recordsKey('holds', SECOND)) || '{}'), {}, 'Q holds nothing');
  assert.equal(w.comments('Q1').filter(body => body.includes(resetAt)).length, 0);
  await pastReset(clock, resetAt);
  await offerHeldWork(SECOND);
  await settleAll();
  assert.equal(sentCount('B'), 1);
  assert.equal(sentCount('Q1'), 1, 'Q\'s arrival is not dispatched again');
});

// ---------------------------------------------------------------------------
// REQ-06: a marked repair stopped only by the pause keeps its mark's effect
// ---------------------------------------------------------------------------

test('QAD REQ-06: a marked repair is stopped at the limit, an arrival with a higher priority is held during the pause, and at the reset the repair is dispatched and the arrival stays held behind it', async t => {
  const clock = await pathWorld(t);
  const BUILD = 'https://ci.acme.test/job/dev/41/';
  // R in review, and the failed integration build's retry dispatching it as the build's repair.
  await building('R');
  w.records_pr('R', 1);
  w.pull(1);
  w.endTurn('R');
  w.move('R', 'in-review');
  await w.settle();
  await handlePipelineRetry({
    type: 'pipeline_retry', workItemId: 'R', build_url: BUILD, build_number: 41,
    failed_stage: 'Integration', failure_log: 'expected 404, got 500',
  }, { messageId: 'retry-R', project: PROJECT }, PROJECT);
  await settleAll();
  assert.equal(sentCount('R'), 2, 'the repair is out');
  assert.equal(JSON.parse(w.redis.get(admission.recordsKey('repairs', PROJECT))).R.buildUrl, BUILD, 'R carries the mark');
  // The repair's turn stops at the limit.
  w.startTurn('R');
  const resetAt = iso(Date.now() + 30 * MINUTE);
  w.endTurn('R', 'limited', { resetAt });
  await limit('R', resetAt);
  assert.equal(pauseOf().resetAt, resetAt);
  assert.deepEqual(holdOf('R').reasons.map(reason => reason.kind), ['usage-limit'], 'only the pause holds the repair');
  // An arrival with a higher priority than the repair's.
  w.add('B', { status: 'ready', priority: 1 });
  await settleAll();
  assert.equal(sentCount('B'), 0);
  // REQ-05: a repair is named only when neither a blocker nor the pause holds the item.
  assert.deepEqual(holdOf('B').reasons.map(reason => reason.kind), ['usage-limit']);
  assert.equal(namesReset('B', resetAt), 1);

  await pastReset(clock, resetAt);
  assert.equal(sentCount('R'), 3, 'the repair is dispatched once at the reset');
  assert.equal(holdOf('R'), undefined);
  assert.equal(sentCount('B'), 0, 'the arrival is not dispatched ahead of the repair');
  assert.deepEqual(holdOf('B').reasons.map(reason => reason.kind), ['repair'], 'the arrival stays held behind the repair');
  assert.equal(namesReset('B', resetAt), 1);
});

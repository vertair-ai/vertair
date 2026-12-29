'use strict';

// Quota-Aware Dispatch REQ-05 and REQ-06 through the real gate, the real
// admission queue, the real limits.js and the real pass of offers, in the
// world of verificationWorld.js: a Core stand-in, a Redis stand-in and a clock
// that a check moves on. The pause's timers are pause.js's own, given the
// real queue and the real offer; only setTimeout is this file's, so that a
// timer fires when the test moves the clock past it.
const test = require('node:test');
const assert = require('node:assert/strict');

const { w, world, nextId, PROJECT, MINUTE } = require('./support/verificationWorld');
const admission = require('../src/admission');
const pause = require('../src/pause');
const { offerHeldWork } = require('../src/dispatchConsumer');
const { _handleTaskStatus: handleTaskStatus } = require('../src/gateway');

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

test.todo('QAD REQ-05: during a pause a rework, a cleared block, a pipeline retry, a conflict redispatch, a re-prompt and a failed-verification dispatch are each held once with one comment naming the reset');
test.todo('QAD REQ-05: with project P paused, project Q still dispatches (the world configures one project)');
test.todo('QAD REQ-06: a marked repair is stopped at the limit, and an arrival with a higher priority is held during the pause and stays held behind the repair at the reset');

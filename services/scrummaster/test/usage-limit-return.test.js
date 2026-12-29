'use strict';

// Quota-Aware Dispatch REQ-04, proved through the whole of ScrumMaster: the
// report enters through the gateway's own function, and the queue, the gate,
// the hold, the prompts, the open-turn check and the pass of offers are the
// real ones. Only Core, Redis and the source of change requests are stand-ins
// (support/verificationWorld.js). Each acceptance item of REQ-04's ScrumMaster
// list has its tests here, named after it, in both write modes.
const test = require('node:test');
const assert = require('node:assert/strict');

const { w, world, building, PROJECT } = require('./support/verificationWorld');

// The two write modes that Core reports for a project. In the second, a move
// comes back with the tracker's event as its actor, so ScrumMaster must know
// the limit's move by its values and order alone.
const MODES = [
  { name: 'local', set: () => { w.mode = 'local'; } },
  { name: 'jira', set: () => { w.mode = 'jira'; w.trackerActor = payload => `tracker-webhook:${payload.workItemId}`; } },
];
function each(title, fn, options = {}) {
  for (const mode of MODES) {
    test(`${title} [${mode.name}]`, options, async t => {
      world(t);
      mode.set();
      await fn(t, mode);
    });
  }
}

// What Core refused, leaving out the pause's activity rows, which this Core
// stand-in does not know (it refuses `recordActivity`).
const refused = () => w.rejected.filter(why => !why.startsWith('recordActivity:'));
const limitComments = id => w.comments(id, /usage limit stopped/);
const readyMoves = id => w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId === id && c.status === 'ready').length;

// Item A dispatched by its arrival, its turn running and then stopped by the limit.
async function stopped(id = 'A', fields) {
  await building(id, fields);
  w.endTurn(id, 'limited', { resetAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() });
  return w.limited(id);
}

// ---------------------------------------------------------------------------
// 1. One move, one comment, one hold, over repeats and restarts
// ---------------------------------------------------------------------------

each('Q4.1 a limit report for an in-progress item gives one move to ready, one comment naming the reset time, and one hold', async () => {
  const report = await stopped();
  await w.quiet();
  assert.equal(w.items.A.status, 'ready');
  assert.equal(readyMoves('A'), 1);
  const comments = limitComments('A');
  assert.equal(comments.length, 1);
  assert.ok(comments[0].includes(report.payload.resetAt), comments[0]);
  assert.deepEqual(Object.keys(w.holds()), ['A']);
  assert.equal(w.sentTo('A').length, 1);
  assert.deepEqual(refused(), []);
});

each('Q4.1 the same report delivered again adds nothing', async () => {
  const report = await stopped();
  const before = { commands: w.commands.length, hold: w.holds().A };
  await w.deliver(report);
  await w.quiet();
  // ScrumMaster publishes the move again, and Core, where the item is already, writes no row.
  assert.equal(w.statuses('A').filter(s => s === 'ready').length, 2, 'one arrival at ready, then one move back');
  assert.equal(limitComments('A').length, 1);
  assert.deepEqual(w.holds().A, before.hold);
  assert.equal(w.sentTo('A').length, 1);
  assert.deepEqual(refused(), []);
});

// A stop right after each of the three effects, a restart, and the same report again.
const EFFECTS = [
  ['the hold', () => { w.stopAfterWrite = (key, value) => key.includes(':holds:') && value.includes('limitedDispatch'); }],
  ['the comment', () => { w.stopAfter = p => p.command === 'appendComment' && /usage limit stopped/.test(p.body); }],
  ['the move', () => { w.stopAfter = p => p.command === 'transitionStatus' && p.status === 'ready'; }],
];
for (const [effect, stopAt] of EFFECTS) {
  each(`Q4.1 ScrumMaster stopped after ${effect} ends, after a restart, with exactly one of each`, async () => {
    await building('A');
    const report = w.limitReport('A');
    stopAt();
    await w.deliver(report).catch(() => {});
    assert.ok(w.stopped, 'the stop was reached');
    w.restart();
    await w.deliver(report);
    await w.quiet();
    assert.equal(w.items.A.status, 'ready');
    assert.equal(w.statuses('A').filter(s => s === 'ready').length, 2, 'one arrival at ready, then one move back');
    assert.equal(limitComments('A').length, 1);
    assert.equal(Object.keys(w.holds()).length, 1);
    assert.equal(w.sentTo('A').length, 1);
    assert.deepEqual(refused(), []);
  });
}

each('Q4.1 the hold is still there after the item shows ready, with the stopped dispatch\'s path and evidence', async () => {
  await building('A');
  const latest = w.flights().A.latestDispatch;
  await w.limited('A');
  await w.quiet();
  assert.equal(w.items.A.status, 'ready');
  const hold = w.holds().A;
  assert.ok(hold, 'the hold stands');
  assert.equal(hold.path, latest.path);
  assert.deepEqual(hold.evidence, latest.evidence || null);
  assert.equal(hold.limitedDispatch, latest.dispatchId);
  assert.equal(hold.resumes, latest.dispatchId);
  assert.notEqual(hold.dispatchId, latest.dispatchId);
});

// ---------------------------------------------------------------------------
// 2. No `failed`; dependents and overlaps stay where they are
// ---------------------------------------------------------------------------

each('Q4.2 the item\'s history shows no failed, its dependents do not move, and an item whose write set overlaps its own stays held', async () => {
  await building('A');
  w.add('B', { status: 'ready', links: [{ link_type: 'blocks', from_work_item_id: 'A', to_work_item_id: 'B' }] });
  w.items.A.links.push({ link_type: 'blocks', from_work_item_id: 'A', to_work_item_id: 'B' });
  w.add('C', { status: 'ready', writes_files: ['src/A/'] });
  await w.settle();
  const statusesOf = { B: w.items.B.status, C: w.items.C.status };
  await w.limited('A');
  await w.quiet();
  assert.ok(!w.statuses('A').includes('failed'), w.statuses('A').join(' '));
  assert.equal(w.comments('A', /Execution failed/).length, 0);
  assert.equal(w.items.B.status, statusesOf.B);
  assert.equal(w.items.C.status, statusesOf.C);
  assert.equal(w.sentTo('B').length, 0);
  assert.equal(w.sentTo('C').length, 0);
  assert.ok(w.holds().C, 'the overlapping item is held');
  // Also after the reset: the resume keeps A in flight, so C still waits.
  await w.endPause();
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.sentTo('C').length, 0);
  assert.equal(w.sentTo('B').length, 0);
});

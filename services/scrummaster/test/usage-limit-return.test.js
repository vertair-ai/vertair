'use strict';

// Quota-Aware Dispatch REQ-04, proved through the whole of ScrumMaster: the
// report enters through the gateway's own function, and the queue, the gate,
// the hold, the prompts, the open-turn check and the pass of offers are the
// real ones. Only Core, Redis and the source of change requests are stand-ins
// (support/verificationWorld.js). Each acceptance item of REQ-04's ScrumMaster
// list has its tests here, named after it, in both write modes.
const test = require('node:test');
const assert = require('node:assert/strict');

const { w, world, building, reports, MINUTE } = require('./support/verificationWorld');
const { reworkKeyOf } = require('../src/prompt');
const { _handlePipelineRetry: handlePipelineRetry } = require('../src/gateway');
const admission = require('../src/admission');
const { handleBlockedClearedSideEffect } = require('../src/dispatchConsumer');

// The two write modes that Core reports for a project. In the second, a move
// comes back with the tracker's event as its actor, so ScrumMaster must know
// the limit's move by its values and order alone.
const MODES = [
  { name: 'local', set: () => { w.mode = 'local'; } },
  { name: 'jira', set: () => { w.mode = 'jira'; w.trackerActor = payload => `tracker-webhook:${payload.workItemId}`; } },
];
function each(title, fn, options = { timeout: 20000 }) {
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

// ---------------------------------------------------------------------------
// 3. Each kind of stopped dispatch goes out again with the right prompt
// ---------------------------------------------------------------------------

const isTaskPrompt = prompt => prompt.includes('### Acceptance Criteria') && !prompt.includes('## RESUME POINT');
const isResumePrompt = prompt => prompt.includes('This ticket was parked, and a person resumed it.');
const latestDispatch = id => w.flights()[id].latestDispatch;

// The item goes out again after the reset, moves to `in-progress`, and the
// resume has a dispatch id of its own.
async function resumesOnce(id, before) {
  await w.endPause();
  await w.quiet();
  assert.equal(w.sentTo(id).length, before + 1);
  assert.equal(w.items[id].status, 'in-progress');
  const latest = latestDispatch(id);
  assert.notEqual(latest.dispatchId, latest.limitedDispatch);
  assert.equal(w.holds()[id], undefined);
  return w.sentTo(id).at(-1).prompt;
}

each('Q4.3 a stopped first arrival gets the task prompt, moves to in-progress, and has a dispatch id of its own', async () => {
  await stopped();
  const prompt = await resumesOnce('A', 1);
  assert.ok(isTaskPrompt(prompt), prompt);
  assert.ok(!prompt.includes('BLOCKED marker'), 'not the prompt for a cleared block');
  assert.deepEqual(refused(), []);
});

// Item A, which has a Task, parked and resumed by a person, and dispatched by that Resume.
async function resumedByAPerson() {
  await building('A');
  w.move('A', 'needs-clarification', 'system');
  w.parking.A = { parked: { cause: 'no-verdict-pr', causeKey: 'k-1', reason: 'r', parkedAt: new Date().toISOString(), pullRequest: 'https://github.com/acme/app/pull/1' }, lastCleared: null, keys: ['k-1'], moved: true };
  await w.settle();
  w.resume('A');
  await w.settle();
  assert.equal(w.sentTo('A').length, 2);
  assert.ok(isResumePrompt(w.sentTo('A').at(-1).prompt));
  w.startTurn('A');
}

each('Q4.3 a stopped Resume gets the prompt of a Resume', async () => {
  await resumedByAPerson();
  await w.limited('A');
  const prompt = await resumesOnce('A', 2);
  assert.ok(isResumePrompt(prompt), prompt);
});

// ---------------------------------------------------------------------------
// 4. Two limits in a row keep the first prompt
// ---------------------------------------------------------------------------

each('Q4.4 a resume that stops at the limit twice still gets the first dispatch\'s prompt', async () => {
  await resumedByAPerson();
  const first = latestDispatch('A').dispatchId;
  await w.limited('A');
  await resumesOnce('A', 2);
  w.startTurn('A');
  await w.limited('A');
  assert.equal(w.holds().A.resumes, first);
  const prompt = await resumesOnce('A', 3);
  assert.ok(isResumePrompt(prompt), prompt);
  assert.equal(latestDispatch('A').resumes, first);
});

// ---------------------------------------------------------------------------
// 7. The event of the limit's move gives one dispatch in all
// ---------------------------------------------------------------------------

each('Q4.7 the event of the limit\'s move, handled before the resume, gives one dispatch in all', async () => {
  await stopped();
  await resumesOnce('A', 1);
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
});

each('Q4.7 the event of the limit\'s move, handled after the resume, gives one dispatch in all', async () => {
  await building('A');
  await w.deliver(w.limitReport('A'), { settle: false });
  const late = w.events.splice(0);
  assert.ok(late.length > 0, 'the move has its event');
  await w.endPause();
  assert.equal(w.sentTo('A').length, 2);
  w.events.push(...late);
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.items.A.status, 'in-progress');
});

// ---------------------------------------------------------------------------
// 9. A person's move to `in-progress` ends the hold
// ---------------------------------------------------------------------------

each('Q4.9 a person who moves the item to in-progress during the pause, after the limit\'s move to ready, ends the hold, and the item is not moved back', async () => {
  await stopped();
  assert.equal(w.items.A.status, 'ready');
  w.move('A', 'in-progress', 'a-person');
  await w.quiet();
  assert.equal(w.holds().A, undefined);
  await w.endPause();
  await w.quiet();
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.statuses('A').at(-1), 'in-progress');
  assert.equal(w.statuses('A').filter(s => s === 'ready').length, 2);
  assert.equal(w.sentTo('A').length, 1);
});

// ---------------------------------------------------------------------------
// 13. A `done` item or an older dispatch only pauses the project
// ---------------------------------------------------------------------------

each('Q4.13 a limit report for a done item changes no status and pauses the project', async () => {
  await building('A');
  w.move('A', 'done');
  await w.settle();
  const rows = w.statuses('A').length;
  await w.limited('A');
  await w.quiet();
  assert.equal(w.items.A.status, 'done');
  assert.equal(w.statuses('A').length, rows);
  assert.ok(w.pause(), 'the project pauses');
  assert.equal(w.holds().A, undefined);
  assert.equal(limitComments('A').length, 0);
});

each('Q4.13 a limit report for a dispatch that is not the latest changes no status and pauses the project', async () => {
  await building('A');
  const old = w.sentTo('A')[0].envelopeId;
  w.move('A', 'ready');
  await w.settle();
  assert.equal(w.sentTo('A').length, 2);
  const rows = w.statuses('A').length;
  await w.limited('A', { correlationId: old });
  await w.quiet();
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.statuses('A').length, rows);
  assert.ok(w.pause(), 'the project pauses');
  assert.equal(w.holds().A, undefined);
  assert.equal(limitComments('A').length, 0);
  assert.equal(w.sentTo('A').length, 2);
});

// ---------------------------------------------------------------------------
// 14. An open blocker gives one hold with both reasons
// ---------------------------------------------------------------------------

each('Q4.14 an item with a new open blocker keeps its status, has one hold with both reasons, and is dispatched once after the reset and after its blocker is done', async () => {
  await building('A');
  w.add('X', { status: 'in-progress', assignee_agent_id: 'a-person-agent' });
  const link = { link_type: 'blocks', from_work_item_id: 'X', to_work_item_id: 'A' };
  w.items.A.links.push(link);
  w.items.X.links.push(link);
  await w.settle();
  await w.limited('A');
  await w.quiet();
  assert.equal(w.items.A.status, 'in-progress');
  const holds = w.holds();
  assert.deepEqual(Object.keys(holds), ['A']);
  assert.deepEqual(holds.A.reasons.map(r => r.kind).sort(), ['blocker', 'usage-limit']);
  assert.equal(limitComments('A').length, 1);
  await w.endPause();
  await w.quiet();
  assert.equal(w.sentTo('A').length, 1, 'still blocked after the reset');
  w.move('X', 'done');
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
});

// ---------------------------------------------------------------------------
// 3 and 5. Re-prompts: a stopped re-prompt, and a silent resume
// ---------------------------------------------------------------------------

const LAST_SESSION = '## YOUR LAST SESSION DID NOT REPORT';
// The session of the item's newest dispatch ends `completed` with nothing submitted.
async function silent(id = 'A') {
  w.endTurn(id);
  await w.report(id, 'completed');
  await w.quiet();
}

each('Q4.3 a stopped re-prompt goes out again with the section about the last session, and moves to in-progress', async () => {
  await building('A');
  await silent();
  assert.equal(w.sentTo('A').length, 2, 'the silent session is re-prompted');
  assert.ok(w.sentTo('A')[1].prompt.includes(LAST_SESSION));
  w.startTurn('A');
  await w.limited('A');
  const prompt = await resumesOnce('A', 2);
  assert.ok(prompt.includes(LAST_SESSION), prompt);
  assert.ok(prompt.includes('### Acceptance Criteria'), 'the prompt of the ended first arrival');
});

each('Q4.5 a resume whose session is silent is re-prompted once, with the first dispatch\'s prompt and the section about the last session', async () => {
  await stopped();
  await resumesOnce('A', 1);
  w.startTurn('A');
  await silent();
  assert.equal(w.sentTo('A').length, 3);
  const prompt = w.sentTo('A')[2].prompt;
  assert.ok(prompt.includes(LAST_SESSION), prompt);
  assert.ok(prompt.includes('### Acceptance Criteria'), 'the first dispatch\'s prompt');
  w.startTurn('A');
  await silent();
  assert.equal(w.sentTo('A').length, 3, 're-prompted once');
});

each('Q4.5 when the silent resume was of a re-prompt, a person is asked instead', async () => {
  await building('A');
  await silent();
  w.startTurn('A');
  await w.limited('A');
  await resumesOnce('A', 2);
  w.startTurn('A');
  await silent();
  assert.equal(w.sentTo('A').length, 3, 'no second re-prompt');
  assert.ok(w.parked('A') || w.items.A.status === 'needs-clarification', `a person is asked: ${w.items.A.status}`);
});

// ---------------------------------------------------------------------------
// 6. A report before the dispatch's own move to `in-progress`
// ---------------------------------------------------------------------------

// The next dispatch of `id` is refused at once: its limit report is handed in
// as the dispatch reaches the agent. Answers the report's handling.
function refusedAtOnce(id) {
  let handled = null;
  w.onSend = sent => {
    if (sent.id !== id) return;
    w.onSend = null;
    handled = w.deliver(w.limitReport(id, { correlationId: sent.envelopeId }), { settle: false });
    return handled;
  };
  return () => handled;
}

each('Q4.6 a report handled before a first dispatch\'s own move to in-progress leaves the item at ready with its hold', async () => {
  const handled = refusedAtOnce('A');
  w.add('A', { status: 'ready' });
  await w.settle();
  assert.ok(handled(), 'the report was handed in');
  await handled();
  await w.settle();
  assert.equal(w.items.A.status, 'ready');
  assert.ok(!w.statuses('A').includes('in-progress'), w.statuses('A').join(' '));
  assert.ok(w.holds().A, 'the hold stands');
  await resumesOnce('A', 1);
});

each('Q4.6 a report handled before a resume\'s own move to in-progress leaves the item at ready with its hold', async () => {
  await stopped();
  const handled = refusedAtOnce('A');
  await w.endPause();
  assert.ok(handled(), 'the report was handed in');
  await handled();
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.items.A.status, 'ready');
  assert.equal(w.statuses('A').at(-1), 'ready');
  assert.ok(w.holds().A, 'the hold stands');
  await resumesOnce('A', 2);
});

// ---------------------------------------------------------------------------
// 8. A stop between the resume's move and the hold's removal
// ---------------------------------------------------------------------------

each('Q4.8 ScrumMaster stopped after the resume\'s move to in-progress and before the removal of its hold leaves the item, after a restart, at in-progress with no hold and one dispatch in all', async () => {
  await stopped();
  w.stopAfter = p => p.command === 'transitionStatus' && p.workItemId === 'A' && p.status === 'in-progress';
  await w.endPause().catch(() => {});
  assert.ok(w.stopped, 'the stop was reached');
  assert.equal(w.items.A.status, 'in-progress');
  w.restart();
  await w.quiet();
  await w.quiet();
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.holds().A, undefined);
  assert.equal(w.sentTo('A').length, 2, 'the stopped dispatch and one resume');
});

// ---------------------------------------------------------------------------
// 10. A later dispatch already held goes out once
// ---------------------------------------------------------------------------

each('Q4.10 an item with a later cleared-block dispatch already held returns to ready, and that dispatch goes out once after the reset with its own evidence', async () => {
  await building('A');
  // Z's limit pauses the project while A's turn runs.
  await building('Z');
  await w.limited('Z');
  // A's blocker is cleared: a later dispatch, held by the pause.
  await handleBlockedClearedSideEffect('A', { messageId: 'unblock-A' });
  await w.settle();
  assert.equal(w.sentTo('A').length, 1, 'held by the pause');
  const later = w.holds().A;
  assert.ok(later, 'the later dispatch is held');
  assert.equal(later.path, 'cleared-block');
  // A's first turn then stops at the limit too, and its event is handled after the resume.
  await w.deliver(w.limitReport('A', { correlationId: w.sentTo('A')[0].envelopeId }), { settle: false });
  const late = w.events.filter(e => e.id === 'A');
  w.events = w.events.filter(e => e.id !== 'A');
  await w.settle();
  const hold = w.holds().A;
  assert.equal(w.items.A.status, 'ready');
  assert.equal(hold.dispatchId, later.dispatchId);
  assert.equal(hold.path, later.path);
  assert.deepEqual(hold.evidence, later.evidence);
  assert.equal(hold.limitedDispatch, w.flights().A.latestDispatch.dispatchId);
  assert.equal(hold.resumes, undefined);
  await w.endPause();
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2, 'the later dispatch goes out once');
  assert.ok(w.sentTo('A')[1].prompt.includes('BLOCKED marker'), 'with its own prompt, for a cleared block');
  assert.equal(w.items.A.status, 'in-progress');
  w.events.push(...late);
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2, 'the late event adds none');
  assert.equal(w.items.A.status, 'in-progress');
});

// ---------------------------------------------------------------------------
// 11. A verification with its verdict is closed
// ---------------------------------------------------------------------------

// Item A has reported pull request 1, so its verification is dispatched, and
// the verifier records `pass` in a turn that the limit then stops.
async function verdictThenLimit() {
  // Core creates no verification where an external tracker holds the status,
  // so the second mode begins once the verification is dispatched.
  const { mode } = w;
  w.mode = 'local';
  await building('A');
  w.pull(1);
  await reports();
  w.endTurn('A');
  const [verification] = w.verifications();
  assert.equal(verification.status, 'in-progress');
  const id = verification.id;
  w.mode = mode;
  w.startTurn(id);
  w.verdict(id, 'pass');
  w.endTurn(id, 'limited');
  return id;
}

each('Q4.11 a verification that recorded its verdict and then stopped at the limit is closed with it, and the project pauses', async () => {
  const id = await verdictThenLimit();
  await w.limited(id);
  await w.quiet();
  assert.equal(w.items[id].status, 'done');
  assert.ok(!w.statuses(id).slice(3).includes('ready'), `no move to ready hides the verdict: ${w.statuses(id).join(' ')}`);
  assert.equal(limitComments(id).length, 0);
  assert.ok(w.pause(), 'the project pauses');
  assert.equal(w.holds()[id], undefined);
  await w.endPause();
  await w.quiet();
  assert.equal(w.sentTo(id).length, 1, 'not dispatched again');
  assert.deepEqual(refused(), []);
});

each('Q4.11 when Core cannot be read at the first handling, the verification does not move, and a later handling closes it', async () => {
  const id = await verdictThenLimit();
  const report = w.limitReport(id);
  const rows = w.statuses(id).length;
  w.coreDown = true;
  await assert.rejects(w.deliver(report, { settle: false }));
  w.coreDown = false;
  await w.settle();
  assert.equal(w.items[id].status, 'in-progress');
  assert.equal(w.statuses(id).length, rows);
  assert.equal(w.pause(), null);
  await w.deliver(report);
  await w.quiet();
  assert.equal(w.items[id].status, 'done');
  assert.ok(w.pause());
  assert.equal(w.sentTo(id).length, 1);
});

// ---------------------------------------------------------------------------
// 12. A dispatch attempted again reaches the agent once
// ---------------------------------------------------------------------------

each('Q4.12 a dispatch attempted again after it was published reaches the agent once, and a limit report from that session returns the item to ready', async () => {
  w.add('A', { status: 'ready' });
  // A redelivery keeps the event's message id.
  const [arrival] = w.events.filter(e => e.id === 'A');
  arrival.messageId = 'arrival-of-A';
  await w.settle();
  w.events.push({ ...arrival });
  await w.settle();
  assert.equal(w.sentTo('A').length, 1);
  w.startTurn('A');
  await w.limited('A');
  await w.quiet();
  assert.equal(w.items.A.status, 'ready');
  assert.ok(w.holds().A);
  await resumesOnce('A', 1);
});

each('Q4.12 a dispatch attempted again after ScrumMaster stopped between the record and the publish reaches the agent once, and a limit report from that session returns the item to ready', async () => {
  w.stopAfterWrite = (key, value) => key.includes(':flights:') && value.includes('latestDispatch');
  w.add('A', { status: 'ready' });
  // A redelivery keeps the event's message id.
  const [arrival] = w.events.filter(e => e.id === 'A');
  arrival.messageId = 'arrival-of-A';
  await w.settle().catch(() => {});
  assert.ok(w.stopped, 'the stop was reached');
  assert.equal(w.sentTo('A').length, 0);
  w.restart();
  w.events = [{ ...arrival }];
  await w.quiet();
  assert.equal(w.sentTo('A').length, 1);
  w.startTurn('A');
  await w.limited('A');
  await w.quiet();
  assert.equal(w.items.A.status, 'ready');
  assert.ok(w.holds().A);
  await resumesOnce('A', 1);
});

each('Q4.7 the event of the limit\'s move, handled after the resume while Core still shows ready, gives one dispatch in all', async () => {
  await building('A');
  await w.deliver(w.limitReport('A'), { settle: false });
  const late = w.events.filter(e => e.id === 'A');
  w.events = w.events.filter(e => e.id !== 'A');
  // Core applies nothing more once the resume has gone out, so A still shows `ready`.
  w.onSend = sent => { if (sent.id === 'A') { w.onSend = null; w.coreLags = true; } };
  await w.endPause();
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.items.A.status, 'ready');
  w.events.push(...late);
  await w.settle();
  assert.equal(w.sentTo('A').length, 2, 'the stale arrival dispatches nothing');
  w.applyCommands();
  await w.quiet();
  assert.equal(w.sentTo('A').length, 2);
  assert.equal(w.items.A.status, 'in-progress');
});

// ---------------------------------------------------------------------------
// 3 and 10. `failed-verification` dispatches
// ---------------------------------------------------------------------------

const PASSED = { criterion: 'The list is sorted.', verdict: 'pass', proof: 'sorted output' };
const FAILING = [{ criterion: 'An unknown id answers 404.', verdict: 'fail', proof: 'GET /orders/9 answered 500' }, PASSED];
const reworks = (id = 'A') => w.sentTo(id).filter(({ prompt }) => reworkKeyOf(prompt));
const reworkRecord = () => JSON.parse(w.redis.get(admission.recordsKey('rework', 'acme'))).A.verdicts[0];
// The verifier's turn, long enough after the builder's that its grace is over.
const verifierFails = id => { w.offset += 3 * MINUTE; return w.turn(id, 'fail', FAILING); };

// Core starts no round of rework where an external tracker holds the status
// (Verdict Check and Rework REQ-06), so the second mode begins after `steps`.
async function inLocalMode(steps) {
  const { mode } = w;
  w.mode = 'local';
  await steps();
  w.mode = mode;
}

each('Q4.3 a stopped failed-verification dispatch goes out again, moves to in-progress, and has a dispatch id of its own', async () => {
  await inLocalMode(async () => {
    await building('A');
    w.pull(1);
    await reports();
    w.endTurn('A');
    await verifierFails(w.verifications()[0].id);
    await w.checks(2);
    assert.equal(reworks().length, 1);
  });
  const { roundAt } = reworkRecord();
  w.startTurn('A');
  w.endTurn('A', 'limited');
  await w.limited('A');
  await w.checks(2);
  assert.equal(reworks().length, 1, 'nothing goes out during the pause');
  await resumesOnce('A', w.sentTo('A').length);
  assert.equal(reworks().length, 2);
  assert.equal(reworkKeyOf(reworks()[1].prompt), reworkKeyOf(reworks()[0].prompt));
  assert.equal(reworkRecord().roundAt, roundAt, 'no new round of rework');
});

each('Q4.10 an item with a later failed-verification dispatch already held returns to ready, and that dispatch goes out once after the reset, with the real check for an open turn and the stopped turn limited', async () => {
  let heldBefore;
  await inLocalMode(async () => {
    await building('A');
    w.pull(1);
    await reports();
    w.endTurn('A');
    const id = w.verifications()[0].id;
    // The item was done, another writer got its files, and a person took it back.
    w.move('A', 'done');
    await w.settle();
    w.add('B', { status: 'ready', writes_files: ['src/A/'] });
    await w.settle();
    w.move('A', 'in-progress');
    await w.settle();
    await verifierFails(id);
    await w.checks(2);
    heldBefore = w.holds().A;
    assert.equal(heldBefore.path, 'failed-verification');
  });
  // The builder's newest turn stops at the limit, and its report comes through the gateway.
  w.startTurn('A');
  w.endTurn('A', 'limited');
  await w.deliver(w.limitReport('A'), { settle: false });
  const late = w.events.filter(e => e.id === 'A');
  w.events = w.events.filter(e => e.id !== 'A');
  await w.settle();
  const held = w.holds().A;
  assert.deepEqual([held.dispatchId, held.path, held.resumes], [heldBefore.dispatchId, 'failed-verification', undefined]);
  assert.ok(held.limitedDispatch);
  assert.equal(w.items.A.status, 'ready');
  w.move('B', 'done');
  await w.settle();
  await w.endPause();
  await w.checks(2);
  assert.equal(reworks().length, 1, 'the held dispatch goes out once');
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.holds().A, undefined);
  w.events.push(...late);
  await w.quiet();
  await w.checks(2);
  assert.equal(reworks().length, 1, 'the limit move\'s event adds none');
  assert.equal(w.items.A.status, 'in-progress');
});

// ---------------------------------------------------------------------------
// 3 and 15. Conflict turns
// ---------------------------------------------------------------------------

const conflictRecovery = require('../src/conflictRecovery');
const PULL = 'https://github.com/acme/app/pull/1';
const STOPS = /makes no further attempt/;
const conflicts = () => JSON.parse(w.redis.get(admission.recordsKey('conflicts', 'acme')) || '{}');
const isQueued = id => conflictRecovery.turnIsOpen(
  { full: structuredClone(w.items[id]), flight: w.flights()[id] || null }, conflicts()[PULL] || null, () => Date.now() + 10 * 60 * 1000,
);

// Item A in review with pull request 1, which conflicts, so its repair is out.
async function repairing() {
  await building('A');
  w.records_pr('A', 1);
  w.pull(1, undefined, { mergeable: 'CONFLICTING' });
  w.endTurn('A');
  w.move('A', 'in-review');
  await w.settle();
  w.offset += 10 * MINUTE;
  await w.check();
  assert.equal(w.sentTo('A').length, 2, 'the repair is out');
  assert.match(w.sentTo('A')[1].prompt, /pull\/1/);
}

each('Q4.3 a stopped conflict repair is dispatched again with its pull request, moves to in-progress, and has a dispatch id of its own', async () => {
  await repairing();
  w.startTurn('A');
  w.endTurn('A', 'limited');
  await w.limited('A');
  const prompt = await resumesOnce('A', 2);
  assert.match(prompt, /pull\/1/);
});

each('Q4.15 a conflict turn stopped at the limit causes no stop comment, and its resume leaves the count unchanged; the check runs once before the resume and once after it', async () => {
  await repairing();
  const { dispatches } = conflicts()[PULL];
  w.startTurn('A');
  w.endTurn('A', 'limited');
  assert.equal(await isQueued('A'), true, 'before its report, the stopped turn is queued');
  await w.limited('A');
  assert.equal(await isQueued('A'), true, 'the hold of the stop is the queued turn');
  await w.check(10 * MINUTE);
  assert.equal(w.comments('A', STOPS).length, 0);
  assert.equal(conflicts()[PULL].dispatches, dispatches);
  await resumesOnce('A', 2);
  await w.check(MINUTE);
  assert.equal(w.comments('A', STOPS).length, 0);
  assert.equal(conflicts()[PULL].dispatches, dispatches, 'no new attempt is counted');
  assert.equal(w.sentTo('A').length, 3);
});

each('Q4.15 when a person moves the stopped conflict item to in-review during the pause, the hold ends and the turn no longer counts as queued', async () => {
  await repairing();
  w.startTurn('A');
  w.endTurn('A', 'limited');
  await w.limited('A');
  assert.equal(await isQueued('A'), true);
  w.move('A', 'in-review');
  await w.quiet();
  assert.equal(w.holds().A, undefined, 'the hold of the stop ends');
  assert.equal(await isQueued('A'), false);
  assert.equal(w.comments('A', STOPS).length, 0);
});

each('Q4.3 a stopped pipeline retry is dispatched again with its failing stage and log tail, moves to in-progress, and has a dispatch id of its own', async () => {
  await building('A');
  w.records_pr('A', 1);
  w.pull(1);
  w.endTurn('A');
  w.move('A', 'in-review');
  await w.settle();
  await handlePipelineRetry({
    type: 'pipeline_retry', workItemId: 'A', build_url: 'https://ci.acme.test/job/7', build_number: 7,
    failed_stage: 'Unit tests', failure_log: 'expected 404, got 500',
  }, { messageId: 'retry-1', project: 'acme' }, 'acme');
  await w.settle();
  assert.equal(w.sentTo('A').length, 2, 'the retry is out');
  assert.ok(w.sentTo('A')[1].prompt.includes('Failed stage: Unit tests'));
  w.startTurn('A');
  w.endTurn('A', 'limited');
  await w.limited('A');
  const prompt = await resumesOnce('A', 2);
  assert.ok(prompt.includes('Failed stage: Unit tests'), prompt);
  assert.ok(prompt.includes('expected 404, got 500'), 'with the log tail');
});

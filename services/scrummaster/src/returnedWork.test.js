'use strict';

// Returned Work and Commit Names REQ-01 and REQ-03: a person's return reads the
// state of the item's newest recorded pull request at the send, and the prompt
// says it. The world, with its stand-in Core and code host, is
// verifications.test.js's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { w, world, enable, nextId, PROJECT, ROOT, url } = require('../test/support/verificationWorld');
const admission = require('./admission');
const { offerHeldWork } = require('./dispatchConsumer');

const TEXTS = {
  open: /The pull request you delivered is still open\./,
  merged: /The pull request you delivered has already merged\./,
  closed: /The pull request you delivered was closed without a merge\./,
  unknown: /Vertair could not read whether the pull request you delivered is open or merged\./,
  none: /No pull request is recorded for this work item\./,
};
const stateOf = prompt => Object.keys(TEXTS).filter(state => TEXTS[state].test(prompt));
const returns = (id = 'A') => w.sentTo(id).filter(({ prompt }) => /A human reviewer requested rework/.test(prompt));

// Item `id`, delivered and in review, whose recorded pull requests are `artifacts`.
async function delivered(t, artifacts, id = 'A', { agent = 'backend-agent' } = {}) {
  world(t);
  enable([agent]);
  w.add(id, { status: 'in-review', artifacts, assignee_agent_id: agent });
  await w.settle();
  w.pullRequests.length = 0;
}
// A person sends it back.
async function returned(id = 'A') {
  w.move(id, 'in-progress');
  await w.settle();
}
const recorded = (n, createdAt = '2026-01-01T00:00:00Z', reference = url(n)) => ({ artifact_type: 'pull_request', reference, created_at: createdAt });

const STATES = [
  { state: 'open', pull: { state: 'open' } },
  { state: 'merged', pull: { state: 'closed', merged: true } },
  { state: 'closed', pull: { state: 'closed', merged: false } },
];

for (const { state, pull } of STATES) {
  test(`REQ-01: a return whose pull request is ${state} says ${state}, after one request`, async t => {
    await delivered(t, [recorded(7)]);
    w.pull(7, undefined, pull);
    await returned();
    const [sent] = returns();
    assert.equal(returns().length, 1);
    assert.deepEqual(stateOf(sent.prompt), [state]);
    assert.equal(/has already merged/.test(sent.prompt), state === 'merged');
    if (state !== 'merged') assert.ok(sent.prompt.includes(`Pull request: ${url(7)}`));
    assert.deepEqual(w.pullRequests, ['/repos/acme/app/pulls/7']);
  });
}

test('REQ-01: a return with no recorded pull request says none, and makes no request', async t => {
  for (const artifacts of [[], undefined, [{ artifact_type: 'design', reference: 'x', created_at: '2026-01-01T00:00:00Z' }]]) {
    await delivered(t, artifacts || []);
    if (artifacts === undefined) delete w.items.A.artifacts;
    await returned();
    assert.deepEqual(returns().map(({ prompt }) => stateOf(prompt)), [['none']]);
    assert.deepEqual(w.pullRequests, []);
  }
});

test('REQ-01: a pull request of another repository says unknown, makes no request, and is logged', async t => {
  await delivered(t, [recorded(7, undefined, 'https://github.com/other/app/pull/7')]);
  await returned();
  const [sent] = returns();
  assert.deepEqual(stateOf(sent.prompt), ['unknown']);
  assert.deepEqual(w.pullRequests, []);
  assert.ok(w.logs.some(line => line.includes('[dispatchConsumer] A:') && line.includes('other-repository')));
});

const notRead = kind => w.logs.filter(line => line.includes('[dispatchConsumer] A:') && line.includes(`was not read (${kind})`));

test('REQ-01: a reference that is not an address says unknown, makes no request, and is logged as not-an-address', async t => {
  await delivered(t, [recorded(7, undefined, 'see the branch')]);
  await returned();
  assert.equal(returns().length, 1);
  assert.deepEqual(stateOf(returns()[0].prompt), ['unknown']);
  assert.deepEqual(w.pullRequests, []);
  assert.equal(notRead('not-an-address').length, 1);
  assert.equal(notRead('other-repository').length, 0);
});

test('REQ-01: a project whose repository cannot be determined says unknown, makes no request, and is logged as no-repository', async t => {
  const config = path.join(ROOT, PROJECT, 'src', '.git', 'config');
  const kept = fs.readFileSync(config, 'utf8');
  t.after(() => fs.writeFileSync(config, kept));
  await delivered(t, [recorded(7)]);
  w.pull(7);
  fs.rmSync(config);
  await returned();
  assert.equal(returns().length, 1);
  assert.deepEqual(stateOf(returns()[0].prompt), ['unknown']);
  assert.deepEqual(w.pullRequests, []);
  assert.equal(notRead('no-repository').length, 1);
});

test('REQ-01: a return of an item of the Refinement Agent with a recorded pull request is one dispatch and makes no request', async t => {
  await delivered(t, [recorded(7)], 'A', { agent: 'refinement-agent' });
  w.pull(7);
  const sentBefore = w.sentTo('A').length;
  await returned();
  assert.equal(w.sentTo('A').length - sentBefore, 1, 'one dispatch');
  assert.deepEqual(w.pullRequests, []);
});

test('REQ-01: an address recorded in another form is named in its normal form', async t => {
  await delivered(t, [recorded(7, undefined, 'https://GitHub.com/Other/App/pull/7/')]);
  await returned();
  const [sent] = returns();
  assert.deepEqual(stateOf(sent.prompt), ['unknown']);
  assert.ok(sent.prompt.includes('Pull request: https://github.com/other/app/pull/7'));
  assert.deepEqual(w.pullRequests, []);
});

test('REQ-01: a code host that fails says unknown, after one request, and the failure is logged with the item', async t => {
  await delivered(t, [recorded(7)]);
  w.pull(7);
  w.sourceDown = true;
  await returned();
  const [sent] = returns();
  assert.deepEqual(stateOf(sent.prompt), ['unknown']);
  assert.ok(sent.prompt.includes(`Pull request: ${url(7)}`));
  assert.deepEqual(w.pullRequests, ['/repos/acme/app/pulls/7']);
  assert.ok(w.logs.some(line => line.includes('[dispatchConsumer] A:') && line.includes('request-failed')));
});

test('REQ-01: the newer of two recorded pull requests is read, whatever the order of the list', async t => {
  for (const order of [[1, 2], [2, 1]]) {
    const at = { 1: '2026-01-01T00:00:00Z', 2: '2026-01-02T00:00:00Z' };
    await delivered(t, order.map(n => recorded(n, at[n])));
    w.pull(1, undefined, { state: 'closed', merged: true });
    w.pull(2);
    await returned();
    assert.deepEqual(returns().map(({ prompt }) => stateOf(prompt)), [['open']]);
    assert.ok(returns()[0].prompt.includes(`Pull request: ${url(2)}`));
    assert.deepEqual(w.pullRequests, ['/repos/acme/app/pulls/2']);
  }
});

test('REQ-01: a return held while its pull request is open and released after the merge says merged', async t => {
  await delivered(t, [recorded(7)]);
  w.pull(7);
  // Another writer holds the item's files, so the return is held.
  w.add('B', { status: 'ready', writes_files: ['src/A/'] });
  await w.settle();
  assert.equal(w.sentTo('B').length, 1);
  await returned();
  assert.equal(returns().length, 0);
  assert.equal((await admission.readHolds(PROJECT)).A.path, 'rework');
  assert.deepEqual(w.pullRequests, [], 'a held return reads nothing');
  w.pulls[7] = { ...w.pulls[7], state: 'closed', merged: true };
  w.move('B', 'done');
  await w.settle();
  await offerHeldWork(PROJECT);
  assert.deepEqual(returns().map(({ prompt }) => stateOf(prompt)), [['merged']]);
  assert.deepEqual(w.pullRequests, ['/repos/acme/app/pulls/7']);
});

// REQ-03: the state changes the prompt and nothing else.
const REQ_03 = [
  { name: 'open', arrange: () => w.pull(7) },
  { name: 'merged', arrange: () => w.pull(7, undefined, { state: 'closed', merged: true }) },
  { name: 'a host error', arrange: () => { w.pull(7); w.sourceDown = true; } },
  { name: 'no token', arrange: () => { w.pull(7); fs.rmSync(path.join(ROOT, PROJECT, '.env')); } },
];

for (const c of REQ_03) {
  test(`REQ-03: a return with ${c.name} is one dispatch, one session, the same comments and no new round`, async t => {
    await delivered(t, [recorded(7)]);
    c.arrange();
    const comments = w.items.A.comments.map(comment => comment.body);
    const rounds = w.redis.get(admission.recordsKey('rework', PROJECT)) ?? null;
    const sentBefore = w.sent.length;
    await returned();
    w.startTurn('A');
    assert.equal(w.sent.length - sentBefore, 1, 'one dispatch');
    assert.equal(returns().length, 1);
    assert.equal(w.steps.A.length, 1, 'one session');
    assert.deepEqual(w.items.A.comments.map(comment => comment.body), comments, 'the same comments');
    assert.equal(w.redis.get(admission.recordsKey('rework', PROJECT)) ?? null, rounds, 'no new round');
    assert.equal(w.pullRequests.length, c.name === 'no token' ? 0 : 1);
    const expected = { open: 'open', merged: 'merged', 'a host error': 'unknown', 'no token': 'unknown' }[c.name];
    assert.deepEqual(stateOf(returns()[0].prompt), [expected]);
    if (c.name === 'no token') fs.writeFileSync(path.join(ROOT, PROJECT, '.env'), `GH_TOKEN=${nextId('stand-in')}\n`);
  });
}

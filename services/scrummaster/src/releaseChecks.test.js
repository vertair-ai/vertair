'use strict';

// Release Candidate Verdict REQ-02, REQ-03, REQ-06 and REQ-07, through what
// starts them in the service: Core's events at the dispatch consumer, a
// verifier's report at the gateway and the project check that the timer runs.
// The world is verifications.test.js's. Core's half of a release, which is its
// detail, the check's id and the two events, is given here.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  w, world, enable, building, accepted, pinOf, nextId, PROJECT, QE, MINUTE, sha,
} = require('../test/support/verificationWorld');
const admission = require('./admission');
const jenkins = require('./jenkins');

const CRITERIA = ['Story Orders: An unknown id answers 404.', 'Release: The smoke check passes.'];
const COMMIT = sha('c');

// A release whose candidate's report Core has recorded, and that event.
let teardowns;
function release(id = 'R', { status = 'in-review', project = PROJECT, ...detail } = {}) {
  w.add(id, {
    type: 'release', status, project, criteria: null, assignee_agent_id: null, display_name: `Release ${id}`,
    releaseDetail: {
      work_item_id: id, recorded: true, candidate_sha: COMMIT, build_identifier: 'rc-7', preview_url: 'https://preview.acme.test',
      criteria: CRITERIA, checkId: crypto.randomUUID(), ...detail,
    },
  });
  const { candidate_sha: candidateSha, checkId } = w.items[id].releaseDetail;
  return { eventType: 'work_item.release_candidate_recorded', id, messageId: nextId('event'), data: { id, candidateSha, buildIdentifier: 'rc-7', previewUrl: 'https://preview.acme.test', checkId } };
}
function start(t) {
  world(t);
  teardowns = [];
  t.mock.method(jenkins, 'triggerPreviewTeardown', async ref => { teardowns.push(ref.workItemId); });
}
async function deliver(event) {
  w.events.push({ ...event });
  await w.settle();
}
const checkOf = (id = 'R') => w.items[w.items[id].releaseDetail.checkId];
// ... whose check is dispatched.
async function checking(t, detail) {
  start(t);
  await deliver(release('R', detail));
  assert.equal(checkOf().status, 'in-progress');
  return checkOf().id;
}
// Core's move of a cancelled release, with or without its event.
async function cancels(id = 'R', { isLost = false } = {}) {
  w.move(id, 'cancelled');
  if (!isLost) w.events.push({ eventType: 'work_item.jira_release_event', id, data: { kind: 'abandoned', workItemId: id, project: PROJECT } });
  await w.settle();
}
const forget = () => { for (const key of [...w.redis.keys()]) if (key.startsWith('vertair:idem:publish:')) w.redis.delete(key); };
const noVerdict = (id = 'R') => w.comments(id, /ended without a verdict/);
// Nothing of a pull request's or a story's path was taken for the release.
function neitherReworkedNorParked(checkId) {
  assert.equal(w.made('park'), 0);
  assert.equal(w.made('create'), 1);
  assert.deepEqual(w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId !== checkId), []);
  assert.equal(w.commands.filter(c => c.workItemId === checkId && c.status === 'ready').length, 1);
  assert.equal(w.sentTo(checkId).length, 1);
}

// ---------------------------------------------------------------------------
// REQ-02
// ---------------------------------------------------------------------------

test('REQ-02: the recorded candidate gets one check with the id that Core gave, its properties and its link, created, linked and made ready in that order', async t => {
  start(t);
  const event = release();
  await deliver(event);
  const check = checkOf();
  assert.deepEqual([check.id, check.display_name, check.type, check.assignee_agent_id, check.parent_id], [event.data.checkId, 'Verify release: R', 'story', QE, null]);
  assert.equal(check.storyDetail.acceptance_criteria, CRITERIA.map(line => `- ${line}`).join('\n'));
  assert.match(check.description, new RegExp(`^Commit: ${COMMIT}$`, 'm'));
  assert.match(check.description, /Release R/);
  assert.deepEqual(check.links, [{ link_type: 'verifies', from_work_item_id: check.id, to_work_item_id: 'R' }]);
  assert.deepEqual(w.commands.slice(0, 3).map(c => [c.command, c.input ? c.input.status : c.status]), [['create', 'proposed'], ['createLink', undefined], ['transitionStatus', 'ready']]);
  assert.equal(w.sentTo(check.id).length, 1);
  accepted();
});

for (const [when, clear] of [['while Redis knows the commands', () => {}], ['after Redis forgot them', forget]]) {
  test(`REQ-02: the event delivered twice gives one check and one dispatch, ${when}`, async t => {
    start(t);
    const event = release();
    await deliver(event);
    clear();
    await deliver(event);
    assert.equal(w.verifications().length, 1);
    assert.equal(w.made('create'), 1);
    assert.equal(w.sentTo(checkOf().id).length, 1);
    accepted();
  });
}

for (const step of ['create', 'createLink', 'transitionStatus']) {
  for (const [how, resume] of [['the event is delivered again', event => deliver(event)], ['the project is checked', () => w.check()]]) {
    test(`REQ-02: ScrumMaster stopped after \`${step}\` completes the check when ${how}`, async t => {
      start(t);
      const event = release();
      w.stopAfter = payload => payload.command === step;
      await deliver(event).catch(() => {});
      assert.equal(w.stopped, true);
      w.restart();
      await resume(event);
      const check = checkOf();
      assert.equal(check.links.length, 1);
      assert.equal(check.status, 'in-progress');
      assert.equal(w.sentTo(check.id).length, 1);
      for (const command of ['create', 'createLink']) assert.equal(w.made(command), 1);
      accepted();
    });
  }
}

test('REQ-02: an error of Core raises, so that the event is delivered again, and the check is then created', async t => {
  start(t);
  const event = release();
  w.events.length = 0;
  w.coreDown = true;
  await assert.rejects(deliver(event));
  w.coreDown = false;
  await deliver(event);
  assert.equal(checkOf().status, 'in-progress');
});

for (const [why, detail, data] of [
  ['was cancelled before the event arrives', { status: 'cancelled' }],
  ['is not at `in-review` yet', { status: 'in-progress' }],
  ['has another candidate than the event', {}, { candidateSha: sha('e') }],
]) {
  test(`REQ-02: a release that ${why} gets no check and no comment`, async t => {
    start(t);
    const event = release('R', detail);
    await deliver({ ...event, data: { ...event.data, ...data } });
    assert.deepEqual(w.commands, []);
  });
}

test('REQ-02: a release with no criteria gets one comment that there was nothing to check, and no check', async t => {
  start(t);
  const event = release('R', { criteria: [], checkId: null });
  await deliver(event);
  forget();
  await deliver(event);
  await w.check();
  assert.equal(w.verifications().length, 0);
  assert.equal(w.comments('R').length, 1);
  assert.match(w.comments('R')[0], /There was nothing to check/);
});

test('REQ-02: a candidate with the contents of another commit gets no check, and the comment names that reason', async t => {
  start(t);
  await deliver(release('R', { checkId: null }));
  assert.equal(w.verifications().length, 0);
  assert.equal(w.comments('R').length, 1);
  assert.match(w.comments('R')[0], /contents belong to another commit/);
});

test('REQ-02: with the Quality Engineer not enabled, the event and two periodic checks leave one comment and no command for the check, and the next check after it is enabled creates it', async t => {
  start(t);
  enable(['backend-agent']);
  await deliver(release());
  await w.check();
  forget();
  await w.check(5 * MINUTE);
  const { checkId } = w.items.R.releaseDetail;
  assert.deepEqual([...new Set(w.commands.map(c => `${c.command} ${c.workItemId}`))], ['appendComment R']);
  assert.equal(w.comments('R').length, 1);
  assert.match(w.comments('R')[0], /has no release check, because the Quality Engineer is not enabled/);
  assert.ok(w.items.R.comments[0].source_message_id.includes(checkId));

  enable(['backend-agent', QE]);
  await w.check(5 * MINUTE);
  assert.equal(checkOf().status, 'in-progress');
  assert.equal(w.comments('R').length, 1);
  accepted();
});

for (const [what, detail, mode] of [['Core does not record', { recorded: false }, 'local'], ['stands in a project whose status an external tracker holds', {}, 'jira']]) {
  test(`REQ-02, Release in Vertair section 4.4: an external-tracker release, which ${what}, gets no check and no comment, on the event and in a periodic check`, async t => {
    start(t);
    const event = release('R', detail);
    w.mode = mode;
    await deliver(event);
    await w.check();
    assert.deepEqual(w.commands, []);
    assert.equal(w.verifications().length, 0);
  });
}

// ---------------------------------------------------------------------------
// REQ-03
// ---------------------------------------------------------------------------

test('REQ-03: the Pin is the candidate, and the prompt holds the commit, the build, the address and the criteria', async t => {
  const id = await checking(t);
  const [{ prompt }] = w.sentTo(id);
  assert.equal(pinOf(prompt), COMMIT);
  for (const text of [`Candidate: ${COMMIT}`, 'Build: rc-7', 'Preview address: https://preview.acme.test', ...CRITERIA]) assert.ok(prompt.includes(text), text);
  accepted();
});

test('REQ-03: a second dispatch of a check holds the criteria again, and what the release records then', async t => {
  const id = await checking(t);
  await w.turn(id, null);
  w.items.R.releaseDetail.preview_url = null;
  w.move(id, 'ready');
  await w.settle();
  const [, { prompt }] = w.sentTo(id);
  assert.equal(pinOf(prompt), COMMIT);
  for (const text of ['Preview address: none', ...CRITERIA]) assert.ok(prompt.includes(text), text);
});

test('REQ-03: during a repair of the integration build the release\'s own check is dispatched, and a `Verify release` item that a person made is held', async t => {
  start(t);
  await building('S');
  w.redis.set(admission.recordsKey('repairs', PROJECT), JSON.stringify({ S: { workItemId: 'S', buildUrl: 'https://ci/job/dev/7/', markedAt: new Date().toISOString() } }));
  await admission.rebuildNow(PROJECT);
  await deliver(release());
  w.add('P', { status: 'ready', assignee_agent_id: QE, display_name: 'Verify release: R' });
  await w.settle();
  assert.deepEqual([checkOf().id, 'P'].map(id => w.sentTo(id).length), [1, 0]);
  accepted();
});

test('REQ-03: a `Verify release` item that a person made is dispatched the same way, and is never the current check: no limit, no comment on the release, no cancellation', async t => {
  const id = await checking(t);
  await w.turn(id, 'pass');
  w.add('P', { status: 'ready', assignee_agent_id: QE, display_name: 'Verify release: R' });
  await w.settle();
  assert.equal(pinOf(w.sentTo('P')[0].prompt), COMMIT);
  assert.ok(w.sentTo('P')[0].prompt.includes('Preview address: https://preview.acme.test'));
  const before = w.commands.length;
  await w.check(61 * MINUTE);
  await cancels();
  await w.check();
  assert.deepEqual(w.commands.slice(before).filter(c => ['P', 'R'].includes(c.workItemId) && c.command === 'transitionStatus'), []);
  assert.deepEqual(noVerdict(), []);
});

// ---------------------------------------------------------------------------
// REQ-06, and each place that tests the kind
// ---------------------------------------------------------------------------

for (const verdict of ['pass', 'fail']) {
  test(`REQ-06: \`close\`: the verdict \`${verdict}\` ends the check as \`done\`, with no rework and no second try for a release check`, async t => {
    const id = await checking(t);
    await w.turn(id, verdict, [{ criterion: CRITERIA[0], verdict, proof: 'seen' }]);
    assert.equal(checkOf().status, 'done');
    await w.check();
    await w.check(61 * MINUTE);
    assert.equal(checkOf().status, 'done');
    neitherReworkedNorParked(id);
    assert.deepEqual(w.comments('R'), []);
    accepted();
  });
}

test('REQ-06: `close` in a periodic check: a verdict whose end of the turn was lost ends the check as `done`, and nothing else', async t => {
  const id = await checking(t);
  w.startTurn(id);
  w.verdict(id, 'fail');
  w.endTurn(id);
  await w.check(20 * MINUTE);
  await w.check(61 * MINUTE);
  assert.equal(checkOf().status, 'done');
  neitherReworkedNorParked(id);
  accepted();
});

test('REQ-06: `endWithoutVerdict`, time limit: with no open pull request, a check with no report becomes `failed` after 60 minutes, with one comment on it and one on the release, no second try and no parking', async t => {
  const id = await checking(t);
  assert.deepEqual(w.pulls, {});
  await w.check(58 * MINUTE);
  assert.equal(checkOf().status, 'in-progress');
  await w.check(3 * MINUTE);
  assert.equal(checkOf().status, 'failed');
  await w.check(5 * MINUTE);
  forget();
  await w.check(5 * MINUTE);
  assert.equal(checkOf().status, 'failed');
  assert.equal(w.comments(id, /for 60 minutes/).length, 1);
  assert.equal(noVerdict().length, 1);
  assert.match(noVerdict()[0], /neither a verdict nor a failure for 60 minutes/);
  neitherReworkedNorParked(id);
  accepted();
});

test('REQ-06: `endWithoutVerdict`, already failed: a turn that fails with no verdict leaves the check `failed`, with one comment on the release, no second try and no parking', async t => {
  const id = await checking(t);
  await w.turn(id, null);
  assert.equal(checkOf().status, 'failed');
  await w.check(5 * MINUTE);
  forget();
  await w.check(61 * MINUTE);
  assert.equal(checkOf().status, 'failed');
  assert.equal(noVerdict().length, 1);
  assert.match(noVerdict()[0], /its turn failed/);
  neitherReworkedNorParked(id);
  accepted();
});

test('REQ-06: a check that is run again and ends the same way adds its own comment on the release', async t => {
  const id = await checking(t);
  for (const runs of [1, 2]) {
    await w.turn(id, null);
    await w.check(5 * MINUTE);
    await w.check(5 * MINUTE);
    assert.equal(noVerdict().length, runs);
    w.move(id, 'ready');
    await w.settle();
  }
  await w.turn(id, 'pass');
  assert.equal(checkOf().status, 'done');
  await w.check();
  assert.equal(noVerdict().length, 2);
  accepted();
});

test('REQ-06: a release whose event was dropped, with no open pull request, gets its check from the next periodic check, once', async t => {
  start(t);
  release();
  release('N', { criteria: [], checkId: null });
  release('Q', { status: 'in-progress' });
  await w.check();
  await w.check(5 * MINUTE);
  assert.deepEqual(w.verifications().map(item => item.id), [checkOf().id]);
  assert.equal(w.made('create'), 1);
  assert.equal(w.sentTo(checkOf().id).length, 1);
  accepted();
});

test('REQ-06: a check that a late periodic check completes is not failed by its time limit in the same check', async t => {
  start(t);
  const event = release();
  w.stopAfter = payload => payload.command === 'createLink';
  await deliver(event).catch(() => {});
  w.restart();
  await w.check(61 * MINUTE);
  assert.equal(checkOf().status, 'in-progress');
  accepted();
});

// ---------------------------------------------------------------------------
// REQ-07
// ---------------------------------------------------------------------------

for (const [how, isLost] of [['its event', false], ['the next periodic check, when the event is dropped', true]]) {
  test(`REQ-07: a release cancelled while the verifier runs has its check \`cancelled\` by ${how}, with one comment and no verdict`, async t => {
    const id = await checking(t);
    w.startTurn(id);
    await cancels('R', { isLost });
    if (isLost) await w.check();
    assert.equal(checkOf().status, 'cancelled');
    assert.deepEqual(teardowns, isLost ? [] : ['R']);
    w.endTurn(id);
    await w.report(id, 'failed');
    await w.check(5 * MINUTE);
    await w.check(61 * MINUTE);
    assert.equal(checkOf().status, 'cancelled');
    assert.equal(w.comments(id, /its release R is `cancelled`/).length, 1);
    assert.equal(w.values[id], undefined);
    assert.deepEqual(noVerdict(), []);
    neitherReworkedNorParked(id);
    accepted();
  });
}

test('REQ-07: a check that ended as `failed` is open, so it is cancelled with its release', async t => {
  const id = await checking(t);
  await w.turn(id, null);
  await cancels();
  assert.equal(checkOf().status, 'cancelled');
  assert.equal(w.comments(id, /its release R is `cancelled`/).length, 1);
});

test('REQ-07: a check that is `done` stays as it is', async t => {
  const id = await checking(t);
  await w.turn(id, 'fail');
  await cancels();
  await w.check();
  assert.equal(checkOf().status, 'done');
  assert.deepEqual(w.comments(id, /cancelled/), []);
  assert.deepEqual(teardowns, ['R']);
});

test('REQ-07: the teardown of the preview starts also when Core cannot give the release, and the next periodic check cancels the check', async t => {
  await checking(t);
  w.move('R', 'cancelled');
  w.events.length = 0;
  w.coreDown = true;
  await deliver({ eventType: 'work_item.jira_release_event', id: 'R', data: { kind: 'abandoned', workItemId: 'R', project: PROJECT } });
  w.coreDown = false;
  assert.deepEqual(teardowns, ['R']);
  assert.equal(checkOf().status, 'in-progress');
  await w.check();
  assert.equal(checkOf().status, 'cancelled');
});

test('REQ-07: a new release of the same project gets its own check', async t => {
  const id = await checking(t);
  await cancels();
  await deliver(release('R2', { candidate_sha: sha('f') }));
  assert.notEqual(checkOf('R2').id, id);
  assert.equal(checkOf('R2').status, 'in-progress');
  assert.equal(pinOf(w.sentTo(checkOf('R2').id)[0].prompt), sha('f'));
  assert.equal(checkOf().status, 'cancelled');
  accepted();
});

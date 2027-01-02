'use strict';

// Quota-Aware Dispatch REQ-04 and REQ-05, as track S4 builds them: a `limited`
// report at the gateway, handled in one section of the real admission queue.
// The world is admission.test.js's: Core is an in-memory stand-in that applies
// ScrumMaster's commands, and Redis is a Map that outlives a restart. Every
// dispatch goes through the real dispatch consumer, so each report names the
// envelope of a dispatch that was really published.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: { ...FIXTURE_TABLES, tools: { ...FIXTURE_TABLES.tools, 'qe-report': [] } } });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-limits-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
const PROJECT = 'acme';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [{
    name: PROJECT,
    agents: ['backend-agent', 'frontend-agent', 'refinement-agent', 'quality-engineer-agent', 'pm-drafting-agent'],
  }],
}));
process.env.MEMORY_API_URL = '';
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const axios = require('axios');
const redis = require('./redis');
const { fromStreamFields } = require('./envelope');
const handlers = require('./handlers');
const canonicalWorkItems = require('./canonicalWorkItems');
const taskStore = require('./a2a/taskStore');
const admission = require('./admission');
const registry = require('./registry');
const streams = require('./streams');
const { handleWorkItemEventEnvelope, _resetOffers } = require('./dispatchConsumer');
const { _handleTaskStatus: handleTaskStatus } = require('./gateway');
const pause = require('./pause');
const limits = require('./limits');

// ---------------------------------------------------------------------------
// The world: Core, Redis and the agents' streams
// ---------------------------------------------------------------------------

const LOCAL = 'local';
const EXTERNAL = 'jira';

function world(t, { mode = LOCAL } = {}) {
  // A test that builds several worlds must not stack their mocks: they would be
  // restored in the order they were made, and one would stay for the next test.
  t.mock.reset();
  const w = { items: {}, archive: {}, sent: [], commands: [], redis: new Map(), reachable: true, delay: 0, afterReads: null };
  let clock = Date.now();
  let rowId = 0;
  const now = () => { clock = Math.max(clock + 1, Date.now()); return new Date(clock).toISOString(); };

  // An item that has reached `status` by the moves that a person makes.
  w.add = (id, { status = 'ready', agent = 'backend-agent', files = null, services = null, ...over } = {}) => {
    w.items[id] = {
      id, project: PROJECT, type: 'task', status: 'proposed', baseline: 'proposed', external_key: null, parent_id: null,
      display_name: `Item ${id}`, description: '', comments: [], links: [], assignee_agent_id: agent, assignee_user: null,
      writes_files: files, writes_services: services, history: [], ...over,
    };
    if (status !== 'proposed') w.move(id, status);
  };
  w.move = (id, status, { actor = 'a-person', baseline = status } = {}) => {
    const item = w.items[id];
    if (item.status === status) return;
    rowId += 1;
    item.history.push({ id: `row-${rowId}`, field: 'status', old_value: item.status, new_value: status, actor, occurred_at: now() });
    item.status = status;
    item.baseline = baseline;
  };
  // Core gives a link with the items at both of its ends.
  w.block = (id, by) => {
    for (const end of [id, by]) {
      if (w.items[end]) w.items[end].links.push({ link_type: 'blocks', from_work_item_id: by, to_work_item_id: id });
    }
  };
  // A dispatch message in Core's archive.
  w.archived = (id, metadata = { effectiveConfiguration: { agentId: w.items[id].assignee_agent_id, tools: { granted: ['edit-file'] }, versions: {} } }) => {
    (w.archive[id] = w.archive[id] || []).push({ messageId: `archived-${id}-${rowId}`, direction: 'dispatch', timestamp: now(), metadata });
  };

  const read = async answer => {
    if (w.delay) await new Promise(resolve => setTimeout(resolve, w.delay));
    if (!w.reachable) throw new Error('connect ECONNREFUSED');
    return answer === null ? null : structuredClone(answer);
  };
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => read(w.items[id] || null));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode, jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => read(w.archiveDown ? raise('archive unreadable') : w.archive[id] ? { taskId: id, messages: w.archive[id] } : null));
  t.mock.method(canonicalWorkItems, 'getNewestBetaDeployment', async () => ({ deployedSha: 'b'.repeat(40), buildIdentifier: 'build-1', betaUrl: null, recordedAt: 'x' }));
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const commandKeys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    if (w.stopped || (w.failCommand && w.failCommand(payload))) throw new Error('Redis went away');
    if (w.stopAfterCommand && w.stopAfterCommand(payload)) w.stopAfterCommandNow = true;
    if (dedupeKey && commandKeys.has(dedupeKey)) return;
    if (dedupeKey) commandKeys.add(dedupeKey);
    w.commands.push(payload);
    const item = w.items[payload.workItemId];
    if (payload.command === 'transitionStatus') {
      w.move(payload.workItemId, payload.status, { actor: mode === EXTERNAL ? 'tracker-webhook' : payload.actor });
    } else if (payload.command === 'appendComment' && !item.comments.some(c => c.source === payload.sourceMessageId)) {
      item.comments.push({ author: payload.author, body: payload.body, source: payload.sourceMessageId, created_at: now() });
    }
    if (w.stopAfterCommandNow) { w.stopAfterCommandNow = false; w.stopped = true; }
  });

  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) {
      if (w.stopped) throw new Error('this process has stopped');
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      if (w.stopAfterSet && w.stopAfterSet(key, value)) w.stopped = true;
      return 'OK';
    },
    async del(key) {
      if (w.stopped) throw new Error('this process has stopped');
      return w.redis.delete(key) ? 1 : 0;
    },
    async get(key) {
      if (w.stopped) throw new Error('this process has stopped');
      return w.redis.has(key) ? w.redis.get(key) : null;
    },
    // streams.publish's script: the dedupe key and an agent's stream together.
    // Core's archive reads the stream later: at once here, or never while
    // `archiveLags`.
    async eval(script, { keys: [, idemKey], arguments: [messageId, , ...pairs] }) {
      if (w.failSend) throw new Error('Redis went away');
      if (w.redis.has(idemKey)) return null;
      const message = fromStreamFields({ [pairs[0]]: pairs[1] }).payload;
      w.redis.set(idemKey, messageId);
      w.sent.push({ id: message.taskId, prompt: message.parts[0].text });
      if (!w.archiveLags) {
        (w.archive[message.taskId] = w.archive[message.taskId] || [])
          .push({ messageId: message.messageId, direction: 'dispatch', timestamp: now(), metadata: message.metadata });
      }
      if (w.onSend) w.onSend(message);
      // Nothing that a stopped process would have written reaches Redis.
      if (w.stopAfterSend) w.stopped = true;
      if (w.loseAddReply) throw new Error('Redis went away');
      return '1-0';
    },
  }));
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });

  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  t.mock.method(console, 'log', () => {});
  w.errors = [];
  t.mock.method(console, 'error', (...args) => { w.errors.push(args.join(' ')); });

  w.sentTo = id => w.sent.filter(message => message.id === id).length;
  w.records = kind => JSON.parse(w.redis.get(admission.recordsKey(kind, PROJECT)) || '{}');
  w.hold = id => w.records('holds')[id];
  w.comments = id => w.items[id].comments.map(comment => comment.body);
  w.moves = id => w.commands.filter(c => c.command === 'transitionStatus' && c.workItemId === id).map(c => c.status);
  // A new process: what it held in memory is gone, and Redis is not.
  w.restart = () => {
    w.stopped = false;
    w.stopAfterSet = null;
    w.stopAfterCommand = null;
    admission._reset();
    taskStore._reset();
    _resetOffers();
    admission.requireRebuild(PROJECT);
  };
  admission._reset();
  taskStore._reset();
  _resetOffers();
  return w;
}

function raise(message) { throw new Error(message); }

let messages = 0;
const nextId = () => { messages += 1; return `msg-${messages}`; };

function envelope(eventType, id, { messageId = nextId(), data = { id } } = {}) {
  return { messageId, payload: { eventType, workItemId: id, data } };
}
// Each path of the gate, as the event that starts it.
const arrive = (id, messageId) => handleWorkItemEventEnvelope(envelope('work_item.created', id, { messageId }), PROJECT);

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const RESET = new Date(Date.now() + 5 * HOUR).toISOString();

// The report of the session of the item's latest dispatch, as the runtime
// sends it: the session's report id, and the dispatch's envelope id as its
// correlationId. Built once, so a delivery again is the same report.
function limitReport(w, id, { reportId = nextId(), resetAt = RESET, correlationId } = {}) {
  const latest = w.records('flights')[id].latestDispatch;
  return {
    kind: 'task_status', project: PROJECT, messageId: reportId, taskId: id, contextId: 'ctx',
    correlationId: correlationId !== undefined ? correlationId : w.redis.get(admission.publishClaim(latest.dispatchId)),
    payload: { status: 'limited', resetAt, ticket_key: id, agent_name: 'backend-agent' },
  };
}
const deliver = report => handleTaskStatus(structuredClone(report), PROJECT);
const pauseOf = () => {
  const value = new Map(redisOf.w.redis).get(pause.pauseKey(PROJECT));
  return value ? JSON.parse(value) : null;
};
const redisOf = { w: null };
const stopComments = (w, id) => w.comments(id).filter(body => /usage limit stopped/.test(body));
const statusValues = (w, id) => w.items[id].history.filter(row => row.field === 'status').map(row => row.new_value);

function limitWorld(t, options) {
  const w = world(t, options);
  redisOf.w = w;
  return w;
}

for (const mode of [LOCAL, EXTERNAL]) {
  test(`QAD REQ-04 (${mode}): a limit report for an in-progress item gives one move to ready, one comment naming the reset, and one hold; the same report again adds nothing`, async t => {
    const w = limitWorld(t, { mode });
    w.add('A', { files: ['src/a/'] });
    await arrive('A', 'ev-a');
    assert.equal(w.items.A.status, 'in-progress');
    const stopped = w.records('flights').A.latestDispatch;
    const report = limitReport(w, 'A');

    const result = await deliver(report);
    assert.deepEqual(result, { taskId: 'A', status: 'limited', outcome: limits.CASES.RETURNED });
    const check = () => {
      assert.equal(w.items.A.status, 'ready');
      assert.deepEqual(statusValues(w, 'A'), ['ready', 'in-progress', 'ready']);
      assert.equal(stopComments(w, 'A').length, 1);
      assert.ok(stopComments(w, 'A')[0].includes(RESET));
      assert.ok(!w.comments('A').some(body => /Execution failed/.test(body)));
      const held = w.hold('A');
      assert.equal(held.dispatchId, `usage-limit:${report.messageId}`);
      assert.deepEqual([held.path, held.evidence, held.limitedDispatch, held.resumes], ['arrival', null, stopped.dispatchId, stopped.dispatchId]);
      assert.deepEqual(held.reasons.map(reason => reason.kind), ['usage-limit']);
      assert.deepEqual(pauseOf(), { id: `pause:${report.messageId}`, startedAt: pauseOf().startedAt, resetAt: RESET });
      // Judged as every report is, and not a silent one.
      assert.deepEqual(w.records('flights').A.reports.at(-1), { id: report.messageId, silent: false, recovery: null, ownPath: 'arrival' });
    };
    check();
    const comments = w.items.A.comments.length;
    await deliver(report);
    check();
    assert.equal(w.items.A.comments.length, comments);
    assert.equal(w.sentTo('A'), 1);
    assert.ok(!statusValues(w, 'A').includes('failed'));
  });
}

for (const [effect, stop] of [
  ['the hold', w => { w.stopAfterSet = key => key === admission.recordsKey('holds', PROJECT); }],
  ['the comment', w => { w.stopAfterCommand = payload => payload.command === 'appendComment'; }],
  ['the move to ready', w => { w.stopAfterCommand = payload => payload.command === 'transitionStatus' && payload.status === 'ready'; }],
]) {
  test(`QAD REQ-04: ScrumMaster stopped after ${effect} ends, after a restart and the report again, with exactly one of each`, async t => {
    const w = limitWorld(t);
    w.add('A');
    await arrive('A', 'ev-a');
    const report = limitReport(w, 'A');
    stop(w);
    // The move is the last write, so a stop after it raises nothing.
    await deliver(report).catch(() => {});
    assert.equal(w.stopped, true, 'the process stopped where the test says');
    w.restart();
    await deliver(report);
    assert.equal(w.items.A.status, 'ready');
    assert.deepEqual(statusValues(w, 'A'), ['ready', 'in-progress', 'ready']);
    assert.equal(stopComments(w, 'A').length, 1);
    assert.equal(w.hold('A').dispatchId, `usage-limit:${report.messageId}`);
    assert.equal(w.hold('A').path, 'arrival');
    assert.ok(pauseOf());
  });
}

test('QAD REQ-04: a limit report for a `done` item changes no status and pauses the project', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  w.move('A', 'done');
  const before = statusValues(w, 'A');
  const result = await deliver(limitReport(w, 'A'));
  assert.equal(result.outcome, limits.CASES.FINISHED);
  assert.deepEqual(statusValues(w, 'A'), before);
  assert.equal(w.hold('A'), undefined);
  assert.equal(stopComments(w, 'A').length, 0);
  assert.equal(pauseOf().resetAt, RESET);
});

test('QAD REQ-04: a limit report that is not for the latest dispatch changes no status and pauses the project', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  const result = await deliver(limitReport(w, 'A', { correlationId: 'an-older-envelope' }));
  assert.equal(result.outcome, limits.CASES.NOT_LATEST);
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.hold('A'), undefined);
  assert.equal(stopComments(w, 'A').length, 0);
  assert.equal(pauseOf().resetAt, RESET);
});

test('QAD REQ-04: a latest dispatch more than seven days old has lost its publish record, and the report counts as its own', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  const flights = w.records('flights');
  flights.A.latestDispatch.at = new Date(Date.now() - 8 * 24 * HOUR).toISOString();
  w.redis.set(admission.recordsKey('flights', PROJECT), JSON.stringify(flights));
  const result = await deliver(limitReport(w, 'A', { correlationId: null }));
  assert.equal(result.outcome, limits.CASES.RETURNED);
  assert.equal(w.items.A.status, 'ready');
});

test('QAD REQ-04: a younger latest dispatch with no publish record has not gone out, and the report is not for it', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  const report = limitReport(w, 'A');
  w.redis.delete(admission.publishClaim(w.records('flights').A.latestDispatch.dispatchId));
  const result = await deliver(report);
  assert.equal(result.outcome, limits.CASES.NOT_LATEST);
  assert.equal(w.items.A.status, 'in-progress');
});

test('QAD REQ-04: an item with an open blocker keeps its status and has one hold with both reasons', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  w.add('Y', { status: 'in-progress', agent: null });
  w.block('A', 'Y');
  const result = await deliver(limitReport(w, 'A'));
  assert.equal(result.outcome, limits.CASES.BLOCKED);
  assert.equal(w.items.A.status, 'in-progress');
  assert.ok(!w.moves('A').includes('ready'));
  assert.deepEqual(w.hold('A').reasons.map(reason => reason.kind), ['usage-limit', 'blocker']);
  assert.equal(stopComments(w, 'A').length, 1);
});

test('QAD REQ-04, REQ-05: a report handled after its reset starts no pause, and its item is dispatched once', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  const report = limitReport(w, 'A', { resetAt: new Date(Date.now() - 60 * 1000).toISOString() });
  await deliver(report);
  assert.equal(pauseOf(), null);
  assert.equal(w.sentTo('A'), 2);
  assert.equal(w.items.A.status, 'in-progress');
  assert.equal(w.records('flights').A.latestDispatch.dispatchId, `usage-limit:${report.messageId}`);
  await deliver(report);
  assert.equal(w.sentTo('A'), 2);
});

test('QAD REQ-04: a read of Core that fails changes nothing, and the report handled again finishes', async t => {
  const w = limitWorld(t);
  w.add('A');
  await arrive('A', 'ev-a');
  const report = limitReport(w, 'A');
  w.reachable = false;
  await assert.rejects(deliver(report));
  assert.equal(pauseOf(), null);
  assert.equal(w.hold('A'), undefined);
  w.reachable = true;
  await deliver(report);
  assert.equal(w.items.A.status, 'ready');
  assert.ok(pauseOf());
});

// ---------------------------------------------------------------------------
// REQ-05: concurrent reports
// ---------------------------------------------------------------------------

const T0 = new Date(Date.now());
const RESETS = [1, 2, 3].map(hours => new Date(T0.getTime() + hours * HOUR).toISOString());
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

for (const order of ORDERS) {
  test(`QAD REQ-05: three concurrent reports in the order ${order.join(', ')} leave one pause at the latest reset`, async t => {
    const w = limitWorld(t);
    const ids = ['A', 'B', 'C'];
    for (const id of ids) {
      w.add(id, { files: [`src/${id}/`] });
      await arrive(id, `ev-${id}`);
    }
    const reports = order.map(i => limitReport(w, ids[i], { resetAt: RESETS[i] }));
    await Promise.all(reports.map(report => limits.handleLimitReport(PROJECT, structuredClone(report), { now: () => T0 })));
    assert.deepEqual(pauseOf(), { id: `pause:${reports[0].messageId}`, startedAt: T0.toISOString(), resetAt: RESETS[2] });
    for (const id of ids) {
      assert.equal(w.items[id].status, 'ready');
      assert.equal(stopComments(w, id).length, 1);
    }
  });
}

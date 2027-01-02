'use strict';

// Build Cost Telemetry REQ-06: wherever ScrumMaster publishes a comment and a
// status change for the same work item, it publishes the comment first. Every
// test records the calls of canonicalWorkItems.publishCommand and reads their
// order.
//
// The gateway's five sites run the real gateway with Core's reads and Redis
// stubbed, as `harness` in pmAgents.gateway.test.js does. The other three
// (admission's `clarify`, conflictRecovery's `stopRecovery` and reprompt's
// `askPerson`) run through their real entries in an in-memory Core and Redis,
// as the worlds in admission.test.js, conflictRecovery.test.js and
// reprompt.test.js do. No test needs a running Redis.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FIXTURE_TABLES, useAgentDocs } = require('../test/support/agentDocs');
const AGENT_DOCS = useAgentDocs({ tables: FIXTURE_TABLES });
const CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'scrummaster-comment-first-'));
process.env.PROJECTS_CONFIG_PATH = path.join(CONFIG, 'projects.json');
const PROJECT = 'acme';
fs.writeFileSync(process.env.PROJECTS_CONFIG_PATH, JSON.stringify({
  projects: [{
    name: PROJECT,
    agents: ['backend-agent', 'frontend-agent', 'refinement-agent', 'pm-drafting-agent', 'pm-adjudicating-agent'],
  }],
}));
process.env.MEMORY_API_URL = '';
test.after(() => { for (const dir of [AGENT_DOCS, CONFIG]) fs.rmSync(dir, { recursive: true, force: true }); });

const redis = require('./redis');
const { fromStreamFields } = require('./envelope');
const handlers = require('./handlers');
const canonicalWorkItems = require('./canonicalWorkItems');
// Core's A2A archive holds no earlier record for a gateway Task; the world
// below answers for its own items.
canonicalWorkItems.getA2ATask = async () => null;
const taskStore = require('./a2a/taskStore');
const { newMessageId } = require('./a2a/ids');
const { buildTextPart, buildDataPart, buildMessage, buildTask } = require('./a2a/parts');
const admission = require('./admission');
const conflictRecovery = require('./conflictRecovery');
const { handleWorkItemEventEnvelope, _resetOffers } = require('./dispatchConsumer');
const {
  _handleA2ASubmission: handleA2ASubmission,
  _handleTaskStatus: handleTaskStatus,
  _dispatchGatewayOperation: dispatchGatewayOperation,
} = require('./gateway');

// The site's comment for `id` (the first that matches `pattern`) comes before
// its move to `status`. Both must be there. An earlier move of the item, such
// as a dispatch's, is not the site's.
function assertCommentFirst(payloads, id, { status, pattern = /./ }, label) {
  const own = payloads.filter(p => p.workItemId === id);
  const names = own.map(p => (p.command === 'transitionStatus' ? `transitionStatus(${p.status})` : p.command)).join(', ');
  const comment = own.findIndex(p => p.command === 'appendComment' && pattern.test(p.body));
  const move = own.findIndex(p => p.command === 'transitionStatus' && p.status === status);
  assert.ok(comment >= 0, `${label}: its comment is published (${names})`);
  assert.ok(move >= 0, `${label}: its move to ${status} is published (${names})`);
  assert.ok(comment < move, `${label}: the comment comes before the status (${names})`);
}

// ---------------------------------------------------------------------------
// The gateway's five sites
// ---------------------------------------------------------------------------

const WORK_ITEM_ID = 'wi-comment-first';
const CONTEXT_ID = 'ctx-comment-first';
const DISPATCH_MESSAGE_ID = 'dispatch-comment-first';
const SESSION = 'sess-0001';

function registerTask(agentId) {
  taskStore._reset();
  const message = buildMessage({
    messageId: DISPATCH_MESSAGE_ID, taskId: WORK_ITEM_ID, contextId: CONTEXT_ID, role: 'client',
    parts: [buildTextPart('dispatch prompt')],
  });
  taskStore.register(buildTask({
    id: WORK_ITEM_ID,
    contextId: CONTEXT_ID,
    status: { state: 'submitted', timestamp: new Date().toISOString(), message },
    metadata: { projectName: PROJECT, agentId },
  }));
}

function submission({ state = 'working', parts, sessionId = SESSION }) {
  return {
    schemaVersion: '1',
    messageId: newMessageId(),
    kind: 'gateway_operation',
    project: PROJECT,
    taskId: WORK_ITEM_ID,
    contextId: CONTEXT_ID,
    createdAt: new Date().toISOString(),
    payload: {
      state,
      message: buildMessage({
        messageId: newMessageId(), taskId: WORK_ITEM_ID, contextId: CONTEXT_ID, role: 'agent', parts,
        referenceMessageId: DISPATCH_MESSAGE_ID,
        metadata: sessionId === null ? undefined : { sessionId },
      }),
    },
  };
}

const op = (data, text) => [...(text === undefined ? [] : [buildTextPart(text)]), buildDataPart(data)];

function fakeRedisClient() {
  const keys = new Map();
  const sets = new Map();
  return {
    async set(key, value, opts = {}) {
      if (opts.NX && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async get(key) { return keys.has(key) ? keys.get(key) : null; },
    async sAdd(key, member) {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(member);
      return 1;
    },
    async expire() { return true; },
    async sMembers(key) { return [...(sets.get(key) || [])]; },
  };
}

// `failComment` makes every appendComment publication raise, as a Redis that
// went away would.
function harness(t, { assignee, failComment = false }) {
  const out = { commands: [] };
  const client = fakeRedisClient();
  t.mock.method(redis, 'getClient', () => client);
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (payload.command === 'recordA2AVerdict') return { deduped: false };
    if (failComment && payload.command === 'appendComment') throw new Error('Redis went away');
    out.commands.push(payload);
    return { deduped: false };
  });
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => (id === WORK_ITEM_ID
    ? { id, project: PROJECT, type: 'task', status: 'in-progress', assignee_agent_id: assignee, links: [], comments: [], history: [] }
    : null));
  t.mock.method(canonicalWorkItems, 'listChildren', async () => []);
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  return out;
}

// Each site: the agent its Task belongs to, and the call that reaches it.
const GATEWAY_SITES = {
  'the failed turn (handleTaskStatus)': {
    agent: 'backend-agent',
    run: () => handleTaskStatus({
      kind: 'task_status', project: PROJECT, messageId: newMessageId(), taskId: WORK_ITEM_ID, contextId: CONTEXT_ID,
      payload: { status: 'failed', ticket_key: WORK_ITEM_ID, agent_name: 'backend-agent', reason: 'timeout' },
    }, PROJECT),
    status: 'failed',
  },
  'handleInterrupted (input-required)': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ state: 'input-required', parts: [buildTextPart('which port?')] }), PROJECT),
    status: 'needs-clarification',
  },
  'handleInterrupted (auth-required)': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ state: 'auth-required', parts: [buildTextPart('need a token')] }), PROJECT),
    status: 'needs-clarification',
  },
  'handleTerminalFailure (failed)': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ state: 'failed', parts: [buildTextPart('cannot build')] }), PROJECT),
    status: 'failed',
  },
  'handleTerminalFailure (canceled)': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ state: 'canceled', parts: [buildTextPart('stopped')] }), PROJECT),
    status: 'cancelled',
  },
  'handleTerminalFailure (rejected)': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ state: 'rejected', parts: [buildTextPart('not mine')] }), PROJECT),
    status: 'cancelled',
  },
  'reportMissingFields': {
    agent: 'pm-adjudicating-agent',
    run: () => handleA2ASubmission(submission({ parts: op({ operation: 'add_artifact_link', workItemId: 'p' }) }), PROJECT),
    status: 'needs-clarification',
  },
  'reportUnsupportedOperation': {
    agent: 'backend-agent',
    run: () => handleA2ASubmission(submission({ parts: op({ operation: 'create_link', fromWorkItemId: 'a', toWorkItemId: 'b', linkType: 'blocks' }), sessionId: null }), PROJECT),
    status: 'needs-clarification',
  },
};

for (const [name, site] of Object.entries(GATEWAY_SITES)) {
  test(`REQ-06: ${name} publishes its comment before its status`, async t => {
    registerTask(site.agent);
    const out = harness(t, { assignee: site.agent });
    await site.run();
    assertCommentFirst(out.commands, WORK_ITEM_ID, { status: site.status }, name);
    const statuses = out.commands.filter(c => c.command === 'transitionStatus').map(c => c.status);
    assert.deepEqual(statuses, [site.status], `${name}: the status stays the same`);
  });

  test(`REQ-06: at ${name}, a comment that cannot be published raises and publishes no status`, async t => {
    registerTask(site.agent);
    const out = harness(t, { assignee: site.agent, failComment: true });
    await assert.rejects(site.run(), /Redis went away/);
    assert.deepEqual(out.commands.filter(c => c.command === 'transitionStatus'), [], name);
  });
}

// ---------------------------------------------------------------------------
// The three other sites: an in-memory Core and Redis
// ---------------------------------------------------------------------------

const DEV = 'dev-head-1';
const url = n => `https://github.com/acme/app/pull/${n}`;

function world(t) {
  t.mock.reset();
  const w = { items: {}, archive: {}, steps: {}, sent: [], commands: [], redis: new Map(), open: [], integrationHead: DEV };
  let ids = 0;
  const tick = () => { const from = Date.now(); while (Date.now() === from); return Date.now(); };
  const now = () => { const at = tick(); tick(); return new Date(at).toISOString(); };

  w.add = (id, { status = 'ready', agent = 'backend-agent', ...over } = {}) => {
    w.items[id] = {
      id, project: PROJECT, type: 'task', status: 'proposed', baseline: 'proposed', external_key: null, parent_id: null,
      display_name: `Item ${id}`, description: '', comments: [], links: [], artifacts: [], assignee_agent_id: agent, assignee_user: null,
      writes_files: null, writes_services: null, history: [], ...over,
    };
    w.move(id, status);
  };
  w.move = (id, status, { actor = 'a-person', baseline = status } = {}) => {
    const item = w.items[id];
    if (item.status === status) return;
    item.history.push({ id: `row-${++ids}`, field: 'status', old_value: item.status, new_value: status, actor, occurred_at: now() });
    Object.assign(item, { status, baseline });
  };
  w.block = (id, by) => {
    for (const end of [id, by]) w.items[end].links.push({ link_type: 'blocks', from_work_item_id: by, to_work_item_id: id });
  };
  w.records_pr = (id, reference) => w.items[id].artifacts.push({ artifact_type: 'pull_request', reference, created_at: now() });

  const read = value => (value ? structuredClone(value) : null);
  t.mock.method(canonicalWorkItems, 'getWorkItem', async id => read(w.items[id]));
  t.mock.method(canonicalWorkItems, 'getMode', async () => ({ mode: 'local', jiraProjectKey: null }));
  t.mock.method(canonicalWorkItems, 'listParkedItems', async () => []);
  t.mock.method(canonicalWorkItems, 'getA2ATask', async id => read(w.archive[id] && { taskId: id, messages: w.archive[id], steps: w.steps[id] || [] }));
  t.mock.method(admission, 'listProjectWorkItems', async () => read(Object.values(w.items).map(({ baseline, history, links, ...row }) => row)));

  const keys = new Set();
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, { dedupeKey } = {}) => {
    if (dedupeKey && keys.has(dedupeKey)) return;
    if (dedupeKey) keys.add(dedupeKey);
    w.commands.push({ ...payload, dedupeKey });
    const item = w.items[payload.workItemId];
    if (payload.command === 'transitionStatus') w.move(payload.workItemId, payload.status, { actor: payload.actor });
    else if (payload.command === 'appendComment' && item && !item.comments.some(c => c.source === payload.sourceMessageId)) {
      item.comments.push({ author: payload.author, body: payload.body, source: payload.sourceMessageId, created_at: now() });
    }
  });
  t.mock.method(redis, 'getClient', () => ({
    async set(key, value, opts = {}) {
      if (opts.NX && w.redis.has(key)) return null;
      w.redis.set(key, value);
      return 'OK';
    },
    async get(key) { return w.redis.has(key) ? w.redis.get(key) : null; },
    async sMembers() { return []; },
    async eval(script, { keys: [, idemKey], arguments: [messageId, , ...pairs] }) {
      if (w.redis.has(idemKey)) return null;
      const envelope = fromStreamFields({ [pairs[0]]: pairs[1] });
      const message = envelope.payload;
      w.redis.set(idemKey, messageId);
      w.sent.push({ id: message.taskId, envelopeId: messageId });
      (w.archive[message.taskId] = w.archive[message.taskId] || []).push({
        messageId: message.messageId, direction: 'dispatch', timestamp: now(),
        referenceMessageId: message.referenceMessageId, metadata: message.metadata, envelope,
      });
      return '1-0';
    },
  }));
  t.mock.method(redis, 'releaseOnce', async key => { w.redis.delete(key); });
  t.mock.method(handlers, 'findBlockedMarker', async () => null);
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});

  // A turn of the item's newest dispatch, whose step names its envelope.
  w.turn = id => {
    const session = w.archive[id].at(-1).envelope.messageId;
    (w.steps[id] = w.steps[id] || []).push({ id: `step-${++ids}`, session, messageId: session, startedAt: now(), endedAt: now() });
  };
  w.sentTo = id => w.sent.filter(message => message.id === id);
  w.reads = (n, mergeState, headCommit = 'head-1') => {
    w.open = w.open.filter(request => request.url !== url(n));
    if (mergeState) w.open.push({ url: url(n), headCommit, mergeState });
  };
  w.check = () => conflictRecovery.checkProject(PROJECT, {
    now: () => Date.now() + 2 * 60 * 1000,
    read: async () => ({ ok: true, integrationHead: w.integrationHead, changeRequests: structuredClone(w.open) }),
  });
  admission._reset();
  taskStore._reset();
  _resetOffers();
  admission.requireRebuild(PROJECT);
  return w;
}

let messages = 0;
const nextId = () => { messages += 1; return `comment-first-msg-${messages}`; };
const event = (eventType, id) => handleWorkItemEventEnvelope({ messageId: nextId(), payload: { eventType, workItemId: id, data: { id } } }, PROJECT);

test('REQ-06: admission\'s clarify publishes its comment before its status', async t => {
  const w = world(t);
  w.add('Y', { status: 'in-progress' });
  w.add('B', { status: 'waiting-on-dependency', writes_files: ['src/b/'] });
  w.block('B', 'Y');
  w.move('Y', 'failed');
  await event('work_item.status_changed', 'Y');
  assert.equal(w.items.B.status, 'needs-clarification');
  assertCommentFirst(w.commands, 'B', { status: 'needs-clarification', pattern: /a person must decide/ }, 'clarify');
});

test('REQ-06: conflictRecovery\'s stopRecovery publishes its comment before its status', async t => {
  const w = world(t);
  w.add('A', { writes_files: ['src/A/'] });
  await event('work_item.created', 'A');
  w.turn('A');
  w.records_pr('A', url(1));
  w.move('A', 'in-review');
  w.reads(1, 'conflicting');
  await w.check();
  w.turn('A');
  for (let i = 0; i < 4; i += 1) await w.check();
  assert.equal(w.items.A.status, 'needs-clarification');
  assert.ok(w.items.A.comments.some(c => /makes no further attempt/.test(c.body)));
  assertCommentFirst(w.commands, 'A', { status: 'needs-clarification', pattern: /makes no further attempt/ }, 'stopRecovery');
});

test('REQ-06: reprompt\'s askPerson publishes its comment before its status', async t => {
  const w = world(t);
  w.add('A', { writes_files: ['src/a/'] });
  await event('work_item.created', 'A');
  assert.equal(w.sentTo('A').length, 1);
  const silent = () => {
    const report = {
      kind: 'task_status', project: PROJECT, messageId: nextId(), taskId: 'A', contextId: 'ctx',
      correlationId: w.sentTo('A').at(-1).envelopeId,
      payload: { status: 'completed', ticket_key: 'A', agent_name: 'backend-agent' },
    };
    return dispatchGatewayOperation(report, PROJECT);
  };
  await silent();
  assert.equal(w.sentTo('A').length, 2, 'the first silent session is re-prompted');
  await silent();
  assert.equal(w.items.A.status, 'needs-clarification');
  assert.ok(w.items.A.comments.some(c => /two sessions in a row/.test(c.body)));
  assertCommentFirst(w.commands, 'A', { status: 'needs-clarification', pattern: /two sessions in a row/ }, 'askPerson');
});

// Session Recovery REQ-08: the new-attempt comment is posted before the new
// dispatch is published, as today's failed comment is posted before its move.
test('Session Recovery REQ-08: the new-attempt comment is published before the new dispatch', async t => {
  const w = world(t);
  w.add('A', { writes_files: ['src/a/'] });
  await event('work_item.created', 'A');
  assert.equal(w.sentTo('A').length, 1);
  // One order for both: each command, and each dispatch that reaches the stream.
  const order = [];
  const realPublish = canonicalWorkItems.publishCommand;
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload, opts) => {
    order.push(payload.command === 'appendComment' && /one new attempt/.test(payload.body) ? 'new-attempt comment' : payload.command);
    return realPublish(project, payload, opts);
  });
  const realClient = redis.getClient;
  t.mock.method(redis, 'getClient', () => {
    const client = realClient();
    return { ...client, async eval(...args) { const out = await client.eval(...args); if (out) order.push('dispatch'); return out; } };
  });

  const report = {
    kind: 'task_status', project: PROJECT, messageId: nextId(), taskId: 'A', contextId: 'ctx',
    correlationId: w.sentTo('A').at(-1).envelopeId,
    payload: { status: 'failed', ticket_key: 'A', agent_name: PROJECT, reason: 'exit_code_1' },
  };
  await dispatchGatewayOperation(report, PROJECT);
  assert.equal(w.sentTo('A').length, 2, 'one new attempt');
  assert.ok(order.includes('new-attempt comment'), 'the comment was published');
  assert.ok(order.indexOf('new-attempt comment') < order.indexOf('dispatch'), `order: ${order.join(', ')}`);
  assert.equal(w.items.A.status, 'in-progress');
});

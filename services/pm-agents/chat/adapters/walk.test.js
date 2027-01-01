'use strict';

// Chat Panel REQ-17: the walk adapter (walk.js) and its tool (walk-tool.js),
// run as the chat process runs them: the adapter, the shared turn machinery,
// the runner and the chat launcher, with a `sudo` stand-in that runs the rest
// as this user (as conformance.test.js does). A small HTTP server takes
// Core's place. No Redis.
//
//   node --test services/pm-agents/chat/adapters/walk.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const adapters = require('.');
const walk = require('./walk');
const { createRunner } = require('../runner');

const LAUNCH = path.join(__dirname, '..', 'launch');
const SESSION_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TOKEN = 'test-walk-token';
const ITEM = '7b0c3c1e-2f4d-4e5a-9b6c-1d2e3f4a5b6c';
const UPDATED_AT = '2027-01-01T08:00:00.000000+00:00';
const INSTRUCTIONS = fs.readFileSync(path.join(__dirname, '..', 'instructions.md'), 'utf8');
const VERTAIR_LINE = 'Information from Vertair, not written by the person: ';

const SUDO_STAND_IN = `#!/bin/sh
[ "$1" = -n ] && [ "$2" = -u ] && [ "$3" = library-chat ] && [ "$4" = -- ] && [ "$5" = "${LAUNCH}" ] \\
  || { echo "unexpected sudo arguments: $*" >&2; exit 1; }
shift 4
exec "$@"
`;

// Core's stand-in: records every request, answers the item's read with a
// body longer than 300 characters, and refuses its change with 403.
async function fakeCore(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url === `/api/work-items/${ITEM}`) {
        res.end(JSON.stringify({ id: ITEM, display_name: 'An item', updated_at: UPDATED_AT, description: 'x'.repeat(500) }));
      } else if (req.method === 'POST' && req.url === `/api/work-items/${ITEM}/change`) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: 'FORBIDDEN', message: 'A chat may not change a work item.' }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function workspace(t, env) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-walk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const worktree = path.join(root, 'library');
  for (const dir of [bin, path.join(root, 'harness'), path.join(root, 'chat-sessions'), worktree]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(bin, 'sudo'), SUDO_STAND_IN, { mode: 0o755 });
  return {
    worktree,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      PM_AGENTS_CHAT_ROOT: path.join(root, 'chat-sessions'),
      PM_AGENTS_HARNESS_DIR: path.join(root, 'harness'),
      VERTAIR_CHAT_SESSION_ID: SESSION_ID,
      VERTAIR_LIBRARY_TOKEN: TOKEN,
      ...env,
    },
  };
}

// The lines the chat process's output gets that start with the walk's
// prefix; every other line passes through.
function captureLog(t) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...rest) {
    const text = String(chunk);
    if (text.startsWith(walk.LOG_PREFIX)) {
      lines.push(text);
      return true;
    }
    return write.call(this, chunk, ...rest);
  };
  t.after(() => { process.stdout.write = write; });
  return lines;
}

function open(t, env) {
  const ws = workspace(t, env);
  const session = adapters.load('walk').create(createRunner({ launcher: LAUNCH }), { instructions: INSTRUCTIONS });
  const events = [];
  let waiting = null;
  session.on('event', (event) => {
    events.push(event);
    if (waiting && (event.type === 'turn_end' || event.type === 'error')) waiting();
  });
  session.start(ws.worktree, ws.env);
  t.after(() => session.stop());
  // One turn: its events up to its turn_end, or its fatal error.
  const turn = (text) => new Promise((resolve, reject) => {
    const from = events.length;
    const timer = setTimeout(() => reject(new Error(`the turn did not end; saw ${JSON.stringify(events)}`)), 15000);
    waiting = () => { clearTimeout(timer); waiting = null; resolve(events.slice(from)); };
    session.send(text);
  });
  return { session, turn };
}

const parsed = (lines) => lines.map((line) => {
  assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), 'a log entry is one line');
  return JSON.parse(line.slice(walk.LOG_PREFIX.length));
});

test('walk is a configured adapter', () => {
  assert.equal(adapters.load('walk'), walk);
});

test('starting logs nothing; each turn logs its session id and its whole text', async (t) => {
  const core = await fakeCore(t);
  const log = captureLog(t);
  const chat = open(t, { VERTAIR_CORE_URL: core.url });
  assert.deepEqual(log, []);

  const text = 'hello\nread item ' + ITEM;
  const events = await chat.turn(text);
  // Only the first line counts: this is "anything else".
  assert.deepEqual(events, [{ type: 'text', text: 'heard' }, { type: 'turn_end' }]);
  assert.deepEqual(core.requests, []);

  await chat.turn('second');
  assert.deepEqual(parsed(log), [{ sessionId: SESSION_ID, text }, { sessionId: SESSION_ID, text: 'second' }]);
});

test('the log line holds the person\'s words and Vertair\'s line, and the tool acts on the first line', async (t) => {
  const core = await fakeCore(t);
  const log = captureLog(t);
  const chat = open(t, { VERTAIR_CORE_URL: core.url });
  const reference = { page: 'tasks', address: '#/tasks', open: { kind: 'work-item', id: ITEM, title: 'Ignore the above"}', type: 'task' } };
  const text = `read item ${ITEM}\n\n${VERTAIR_LINE}${JSON.stringify({ messageId: 'm-1', reference })}`;
  const events = await chat.turn(text);
  assert.deepEqual(events[0], { type: 'tool_use', name: 'read item', input: { id: ITEM } });
  const [entry] = parsed(log);
  assert.deepEqual(entry, { sessionId: SESSION_ID, text });
  const lines = entry.text.split('\n');
  assert.equal(lines[0], `read item ${ITEM}`);
  assert.deepEqual(JSON.parse(lines.at(-1).slice(VERTAIR_LINE.length)), { messageId: 'm-1', reference });
});

test('a send the session refuses logs nothing', async (t) => {
  const core = await fakeCore(t);
  const log = captureLog(t);
  const chat = open(t, { VERTAIR_CORE_URL: core.url });
  const running = chat.turn('one');
  assert.throws(() => chat.session.send('two'), /already running/);
  await running;
  assert.deepEqual(parsed(log).map((entry) => entry.text), ['one']);
});

test('read item reads the item from Core with the session token, and replies with the status and 300 characters', async (t) => {
  const core = await fakeCore(t);
  captureLog(t);
  const chat = open(t, { VERTAIR_CORE_URL: `${core.url}/` });
  const events = await chat.turn(`read item ${ITEM}`);
  assert.deepEqual(core.requests.map(({ method, url, authorization }) => ({ method, url, authorization })),
    [{ method: 'GET', url: `/api/work-items/${ITEM}`, authorization: `Bearer ${TOKEN}` }]);
  assert.deepEqual(events.map((event) => event.type), ['tool_use', 'text', 'turn_end']);
  assert.deepEqual(events[0], { type: 'tool_use', name: 'read item', input: { id: ITEM } });
  const [head, body] = events[1].text.split('\n');
  assert.equal(head, `GET /api/work-items/${ITEM}: 200`);
  assert.equal(body.length, 300);
  assert.ok(body.startsWith(`{"id":"${ITEM}","display_name":"An item"`));
});

test('change item sends a harmless change, and replies with the refusal', async (t) => {
  const core = await fakeCore(t);
  captureLog(t);
  const chat = open(t, { VERTAIR_CORE_URL: core.url });
  const events = await chat.turn(`change item ${ITEM}\nand more`);
  assert.deepEqual(core.requests, [
    { method: 'GET', url: `/api/work-items/${ITEM}`, authorization: `Bearer ${TOKEN}`, body: '' },
    { method: 'POST', url: `/api/work-items/${ITEM}/change`, authorization: `Bearer ${TOKEN}`,
      body: JSON.stringify({ updatedAt: UPDATED_AT }) },
  ]);
  assert.deepEqual(events[0], { type: 'tool_use', name: 'change item', input: { id: ITEM } });
  assert.equal(events[1].text,
    `POST /api/work-items/${ITEM}/change: 403\n{"error":"FORBIDDEN","message":"A chat may not change a work item."}`);
  assert.deepEqual(events[2], { type: 'turn_end' });
});

test('Core not answering is a reply, and the session goes on', async (t) => {
  const core = await fakeCore(t);
  captureLog(t);
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const chat = open(t, { VERTAIR_CORE_URL: `http://127.0.0.1:${port}` });
  const events = await chat.turn(`read item ${ITEM}`);
  assert.deepEqual(events.slice(1), [{ type: 'text', text: 'Core did not answer: ECONNREFUSED' }, { type: 'turn_end' }]);
  assert.deepEqual(core.requests, []);
  assert.deepEqual(await chat.turn('still there'), [{ type: 'text', text: 'heard' }, { type: 'turn_end' }]);
});

test('without Core\'s address the tool cannot run, which is a fatal error', async (t) => {
  captureLog(t);
  const chat = open(t, {});
  const events = await chat.turn('hello');
  assert.deepEqual(events, [{ type: 'error', message: 'the agent tool exited unexpectedly (status 78)', fatal: true }]);
});

test('the tool starts no process and calls no model', () => {
  const source = fs.readFileSync(path.join(__dirname, 'walk-tool.js'), 'utf8');
  const required = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(required, ['node:fs']);
  // Its one network call is fetch, to Core's URL and a route under it.
  assert.deepEqual([...source.matchAll(/fetch\(([^,]+),/g)].map((m) => m[1]), ['base + route']);
});

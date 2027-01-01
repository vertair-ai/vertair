'use strict';

// Chat Panel REQ-03, REQ-04, REQ-06: the chat process. The one long-running
// process in the PM Agents container that starts, feeds and ends chat
// sessions. The entrypoint starts it under pm2, beside the subscribers, even
// when no project enables a PM Agent.
//
// It meets Core only in Redis (REDIS_HOST, REDIS_PORT), with the keys Core's
// side defines (services/core/library/chat.py):
//
//   vertair:chat:commands             the command stream Core writes; each
//                                     entry is deleted once read, since a
//                                     start's carries the session's token
//   vertair:chat:events:<sessionId>   the session's events, written with
//                                     NOMKSTREAM: Core creates the stream
//                                     with the session's record and deletes
//                                     it with the record
//   vertair:chat:attached:<sessionId> Core's attached key, checked every
//                                     third of idleSeconds; the session
//                                     ends when it is gone
//   vertair:chat:live:<sessionId>     the live key, written here before the
//                                     session's tool can start, refreshed
//                                     every third of liveSeconds, and
//                                     deleted when the session ends
//
// A command is one of:
//
//   start      sessionId, repo, token, idleSeconds, liveSeconds
//   message    sessionId, text, id, reference?  (`reference` is JSON text)
//   interrupt  sessionId
//   stop       sessionId
//
// A start written more than 30 seconds before it is read is ignored: Core
// has already answered it 503. On start, before reading any command, the
// process ends every session's processes an earlier start left running,
// deletes every session's folder (the launcher's --end-all) and deletes every
// live key, since no session survives a restart. If that fails three times,
// it exits non-zero instead, before it deletes a live key or reads a command,
// and pm2 starts it again.
//
// A session ends when it is stopped, when its attached key or its live key
// is gone, when its tool crashes, or when this process is told to stop.
// Ending it deletes its live key, so Core refuses its token from then on,
// and ends its subprocess and every child. Then, once its turn has ended,
// it deletes the session's folder, which holds the conversation, through
// the launcher's --forget (runner.forget): all chats run as the one user
// library-chat, and a later chat must not read an ended one. All of these
// ends go through end(), which does this once per session. A forget that
// fails writes one line to the log, with the session id and no text of the
// chat, and the end goes on; the next start's --end-all deletes the folder.
// The interrupt of a turn, and a turn that fails while the chat goes on,
// are no end of the chat: the folder stays.
//
// The session's tool runs through an adapter (adapters/, REQ-04), which the
// configuration selects (VERTAIR_CHAT_ADAPTER, REQ-07), as library-chat,
// through the chat launcher (VERTAIR_CHAT_LAUNCHER) by sudo (runner.js).
// The session's environment holds its token, its ids, Core's URL
// (VERTAIR_CORE_URL) and the merge route (VERTAIR_MERGE_ROUTE); nothing else of
// this process's environment reaches it, except the PM_AGENTS_* paths a test
// sets. The working tree of repository <repo> is LIBRARY_WORK_ROOT/<repo>
// (default /var/lib/vertair/library-work, the container's mount).
//
// REQ-10: the agent's instructions (instructions.md, beside this file) are
// read once, at the start, and given to each session's adapter, which gives
// them to the agent at every turn in its tool's own way. Without the file the
// process does not start: an agent without its instructions must not run.
//
// REQ-08: the text of a turn is the person's words, unchanged, then an empty
// line, then one last line from Vertair (turnText):
//
//   Information from Vertair, not written by the person: {"messageId":...,"reference":{...}}
//
// `reference` is left out when the message has none. JSON.stringify writes
// every line break of a title as an escape, and U+2028 and U+2029 are written
// as escapes too, so the JSON can never make a second line.

const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('redis');

const adapters = require('./adapters');
const { createRunner } = require('./runner');

const COMMANDS = 'vertair:chat:commands';
const eventsKey = (id) => `vertair:chat:events:${id}`;
const attachedKey = (id) => `vertair:chat:attached:${id}`;
const liveKey = (id) => `vertair:chat:live:${id}`;

// Where every agent reaches Core, and the library's merge route.
const CORE_URL = 'http://core:9100';
const MERGE_ROUTE = '/api/merge';

const START_MAX_AGE_MS = 30 * 1000;
const SWEEP_ATTEMPTS = 3;
// The retries keep a failing run longer than pm2's default `min_uptime` (1 s), so pm2 keeps restarting it rather than stopping it as unstable; lowering the wait or removing the retries changes that.
const SWEEP_RETRY_MS = 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const INSTRUCTIONS = path.join(__dirname, 'instructions.md');
const VERTAIR_LINE = 'Information from Vertair, not written by the person: ';

const log = (message) => process.stdout.write(`[chat] ${message}\n`);

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

// The environment a session's tool gets: its own variables, PATH, and the
// test's path overrides.
function baseEnvironment() {
  const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' };
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('PM_AGENTS_')) env[name] = value;
  }
  return env;
}

// The agent's instructions. Throws when the file is missing or empty.
function readInstructions(file = INSTRUCTIONS) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`the chat agent's instructions cannot be read (${file}): ${err.code || err.message}`);
  }
  if (!text.trim()) throw new Error(`the chat agent's instructions are empty (${file})`);
  return text;
}

// The text of a turn (REQ-08), from a message command's fields. `reference`
// is JSON text that Core has checked; it is read and written again, so what
// the agent gets is JSON this process wrote. Throws when it is not JSON.
function turnText({ text, id, reference }) {
  const information = { messageId: id };
  if (reference !== undefined && reference !== '') information.reference = JSON.parse(reference);
  const json = JSON.stringify(information).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `${text}\n\n${VERTAIR_LINE}${json}`;
}

function sessionEnvironment(id, repo, token) {
  return {
    ...baseEnvironment(),
    VERTAIR_CHAT_SESSION_ID: id,
    VERTAIR_CHAT_REPO: repo,
    VERTAIR_LIBRARY_TOKEN: token,
    VERTAIR_CORE_URL: CORE_URL,
    VERTAIR_MERGE_ROUTE: MERGE_ROUTE,
  };
}

async function main() {
  const instructions = readInstructions();
  const adapter = adapters.load(process.env.VERTAIR_CHAT_ADAPTER);
  const runner = createRunner({ launcher: process.env.VERTAIR_CHAT_LAUNCHER });
  const workRoot = process.env.LIBRARY_WORK_ROOT || '/var/lib/vertair/library-work';
  const url = `redis://${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || '6379'}`;

  const client = createClient({ url });
  client.on('error', (err) => log(`redis: ${err.message}`));
  await client.connect();
  const reader = client.duplicate();
  reader.on('error', (err) => log(`redis: ${err.message}`));
  await reader.connect();

  // REQ-06: no session survives a restart. An earlier start that exited
  // without ending its sessions (a crash) left their processes running, so
  // they are ended first, then their live keys are deleted. While they may
  // still run, this process does not become ready: it exits, and pm2 starts
  // it again.
  for (let attempt = 1; ; attempt += 1) {
    const ended = await runner.endAll(baseEnvironment());
    if (ended.status === 0) break;
    const why = ended.status === null ? ended.stderr : `status ${ended.status}${ended.stderr ? `: ${ended.stderr}` : ''}`;
    log(`ending the processes an earlier start left failed, attempt ${attempt} of ${SWEEP_ATTEMPTS} (${why})`);
    if (attempt === SWEEP_ATTEMPTS) {
      throw new Error(`the processes an earlier start left may still run: ending them failed ${SWEEP_ATTEMPTS} times`);
    }
    await new Promise((resolve) => setTimeout(resolve, SWEEP_RETRY_MS));
  }
  let cursor = '0';
  let purged = 0;
  do {
    const [next, keys] = await client.sendCommand(['SCAN', cursor, 'MATCH', liveKey('*'), 'COUNT', '500']);
    cursor = next;
    if (keys.length) purged += await client.del(keys);
  } while (cursor !== '0');
  log(`ready: deleted ${purged} live key(s) left by an earlier start`);

  const sessions = new Map();
  let stopping = false;

  function write(session, event) {
    if (session.ended) return;
    const fields = [];
    for (const [name, value] of Object.entries(event)) {
      if (name === 'fatal' || value === undefined || value === null) continue;
      fields.push(name, typeof value === 'string' ? value : JSON.stringify(value));
    }
    session.writes = session.writes
      .then(() => client.sendCommand(['XADD', eventsKey(session.id), 'NOMKSTREAM', '*', ...fields]))
      .catch((err) => log(`session ${session.id}: an event was not written: ${err.message}`));
  }

  // Starts the turn of the next waiting message. A send that throws is that
  // message's turn: its error, then its turn_end, as a turn that fails inside
  // the tool gives them. Then the next message is tried. Each is tried once,
  // so a tool that refuses every message empties the queue.
  function pump(session) {
    while (!session.ended && !session.busy && session.queue.length) {
      session.busy = true;
      try {
        session.tool.send(session.queue.shift());
      } catch (err) {
        session.busy = false;
        write(session, { type: 'error', message: err.message });
        write(session, { type: 'turn_end' });
      }
    }
  }

  async function end(session, why) {
    if (session.ended) return;
    session.ended = true;
    sessions.delete(session.id);
    clearInterval(session.refresh);
    clearInterval(session.check);
    log(`session ${session.id} ends: ${why}`);
    await Promise.allSettled([client.del(liveKey(session.id)), session.tool.stop()]);
    // The turn has ended, and none can start: `ended` is set. A failure is
    // logged and ends nothing else.
    const forgotten = await runner.forget(session.id, baseEnvironment())
      .catch((err) => ({ status: null, stderr: err.message }));
    if (forgotten.status !== 0) {
      const reason = forgotten.status === null ? 'the launcher did not run' : `status ${forgotten.status}`;
      log(`session ${session.id}: its folder was not deleted (${reason})`);
    }
  }

  async function start(entryId, fields) {
    const id = fields.sessionId;
    const writtenMs = Number(entryId.split('-')[0]);
    if (Date.now() - writtenMs > START_MAX_AGE_MS) {
      log(`start for ${id} ignored: written ${Math.round((Date.now() - writtenMs) / 1000)} s before it was read`);
      return;
    }
    const idle = positiveInteger(fields.idleSeconds);
    const live = positiveInteger(fields.liveSeconds);
    const repo = fields.repo || '';
    if (!SESSION_ID.test(id || '') || !fields.token || !idle || !live || !REPO.test(repo)) {
      log(`start for ${JSON.stringify(id)} ignored: it is malformed`);
      return;
    }
    if (sessions.has(id)) return;
    const cwd = path.join(workRoot, repo);
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      log(`start for ${id} ignored: no working tree for ${repo} at ${cwd}`);
      return;
    }

    // The live key exists before the session's tool can start.
    await client.set(liveKey(id), '1', { EX: live });
    const session = {
      id, busy: false, ended: false, queue: [], writes: Promise.resolve(), tool: adapter.create(runner, { instructions }),
    };
    sessions.set(id, session);
    session.tool.on('event', (event) => {
      write(session, event);
      if (event.type === 'error' && event.fatal) {
        end(session, 'the agent tool crashed');
      } else if (event.type === 'turn_end') {
        session.busy = false;
        pump(session);
      }
    });
    session.tool.start(cwd, sessionEnvironment(id, repo, fields.token));
    session.refresh = setInterval(async () => {
      if ((await client.set(liveKey(id), '1', { EX: live, XX: true }).catch(() => 'unknown')) === null) {
        end(session, 'its live key is gone');
      }
    }, (live * 1000) / 3);
    session.check = setInterval(async () => {
      if ((await client.exists(attachedKey(id)).catch(() => 1)) === 0) end(session, 'no browser is attached');
    }, (idle * 1000) / 3);
    log(`session ${id} started in ${cwd}`);
  }

  async function handle(entryId, fields) {
    const session = sessions.get(fields.sessionId);
    switch (fields.type) {
      case 'start':
        await start(entryId, fields);
        break;
      case 'message':
        if (session && fields.text) {
          let turn;
          try {
            turn = turnText(fields);
          } catch {
            // Core checks a reference before it writes it, so this is a bug:
            // the turn does not start, and the log holds no part of the message.
            log(`command ${entryId} ignored: its reference is not JSON`);
            write(session, { type: 'error', message: 'the message named its page in a form the chat cannot read' });
            write(session, { type: 'turn_end' });
            break;
          }
          session.queue.push(turn);
          pump(session);
        }
        break;
      case 'interrupt':
        if (session && session.busy) session.tool.interrupt();
        break;
      case 'stop':
        if (session) await end(session, 'stopped');
        break;
      default:
        log(`command ${entryId} ignored: unknown type ${JSON.stringify(fields.type)}`);
    }
  }

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    const open = [...sessions.values()];
    log(`${signal}: ending ${open.length} session(s)`);
    await Promise.allSettled(open.map((session) => end(session, signal)));
    await Promise.allSettled(open.map((session) => session.writes));
    reader.disconnect().catch(() => {});
    await client.quit().catch(() => {});
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  let after = '0-0';
  while (!stopping) {
    let batches;
    try {
      batches = await reader.xRead({ key: COMMANDS, id: after }, { BLOCK: 1000, COUNT: 50 });
    } catch (err) {
      if (stopping) break;
      log(`reading the command stream failed: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    for (const batch of batches || []) {
      for (const { id: entryId, message: fields } of batch.messages) {
        after = entryId;
        await client.xDel(COMMANDS, entryId);
        try {
          await handle(entryId, fields);
        } catch (err) {
          log(`command ${entryId} failed: ${err.message}`);
        }
      }
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[chat] cannot start: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { turnText, readInstructions, VERTAIR_LINE, INSTRUCTIONS };

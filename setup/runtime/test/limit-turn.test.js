// A turn that ends at a usage limit (Quota-Aware Dispatch REQ-02, R3): the
// turn's outcome from the binding's four conditions, its reset time, the
// reason `limit_unrecognised`, and the raw lines of a failed turn in the
// runtime's log.
//
// Each test runs one turn with runTurn, under the init program's stand-in
// (support.js), with a harness stand-in of its own and an entry of invented
// field names, so that the tests prove the rule and not one harness. No
// runtime, Core or Redis is started. The stand-in reads directives from its
// prompt:
//   STUB events <b64>  print the decoded lines as they are
//   STUB exit <n>      end with exit status n (0 when absent)
//   STUB kill          SIGKILL itself after printing
//   STUB hang          never end on its own
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SETUP_DIR, HARNESS_COMMAND, eventLines, tempDir, alive } from './support.js';
import { runTurn } from '../turn.ts';

// /agent-docs does not exist on this host: the snapshot's source is the
// checkout's setup/, as support.js's preload makes it for a runtime.
const require = createRequire(import.meta.url);
const snapshots = require(path.join(SETUP_DIR, 'dispatch-snapshot.js'));
const createSnapshot = snapshots.createSnapshot;
snapshots.createSnapshot = (options = {}) => createSnapshot({ source: SETUP_DIR, ...options });

// No checkout: every turn here is neither a writer nor a verifier.
process.env.VERTAIR_CHECKOUT_DIR = '/nonexistent-checkout';
delete process.env.VERTAIR_SESSION_LAUNCHER;

const HARNESS = `#!/usr/bin/env node
const fs = require('fs');
const prompt = fs.readFileSync(0, 'utf8');
const events = /STUB events ([A-Za-z0-9+/=]+)/.exec(prompt);
if (events) fs.writeSync(1, Buffer.from(events[1], 'base64'));
if (/STUB hang/.test(prompt)) { setInterval(() => {}, 1000); return; }
if (/STUB kill/.test(prompt)) process.kill(process.pid, 'SIGKILL');
const exit = /STUB exit (\\d+)/.exec(prompt);
process.exit(exit ? Number(exit[1]) : 0);
`;
const home = tempDir('limit-turn-');
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, HARNESS_COMMAND), HARNESS, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const ENTRY = {
  flags: [], event: { kind: ['k'] }, version: ['v'],
  closing: { kind: 'END', text: ['out'], isError: ['bad'], answer: ['ans'] },
  message: { kind: 'MSG', parent: ['up'], error: ['err'], content: ['body'], part: { kind: ['t'], value: 'TXT', text: ['s'] } },
  limit: {
    error: 'quota_hit',
    information: { event: { kind: 'METER', path: ['gauge'] }, message: ['meter'] },
    status: ['state'], rejected: 'denied', allowed: 'fine', kind: ['window'], kinds: ['daily', 'weekly'], reset: ['until'],
  },
};
const RESET = 1767000000;
const RESET_AT = new Date(RESET * 1000).toISOString();
const BEGIN = { k: 'BEGIN', v: '7.7.7' };
const SPENT = { state: 'denied', window: 'daily', until: RESET };
const SENTENCE = 'You are out of quota until later';
const stopMsg = (extra = {}) => ({ k: 'MSG', err: 'quota_hit', body: [{ t: 'TXT', s: SENTENCE }], ...extra });
const meter = gauge => ({ k: 'METER', gauge });
const said = text => ({ k: 'MSG', body: [{ t: 'TXT', s: text }] });
const end = (out, bad = false) => ({ k: 'END', out, bad });

let turns = 0;
// Runs one turn whose prompt is `body`; answers its result, what the runtime
// wrote to its process log on standard error meanwhile, and the turn's file.
async function turnOf(body, { entry = ENTRY, wallMs = 30000, cancelAfterMs = null } = {}) {
  turns += 1;
  const threadId = `LIMIT-${process.pid}-${turns}`;
  const outputFile = path.join(home, `${threadId}.log`);
  const logged = [];
  const error = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const turn = runTurn({
      launch: {
        prompt: '', args: [], env: {}, agentId: 'backend-agent', model: 'm', tools: ['read-file'], skills: [],
        maxSteps: null, maxSessionTurns: null, pin: null, output: entry,
      },
      prompt: body, project: 'limit-turn', redisHost: 'nowhere', threadId, contextId: threadId, lastMessageId: undefined,
      token: 't', outputFile, wallMs, graceMs: 500,
    });
    if (cancelAfterMs !== null) setTimeout(() => turn.cancel('cancelled'), cancelAfterMs);
    const result = await turn.result;
    return { result, logged, file: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : '' };
  } finally {
    console.error = error;
  }
}
const printing = (lines, rest = '') => `STUB events ${eventLines(lines)}\n${rest}`;
const rawLog = logged => logged.filter(line => / printed: /.test(line));

test('REQ-02: a stop with the information on the main agent\'s last message is limited, with its reset time, at exit 0, exit 1 and when killed', async () => {
  for (const rest of ['', 'STUB exit 1', 'STUB kill']) {
    const { result, logged } = await turnOf(printing([BEGIN, said('working'), stopMsg({ meter: SPENT })], rest));
    assert.equal(result.outcome, 'limited', rest);
    assert.equal(result.resetAt, RESET_AT, rest);
    assert.equal(result.reason, undefined, rest);
    assert.deepEqual(rawLog(logged), [], `a limited turn logs no raw line (${rest})`);
  }
});

test('REQ-02: a stop with the information in an event of its own is limited, at exit 0, exit 1 and when killed', async () => {
  for (const rest of ['', 'STUB exit 1', 'STUB kill']) {
    const { result } = await turnOf(printing([BEGIN, meter(SPENT), stopMsg(), end(SENTENCE, true)], rest));
    assert.equal(result.outcome, 'limited', rest);
    assert.equal(result.resetAt, RESET_AT, rest);
  }
});

test('REQ-02: without the limit\'s error the turn is as before; with it and no proof of the limit, it fails with limit_unrecognised even at exit 0', async () => {
  // Condition 1 missing: an ordinary error keeps its exit status.
  const ordinary = await turnOf(printing([BEGIN, stopMsg({ err: 'model_missing', meter: SPENT }), end('no such model', true)], 'STUB exit 1'));
  assert.deepEqual([ordinary.result.outcome, ordinary.result.reason, ordinary.result.diagnostic], ['failed', 'exit_code_1', 'no such model']);
  const noError = await turnOf(printing([BEGIN, said('done'), meter(SPENT), end('done')]));
  assert.equal(noError.result.outcome, 'completed', 'information alone is no stop');

  // Condition 2 or 3 missing.
  for (const [what, lines] of [
    ['no information', [BEGIN, stopMsg()]],
    ['another status', [BEGIN, stopMsg({ meter: { ...SPENT, state: 'denied_soon' } })]],
    ['an allowed notice', [BEGIN, meter({ ...SPENT, state: 'fine' }), stopMsg()]],
    ['an unlisted kind', [BEGIN, stopMsg({ meter: { ...SPENT, window: 'hourly' } })]],
  ]) {
    for (const rest of ['STUB exit 1', '']) {
      const { result } = await turnOf(printing(lines, rest));
      assert.equal(result.outcome, 'failed', `${what}, ${rest || 'exit 0'}`);
      assert.equal(result.reason, 'limit_unrecognised', `${what}, ${rest || 'exit 0'}`);
      assert.equal(result.diagnostic, SENTENCE, `the harness's message is the diagnostic (${what}, ${rest || 'exit 0'})`);
      assert.equal(result.resetAt, undefined);
    }
  }
  const killed = await turnOf(printing([BEGIN, stopMsg()], 'STUB kill'));
  assert.equal(killed.result.outcome, 'failed');
  assert.equal(killed.result.reason, 'limit_unrecognised');
  assert.match(killed.result.diagnostic, /the session was killed .*It last wrote: You are out of quota/);
});

test('REQ-02: a limit notice that is allowed, then a completed turn, is completed; before exit 1 it is failed with its exit status', async () => {
  const notice = meter({ ...SPENT, state: 'fine' });
  assert.equal((await turnOf(printing([BEGIN, notice, said('done'), end('done')]))).result.outcome, 'completed');
  const failed = (await turnOf(printing([BEGIN, notice, said('done')], 'STUB exit 1'))).result;
  assert.deepEqual([failed.outcome, failed.reason], ['failed', 'exit_code_1']);
});

test('REQ-02: an earlier message\'s information does not count', async () => {
  const { result } = await turnOf(printing([BEGIN, said('first'), { ...said('second'), meter: SPENT }, stopMsg()], 'STUB exit 1'));
  assert.deepEqual([result.outcome, result.reason], ['failed', 'limit_unrecognised']);
});

test('REQ-02: a subagent\'s stop, after which the main agent finishes, is completed at exit 0', async () => {
  const { result } = await turnOf(printing([BEGIN, stopMsg({ up: 'call-1', meter: SPENT }), said('finished anyway'), end('finished anyway')]));
  assert.equal(result.outcome, 'completed');
  assert.equal(result.output, 'finished anyway');
});

test('REQ-02: an agent that quotes the stop\'s text in its answer and exits 1 is failed with its exit status', async () => {
  const quoted = `${SENTENCE} ${JSON.stringify(stopMsg({ meter: SPENT }))}`;
  const { result } = await turnOf(printing([BEGIN, said(quoted), end(quoted)], 'STUB exit 1'));
  assert.deepEqual([result.outcome, result.reason], ['failed', 'exit_code_1']);
});

test('REQ-02: a reset time that is missing, not whole or not representable leaves resetAt absent, and the turn limited', async () => {
  for (const until of [undefined, 'tomorrow', 1767000000.5, 1e300, null]) {
    const information = { state: 'denied', window: 'weekly', ...(until === undefined ? {} : { until }) };
    const { result } = await turnOf(printing([BEGIN, stopMsg({ meter: information })]));
    assert.equal(result.outcome, 'limited', String(until));
    assert.equal('resetAt' in result, false, String(until));
  }
  const past = await turnOf(printing([BEGIN, stopMsg({ meter: { ...SPENT, until: 0 } })]));
  assert.equal(past.result.resetAt, '1970-01-01T00:00:00.000Z', 'a past time is given as it is: no comparison with the present');
});

test('REQ-02: an entry without `limit` gives every result as before', async () => {
  const { limit: _limit, ...plain } = ENTRY;
  const exit0 = await turnOf(printing([BEGIN, stopMsg({ meter: SPENT })]), { entry: plain });
  assert.equal(exit0.result.outcome, 'completed');
  const exit1 = await turnOf(printing([BEGIN, stopMsg({ meter: SPENT })], 'STUB exit 1'), { entry: plain });
  assert.deepEqual([exit1.result.outcome, exit1.result.reason, exit1.result.diagnostic], ['failed', 'exit_code_1', SENTENCE]);
});

test('REQ-02: a failed turn logs its raw lines, cut to 4 KiB, with the harness version; they are on no result', async () => {
  const long = { ...stopMsg({ meter: { ...SPENT, state: 'warn' } }), pad: 'p'.repeat(6000) };
  const lines = [BEGIN, meter({ ...SPENT, state: 'fine' }), meter({ ...SPENT, state: 'warn' }), said('ok'), long];
  const { result, logged } = await turnOf(printing(lines, 'STUB exit 1'));
  assert.deepEqual([result.outcome, result.reason], ['failed', 'limit_unrecognised']);
  const raw = rawLog(logged);
  assert.equal(raw.length, 2, 'the information not allowed, and the message with an error');
  for (const line of raw) assert.match(line, /^\[runtime\] The failed turn on LIMIT-\S+ \(harness version 7\.7\.7\) printed: \{/);
  assert.equal(raw[0].split(' printed: ')[1], JSON.stringify(meter({ ...SPENT, state: 'warn' })));
  const cut = raw[1].split(' printed: ')[1];
  assert.equal(Buffer.byteLength(cut), 4096);
  assert.ok(JSON.stringify(long).startsWith(cut));
  assert.doesNotMatch(JSON.stringify(result), /pppp|"state"|METER/, 'no raw line reaches the result or its diagnostic');

  const plain = await turnOf(printing([BEGIN, said('ok'), 'last plain words'], 'STUB exit 2'));
  assert.deepEqual(rawLog(plain.logged).map(line => line.split(' printed: ')[1]), ['last plain words'], 'with neither, the last line');

  for (const body of [printing([BEGIN, said('ok'), stopMsg({ up: 'c' }), end('ok')]), printing([BEGIN, stopMsg({ meter: SPENT })], 'STUB exit 1')]) {
    const { result: other, logged: quiet } = await turnOf(body);
    assert.notEqual(other.outcome, 'failed');
    assert.deepEqual(rawLog(quiet), [], `a ${other.outcome} turn logs none`);
  }
});

test('REQ-02: a turn that the runtime cancels, or that reaches the time cap, after it printed a stop stays cancelled', async () => {
  const body = printing([BEGIN, stopMsg({ meter: SPENT })], 'STUB hang');
  const cancelled = await turnOf(body, { cancelAfterMs: 1500 });
  assert.deepEqual([cancelled.result.outcome, cancelled.result.reason], ['cancelled', 'cancelled']);
  assert.match(cancelled.file, /quota_hit/, 'the stop was printed before the cancel');
  assert.equal(cancelled.result.resetAt, undefined);
  assert.deepEqual(rawLog(cancelled.logged), []);
  const capped = await turnOf(body, { wallMs: 1500 });
  assert.deepEqual([capped.result.outcome, capped.result.reason], ['cancelled', 'timeout']);
  assert.ok(!alive(capped.result.pid), 'its harness is gone');
});

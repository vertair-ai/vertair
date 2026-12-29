// A turn's four counts (Build Cost Telemetry REQ-01, R1): read by the
// binding's own entry from the last closing event's totals for each model,
// summed over the models, and set on every result that runTurn returns.
//
// Each test runs one turn with runTurn, under the init program's stand-in,
// with the runtime suite's harness stand-in (support.js) and its `STUB tokens`
// directive. No runtime, Core or Redis is started. This file spells none of
// the harness's count fields: support.js builds the totals, and every other
// name comes from the binding's entry.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { SETUP_DIR, HARNESS_COMMAND, eventLines, tempDir, harnessHome, harnessTotals, tokensDirective } from './support.js';
import { runTurn } from '../turn.ts';

// /agent-docs does not exist on this host: the snapshot's source is the
// checkout's setup/, as support.js's preload makes it for a runtime.
const require = createRequire(import.meta.url);
const snapshots = require(path.join(SETUP_DIR, 'dispatch-snapshot.js'));
const createSnapshot = snapshots.createSnapshot;
snapshots.createSnapshot = (options = {}) => createSnapshot({ source: SETUP_DIR, ...options });

// No checkout: a turn is neither a writer nor a verifier unless a test says so.
process.env.VERTAIR_CHECKOUT_DIR = '/nonexistent-checkout';
delete process.env.VERTAIR_SESSION_LAUNCHER;

const harness = harnessHome();
assert.ok(fs.existsSync(path.join(harness.bin, HARNESS_COMMAND)));
const home = tempDir('token-counts-');
after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(harness.dir, { recursive: true, force: true });
});

const TABLES = JSON.parse(fs.readFileSync(path.join(SETUP_DIR, 'binding', 'tables.json'), 'utf8'));
const ENTRY = TABLES.output;
const ZERO = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };

// An event in the harness's format, built from the entry's paths.
const nest = (keys, value) => keys.reduceRight((inner, key) => ({ [key]: inner }), value);
function merge(...parts) {
  const all = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      all[key] = all[key] && value && typeof value === 'object' && !Array.isArray(value) ? merge(all[key], value) : value;
    }
  }
  return all;
}
const kindOf = kind => nest(ENTRY.event.kind, kind);
const BEGIN = merge(kindOf('system'), nest(ENTRY.version, '9.9.9'));
const said = text => merge(
  kindOf(ENTRY.message.kind),
  nest(ENTRY.message.content, [merge(nest(ENTRY.message.part.kind, ENTRY.message.part.value), nest(ENTRY.message.part.text, text))]),
);
const closing = (text, models) => merge(
  kindOf(ENTRY.closing.kind), nest(ENTRY.closing.text, text), nest(ENTRY.closing.isError, false),
  models === undefined ? {} : nest(ENTRY.tokens.models, harnessTotals(models)),
);
const printing = (lines, rest = '') => `STUB events ${eventLines(lines)}\n${rest}`;

let turns = 0;
// Runs one turn whose prompt is `body`, and answers its result.
async function turnOf(body, { entry = ENTRY, tools = ['read-file'], env = {}, launchEnv = {}, outputFile, cancelAfterMs = null, cancelAtOnce = false } = {}) {
  turns += 1;
  const threadId = `TOKENS-${process.pid}-${turns}`;
  const saved = {};
  // This file's stand-in is on PATH only while its own turn runs: index.js
  // imports every test file into one process, and limit-turn.test.js has
  // another stand-in for the same command.
  const own = { PATH: `${harness.bin}:${process.env.PATH}`, TEST_RECORD: harness.record, ...env };
  for (const [key, value] of Object.entries(own)) { saved[key] = process.env[key]; process.env[key] = value; }
  const error = console.error;
  console.error = () => {};
  try {
    const turn = runTurn({
      launch: {
        prompt: '', args: [], env: launchEnv, agentId: 'backend-agent', model: 'm', tools, skills: [],
        maxSteps: null, maxSessionTurns: null, pin: null, output: entry,
      },
      prompt: body, project: 'token-counts', redisHost: 'nowhere', threadId, contextId: threadId, lastMessageId: undefined,
      token: 't', outputFile: outputFile ?? path.join(home, `${threadId}.log`), wallMs: 30000, graceMs: 500,
    });
    if (cancelAtOnce) turn.cancel('cancelled');
    if (cancelAfterMs !== null) setTimeout(() => turn.cancel('cancelled'), cancelAfterMs);
    return await turn.result;
  } finally {
    console.error = error;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
// A turn's outcome, with its own thread id, which the stand-in's text names, left out.
const outcome = r => [r.outcome, r.reason, r.output.replace(/TOKENS-\d+-\d+/, 'THREAD'), r.diagnostic];

test('BCT REQ-01: a stand-in that reports counts for two models gives the turn the four sums', async () => {
  const one = { input: 10, output: 200, cacheWrite: 3000, cacheRead: 40000 };
  const two = { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
  const result = await turnOf(tokensDirective({ 'model-one': one, 'model-two': two }));
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.tokens, { input: 11, output: 202, cacheWrite: 3003, cacheRead: 40004 });
  const single = await turnOf(tokensDirective({ 'model-one': one }));
  assert.deepEqual(single.tokens, one);
});

test('BCT REQ-01: a stand-in that prints two closing events gives the counts of the last one', async () => {
  const first = { a: { input: 5, output: 5, cacheWrite: 5, cacheRead: 5 } };
  const last = { a: { input: 7, output: 8, cacheWrite: 9, cacheRead: 10 }, b: { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 } };
  const result = await turnOf(printing([BEGIN, said('one'), closing('one', first), said('two'), closing('two', last)]));
  assert.equal(result.outcome, 'completed');
  assert.equal(result.output, 'two');
  assert.deepEqual(result.tokens, { input: 8, output: 9, cacheWrite: 10, cacheRead: 11 });
});

test('BCT REQ-01: a killed turn, a missing number and four zeros give unknown counts and keep their outcome', async () => {
  // Killed before its closing event: the init program gives a SIGKILL's status.
  const killed = await turnOf(printing([BEGIN, said('halfway')], 'STUB exit 137'));
  assert.deepEqual([killed.outcome, killed.reason], ['failed', 'exit_code_137']);
  assert.equal(killed.tokens, null);

  const plain = await turnOf('');
  assert.equal(plain.outcome, 'completed');
  assert.equal(plain.tokens, null, 'without the directive the closing event holds no totals');
  for (const [what, models] of [
    ['a missing number', { a: { input: 1, output: 2, cacheWrite: 3 } }],
    ['four zeros', { a: ZERO, b: ZERO }],
    ['no model', {}],
    ['a negative number', { a: { input: 1, output: -2, cacheWrite: 3, cacheRead: 4 } }],
    ['a number that is not whole', { a: { input: 1, output: 2.5, cacheWrite: 3, cacheRead: 4 } }],
    ['a string', { a: { input: '1', output: 2, cacheWrite: 3, cacheRead: 4 } }],
  ]) {
    const result = await turnOf(tokensDirective(models));
    assert.equal(result.tokens, null, what);
    assert.deepEqual(outcome(result), outcome(plain), `the outcome is as without counts (${what})`);
  }
  for (const rest of ['STUB exit 1', 'STUB exit 137']) {
    const counted = await turnOf(printing([BEGIN, closing('done', { a: ZERO })], rest));
    const uncounted = await turnOf(printing([BEGIN, closing('done')], rest));
    assert.equal(counted.tokens, null, rest);
    assert.deepEqual(outcome(counted), outcome(uncounted), rest);
  }
});

test('BCT REQ-01: a failed turn and a limited turn whose closing events carry counts give those counts', async () => {
  const models = { a: { input: 3, output: 4, cacheWrite: 5, cacheRead: 6 } };
  const failed = await turnOf(`${tokensDirective(models)}\nSTUB exit 1`);
  assert.deepEqual([failed.outcome, failed.reason], ['failed', 'exit_code_1']);
  assert.deepEqual(failed.tokens, models.a);

  // The binding has no limit fields yet (Quota-Aware Dispatch R5): the limit
  // part here has invented names beside the binding's own.
  const entry = {
    ...ENTRY,
    limit: {
      error: 'quota_hit', information: { event: { kind: 'METER', path: ['gauge'] }, message: ['meter'] },
      status: ['state'], rejected: 'denied', allowed: 'fine', kind: ['window'], kinds: ['daily'], reset: ['until'],
    },
  };
  const stop = merge(said('out of quota'), nest(ENTRY.message.error, 'quota_hit'), { meter: { state: 'denied', window: 'daily', until: 1767000000 } });
  for (const rest of ['', 'STUB exit 1']) {
    const limited = await turnOf(printing([BEGIN, stop, closing('out of quota', models)], rest), { entry });
    assert.equal(limited.outcome, 'limited', rest);
    assert.deepEqual(limited.tokens, models.a, rest);
  }
});

test('BCT REQ-01: an entry without `tokens` gives unknown counts', async () => {
  const { tokens: _tokens, ...plain } = ENTRY;
  const result = await turnOf(tokensDirective({ a: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } }), { entry: plain });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.tokens, null);
});

test('BCT REQ-01: a turn that ended before the harness started has four zeros', async () => {
  // The output file cannot be opened: the root is never started.
  const unopened = await turnOf('', { outputFile: path.join(home, 'no-such-dir', 'out.log') });
  assert.deepEqual([unopened.outcome, unopened.reason], ['failed', 'output_write_failed']);
  assert.deepEqual(unopened.tokens, ZERO);

  // A process that could not be started.
  const unstarted = await turnOf('', { launchEnv: { BROKEN: 'a\u0000b' } });
  assert.equal(unstarted.outcome, 'failed');
  assert.equal(unstarted.pid, undefined);
  assert.deepEqual(unstarted.tokens, ZERO);

  // Early returns while the turn's files are prepared: a verifier with no
  // verifier user, and a writer with no trees directory.
  const checkout = tempDir('token-counts-checkout-');
  try {
    const verifier = await turnOf('', { env: { VERTAIR_CHECKOUT_DIR: checkout } });
    assert.equal(verifier.outcome, 'failed');
    assert.deepEqual(verifier.tokens, ZERO, verifier.reason);
    const writer = await turnOf('', { tools: ['edit-file'], env: { VERTAIR_CHECKOUT_DIR: checkout, VERTAIR_TREES_DIR: path.join(checkout, 'no-trees') } });
    assert.deepEqual([writer.outcome, writer.reason], ['failed', 'working_tree_failed']);
    assert.deepEqual(writer.tokens, ZERO);

    // Cancelled while its files are prepared: before the start.
    const before = await turnOf('', { tools: ['edit-file'], env: { VERTAIR_CHECKOUT_DIR: checkout }, cancelAtOnce: true });
    assert.deepEqual([before.outcome, before.reason], ['cancelled', 'cancelled']);
    assert.deepEqual(before.tokens, ZERO);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test('BCT REQ-01: a turn cancelled after the start has unknown counts', async () => {
  const result = await turnOf('STUB hang', { cancelAfterMs: 1000 });
  assert.deepEqual([result.outcome, result.reason], ['cancelled', 'cancelled']);
  assert.equal(result.tokens, null);
});

// REQ-01/count-field-names: no harness field name for a count outside the
// binding, with the stand-in harness as its one exception. The pattern is
// built from the binding's entry, so this file spells none of the names.
const REPO = path.join(SETUP_DIR, '..');
const SCOPE = ['setup/runtime', 'services'];
const EXCEPT = 'setup/runtime/test/support.js';
function sourceFiles() {
  try {
    return execFileSync('git', ['-C', REPO, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SCOPE], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0').filter(Boolean);
  } catch {
    const found = [];
    const walk = rel => {
      for (const item of fs.readdirSync(path.join(REPO, rel), { withFileTypes: true })) {
        if (item.name === 'node_modules' || item.name === '.git') continue;
        const child = path.posix.join(rel, item.name);
        if (item.isDirectory()) walk(child); else if (item.isFile()) found.push(child);
      }
    };
    for (const rel of SCOPE) if (fs.existsSync(path.join(REPO, rel))) walk(rel);
    return found;
  }
}

test('BCT REQ-01: the search for the count field names lists no site outside its exception', () => {
  const t = ENTRY.tokens;
  const names = [t.models, t.input, t.output, t.cacheRead, t.cacheWrite].map(p => p[p.length - 1]);
  assert.equal(new Set(names).size, 5);
  const pattern = new RegExp(names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
  const files = sourceFiles();
  assert.ok(files.includes(EXCEPT) && files.includes('setup/runtime/output.ts'), 'the search covers the runtime');
  const sites = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(REPO, file), 'utf8'); } catch { continue; }
    text.split('\n').forEach((line, i) => { if (pattern.test(line)) sites.push(`${file}:${i + 1}`); });
  }
  assert.ok(sites.some(site => site.startsWith(`${EXCEPT}:`)), 'the search is not vacuous: the stand-in spells the names');
  assert.deepEqual(sites.filter(site => !site.startsWith(`${EXCEPT}:`)), []);
});

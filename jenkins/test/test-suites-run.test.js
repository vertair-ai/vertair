'use strict';

// The first round of a declared run (REQ-07, REQ-09), the stage's limit and
// the `run` command, with the stand-in engine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const { stageLimitMinutes, expiresAt } = require('../scripts/test-suites/limit');
const { runSuites } = require('../scripts/test-suites/run');
const run = require('../scripts/test-suites/commands/run');
const limit = require('../scripts/test-suites/commands/limit');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-7-3';

function suite(name, extra = {}) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [], ...extra };
}

function plan(commit, suites, selectedNames, extra = {}) {
  return {
    commit,
    tree: null,
    comparedCommit: null,
    scope: 'changed',
    cause: null,
    othersCount: 0,
    paths: [],
    selected: suites.filter((s) => selectedNames.includes(s.name)).map((s) => ({ name: s.name, selectedBy: `src/${s.name}.js` })),
    full: selectedNames.length === suites.length,
    declaration: { suites },
    ...extra,
  };
}

function sink() {
  const parts = [];
  return { write: (t) => parts.push(String(t)), text: () => parts.join('') };
}

// A stand-in engine whose suite containers are named after their suite, and
// whose `start -a` answers with `exits[name]` (default 0).
function setup({ exits = {}, delayMs = 0, events = [], handler } = {}) {
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  const fake = createFakeEngine(async (argv, ctx) => {
    if (handler) {
      const answer = await handler(argv, ctx);
      if (answer) return answer;
    }
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (argv[0] === 'create') return { stdout: `suite-${argv[argv.length - 4].replace(/^img-/, '')}\n` };
    if (argv[0] === 'start') {
      const name = argv[2].replace(/^suite-/, '');
      events.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, delayMs));
      events.push(`end ${name}`);
      return { code: exits[name] || 0, log: `output of ${name}\n` };
    }
    return undefined;
  });
  const engine = createEngine('test', { run: fake.run });
  return { repo, commit, fake, engine };
}

const starts = (fake) => fake.calls.filter((c) => c.argv[0] === 'start').map((c) => c.argv[2]);

test('(a) two selected suites start before either ends; a suite not selected is not run and starts nothing', async () => {
  const events = [];
  const { repo, commit, fake, engine } = setup({ delayMs: 150, events });
  try {
    const suites = [suite('api'), suite('web'), suite('docs')];
    const outcome = await runSuites({ engine, host: engine, plan: plan(commit, suites, ['api', 'web']), labels: { run: TAG, expires: 1 }, cwd: repo.dir });
    assert.deepEqual(events.slice(0, 2).sort(), ['start api', 'start web']);
    assert.deepEqual(starts(fake).sort(), ['suite-api', 'suite-web']);
    assert.equal(fake.calls.filter((c) => c.argv[0] === 'create').length, 2);
    assert.equal(fake.calls.filter((c) => c.argv[0] === 'network' && c.argv[1] === 'create').length, 2, 'each suite has its own network');
    assert.deepEqual(outcome.suites.map((s) => [s.name, s.status]), [['api', 'passed'], ['web', 'passed'], ['docs', 'not run']]);
    const docs = outcome.suites[2];
    assert.deepEqual(docs.attempts, []);
    assert.equal(docs.selectedBy, null);
    assert.equal(typeof docs.reason, 'string');
    assert.equal(outcome.suites[0].selectedBy, 'src/api.js');
    assert.equal(outcome.suites[0].attempts.length, 1);
    assert.equal(outcome.suites[0].attempts[0].number, 1);
    assert.equal(outcome.infra, null);
  } finally {
    repo.cleanup();
  }
});

test('(a) a failed suite is failed, an infrastructure cause is not tested, and infra is the first cause in the declaration order', async () => {
  const { repo, commit, engine } = setup({
    exits: { api: 1 },
    handler: (argv) => {
      if (argv[0] === 'run' && argv.includes('broken:1')) return { code: 125, stderr: 'Unable to find image \'broken:1\' locally\npull access denied for broken\n' };
      if (argv[0] === 'run' && argv.includes('broken:2')) return { delayMs: 50, code: 125, stderr: 'manifest unknown\n' };
      return undefined;
    },
  });
  const svc = (image) => ({ name: 'db', image, port: 5432, addressSetting: 'TEST_DB', ready: 'true', readyTimeoutSeconds: 5, memoryMiB: 256, environment: {} });
  try {
    const suites = [suite('api'), suite('second', { services: [svc('broken:2')] }), suite('third', { services: [svc('broken:1')] })];
    const outcome = await runSuites({ engine, host: engine, plan: plan(commit, suites, ['api', 'second', 'third']), labels: { run: TAG, expires: 1 }, cwd: repo.dir });
    assert.deepEqual(outcome.suites.map((s) => s.status), ['failed', 'not tested', 'not tested']);
    assert.equal(outcome.suites[1].reason, 'image broken:2 could not be started: manifest unknown');
    assert.equal(outcome.suites[2].reason, 'image broken:1 could not be started: pull access denied for broken');
    // The third suite's cause comes first in time; the declaration's order decides.
    assert.equal(outcome.infra, 'image broken:2 could not be started: manifest unknown');
  } finally {
    repo.cleanup();
  }
});

async function runCommand({ suites, selected, exits, handler, env = { BUILD_TAG: TAG }, clock }) {
  const ctx = setup({ exits, handler });
  writePlan(plan(ctx.commit, suites, selected), ctx.repo.dir);
  const out = sink();
  try {
    const code = await run.main([], env, { cwd: ctx.repo.dir, out, engine: ctx.engine, host: ctx.engine, clock });
    const file = path.join(ctx.repo.dir, '.vertair-test-run', 'passed-suites.txt');
    const passed = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    return { code, passed, out: out.text(), calls: ctx.fake.calls };
  } finally {
    ctx.repo.cleanup();
  }
}

test('(b) passed-suites.txt holds the passed names in the declaration order; exit 0, 1 and 3 each for its case', async () => {
  const suites = [suite('web', { timeoutMinutes: 5 }), suite('api'), suite('docs'), suite('cli')];

  const passed = await runCommand({ suites, selected: ['web', 'api', 'cli'] });
  assert.equal(passed.code, 0);
  assert.equal(passed.passed, 'web api cli');
  assert.match(passed.out, /^Declared suites: passed\.\n[\s\S]*\nEvidence: [^\n]*\n$/, 'the summary alone is printed, and nothing of a suite output');

  const failed = await runCommand({ suites, selected: ['web', 'api', 'cli'], exits: { api: 2 } });
  assert.equal(failed.code, 1);
  assert.equal(failed.passed, 'web cli');
  assert.match(failed.out, /^Declared suites: 1 of 3 suites failed\.\n[\s\S]*\napi: failed\. [^\n]*\n/);

  const noCli = (argv) => (argv[0] === 'create' && argv.includes('img-cli') ? { code: 125, stderr: 'no such image\n' } : undefined);
  const infra = await runCommand({ suites, selected: ['web', 'api', 'cli'], handler: noCli });
  assert.equal(infra.code, 3);
  assert.equal(infra.passed, 'web api');

  const both = await runCommand({ suites, selected: ['web', 'api', 'cli'], exits: { api: 1 }, handler: noCli });
  assert.equal(both.code, 1, 'a suite that failed both attempts takes precedence over the infrastructure');
  assert.equal(both.passed, 'web');
});

test('(b) a plan with no suite exits 0, writes an empty passed-suites.txt and calls no engine', async () => {
  const result = await runCommand({ suites: [suite('api')], selected: [], env: {} });
  assert.equal(result.code, 0);
  assert.equal(result.passed, '');
  assert.equal(result.calls.length, 0);
  assert.equal(result.out, '');
});

test('(c) the expiry label is the start plus the stage limit plus 10 minutes', async () => {
  const startMs = 1_790_000_000_500;
  let t = startMs;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const suites = [suite('a', { timeoutMinutes: 10 }), suite('b', { timeoutMinutes: 20 }), suite('c', { timeoutMinutes: 45 })];
  const result = await runCommand({ suites, selected: ['a', 'b'], clock });
  assert.equal(result.code, 0);
  // Limit of a and b: 20 + (10 + 20) + 10 = 60 minutes; expiry 70 minutes after the start.
  const expected = `dev.vertair.test-expires=${1_790_000_000 + 70 * 60}`;
  const labelled = result.calls.filter((c) => (c.argv[0] === 'network' && c.argv[1] === 'create') || c.argv[0] === 'create');
  assert.equal(labelled.length, 4);
  for (const c of labelled) {
    assert.ok(c.argv.includes(expected), c.argv.join(' '));
    assert.ok(c.argv.includes(`dev.vertair.test-run=${TAG}`), c.argv.join(' '));
  }
  assert.equal(expiresAt(startMs, 60), 1_790_000_000 + 4200);
});

test('(c) stageLimitMinutes gives 100 for limits of 10, 20 and 30; limit prints it from plan.json', async () => {
  const suites = [suite('a', { timeoutMinutes: 10 }), suite('b', { timeoutMinutes: 20 }), suite('c', { timeoutMinutes: 30 })];
  assert.equal(stageLimitMinutes(suites), 100);
  const repo = createFixtureRepo();
  try {
    const out = sink();
    assert.equal(await limit.main([], {}, { cwd: repo.dir, out }), 64, 'no plan.json');
    assert.equal(out.text(), '');
    writePlan(plan('0'.repeat(40), suites, ['a', 'b', 'c']), repo.dir);
    assert.equal(await limit.main([], {}, { cwd: repo.dir, out }), 0);
    assert.equal(out.text(), '100\n');
  } finally {
    repo.cleanup();
  }
});

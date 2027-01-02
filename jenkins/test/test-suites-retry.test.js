'use strict';

// The second attempt of a failed suite (REQ-09), with the stand-in engine and
// a fake clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const { runSuites, attemptReason } = require('../scripts/test-suites/run');
const run = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-9-2';

function suite(name, extra = {}) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [], ...extra };
}

function plan(commit, suites) {
  return {
    commit,
    tree: null,
    comparedCommit: null,
    scope: 'every',
    cause: 'the declaration changed',
    othersCount: 0,
    paths: [],
    selected: suites.map((s) => ({ name: s.name, selectedBy: null })),
    full: true,
    declaration: { suites },
  };
}

function fakeClock() {
  let t = 1_790_000_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

// A stand-in engine. `behaviour[name]` is a list, one entry per attempt, of
// {code, results, delayMs}; a missing entry passes. `events` records each
// suite container's start and end as `start <name>-<attempt>`.
function setup(behaviour = {}, { handler } = {}) {
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  const events = [];
  const containers = new Map();
  let next = 0;
  const fake = createFakeEngine(async (argv, ctx) => {
    if (handler) {
      const answer = await handler(argv, ctx);
      if (answer) return answer;
    }
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (argv[0] === 'create') {
      const name = argv[argv.length - 4].replace(/^img-/, '');
      const attempt = Number(argv.find((a) => a.startsWith('VERTAIR_TEST_ATTEMPT=')).split('=')[1]);
      const id = `suite-${name}-${attempt}-${++next}`;
      containers.set(id, { name, attempt });
      return { stdout: `${id}\n` };
    }
    if (argv[0] === 'start') {
      const { name, attempt } = containers.get(argv[2]);
      const b = (behaviour[name] || [])[attempt - 1] || {};
      events.push(`start ${name}-${attempt}`);
      await new Promise((r) => setTimeout(r, b.delayMs || 0));
      events.push(`end ${name}-${attempt}`);
      return { code: b.code || 0, log: `output of ${name} attempt ${attempt}\n` };
    }
    if (argv[0] === 'cp' && argv[1].endsWith(':/vertair-results/results.txt')) {
      const { name, attempt } = containers.get(argv[1].split(':')[0]);
      const b = (behaviour[name] || [])[attempt - 1] || {};
      return b.results ? { file: b.results } : { code: 1, stderr: 'Could not find the file\n' };
    }
    return undefined;
  });
  const engine = createEngine('test', { run: fake.run });
  return { repo, commit, fake, engine, events };
}

async function runCommand(suites, behaviour, options) {
  const ctx = setup(behaviour, options);
  writePlan(plan(ctx.commit, suites), ctx.repo.dir);
  const out = { write: () => {} };
  const code = await run.main([], { BUILD_TAG: TAG }, { cwd: ctx.repo.dir, out, engine: ctx.engine, host: ctx.engine, clock: fakeClock() });
  const read = (rel) => {
    const file = path.join(ctx.repo.dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  return { ...ctx, code, read };
}

test('(a) a suite that fails once and then passes is passed on the second attempt, with both attempts, both logs, the first failing names and the description', async () => {
  const suites = [suite('web'), suite('api'), suite('cli')];
  const r = await runCommand(suites, {
    api: [{ code: 1, results: 'pass one\nfail flaky login\nfail slow search\n' }, { code: 0, results: 'pass one\npass flaky login\npass slow search\n' }],
    cli: [{ code: 2 }, { code: 0 }],
  });
  try {
    assert.equal(r.code, 0);
    assert.equal(r.read('.vertair-test-run/passed-suites.txt'), 'web api cli');
    assert.equal(r.read('.vertair-test-run/description.txt'), 'Tests passed on the second attempt: api, cli\n');
    assert.equal(r.read('test-evidence/api-1.log'), 'output of api attempt 1\n');
    assert.equal(r.read('test-evidence/api-2.log'), 'output of api attempt 2\n');
    assert.equal(r.read('test-evidence/web-2.log'), null, 'a passed suite runs once');
  } finally {
    r.repo.cleanup();
  }

  const ctx = setup({ api: [{ code: 1, results: 'fail flaky login\nfail slow search\n' }, { code: 0 }] });
  try {
    const outcome = await runSuites({ engine: ctx.engine, host: ctx.engine, plan: plan(ctx.commit, [suite('api')]), labels: { run: TAG, expires: 1 }, cwd: ctx.repo.dir, clock: fakeClock() });
    const [api] = outcome.suites;
    assert.equal(api.status, 'passed on the second attempt');
    assert.deepEqual(api.attempts.map((a) => [a.number, a.exitCode, a.log]), [[1, 1, 'api-1.log'], [2, 0, 'api-2.log']]);
    assert.deepEqual(api.attempts[0].results.failing, ['flaky login', 'slow search']);
    assert.equal(api.reason, 'exit code 1');
    assert.equal(outcome.infra, null);
  } finally {
    ctx.repo.cleanup();
  }
});

test('(b) a suite that fails twice is failed, and the run exits 1', async () => {
  const r = await runCommand([suite('web'), suite('api')], { api: [{ code: 1 }, { code: 3 }] });
  try {
    assert.equal(r.code, 1);
    assert.equal(r.read('.vertair-test-run/passed-suites.txt'), 'web');
    assert.equal(r.read('.vertair-test-run/description.txt'), null);
    assert.ok(r.read('test-evidence/api-1.log'));
    assert.ok(r.read('test-evidence/api-2.log'));
  } finally {
    r.repo.cleanup();
  }

  const ctx = setup({ api: [{ code: 1 }, { code: 3 }] });
  try {
    const s = suite('api');
    const outcome = await runSuites({ engine: ctx.engine, host: ctx.engine, plan: plan(ctx.commit, [s]), labels: { run: TAG, expires: 1 }, cwd: ctx.repo.dir, clock: fakeClock() });
    const [api] = outcome.suites;
    assert.equal(api.status, 'failed');
    assert.equal(api.attempts.length, 2);
    assert.deepEqual(api.attempts.map((a) => attemptReason(s, a)), ['exit code 1', 'exit code 3']);
  } finally {
    ctx.repo.cleanup();
  }
});

test('(d) no two second attempts overlap, and no first attempt runs during one', async () => {
  const suites = [suite('a'), suite('b'), suite('c'), suite('d')];
  const r = await runCommand(suites, {
    a: [{ code: 1, delayMs: 20 }, { code: 0, delayMs: 60 }],
    b: [{ code: 0, delayMs: 120 }],
    c: [{ code: 1, delayMs: 10 }, { code: 1, delayMs: 60 }],
    d: [{ code: 1, delayMs: 30 }, { code: 0, delayMs: 60 }],
  });
  try {
    assert.equal(r.code, 1);
    const firsts = r.events.filter((e) => e.endsWith('-1'));
    const seconds = r.events.filter((e) => e.endsWith('-2'));
    // Every first attempt has ended before any second attempt starts.
    const lastFirst = Math.max(...firsts.map((e) => r.events.indexOf(e)));
    const firstSecond = Math.min(...seconds.map((e) => r.events.indexOf(e)));
    assert.ok(lastFirst < firstSecond, r.events.join(', '));
    // The second attempts run alone, in the declaration's order.
    assert.deepEqual(r.events.slice(firstSecond), ['start a-2', 'end a-2', 'start c-2', 'end c-2', 'start d-2', 'end d-2']);
    // Each attempt has its own network: four first attempts and three second.
    const networks = r.fake.calls.filter((c) => c.argv[0] === 'network' && c.argv[1] === 'create');
    assert.equal(networks.length, 7);
    assert.equal(r.read('.vertair-test-run/description.txt'), 'Tests passed on the second attempt: a, d\n');
  } finally {
    r.repo.cleanup();
  }
});

test('(e) an attempt with an infrastructure cause gets no second attempt', async () => {
  const r = await runCommand([suite('api'), suite('web')], { web: [{ code: 1 }, { code: 0 }] }, {
    handler: (argv) => (argv[0] === 'create' && argv.includes('img-api') ? { code: 125, stderr: 'no such image\n' } : undefined),
  });
  try {
    assert.equal(r.code, 3);
    const creates = r.fake.calls.filter((c) => c.argv[0] === 'create');
    assert.equal(creates.filter((c) => c.argv.includes('img-api')).length, 1, 'api is not tried again');
    assert.ok(!r.events.some((e) => e.startsWith('start api')));
    assert.equal(r.read('.vertair-test-run/passed-suites.txt'), 'web');
  } finally {
    r.repo.cleanup();
  }

  const ctx = setup({}, { handler: (argv) => (argv[0] === 'create' ? { code: 125, stderr: 'no such image\n' } : undefined) });
  try {
    const outcome = await runSuites({ engine: ctx.engine, host: ctx.engine, plan: plan(ctx.commit, [suite('api')]), labels: { run: TAG, expires: 1 }, cwd: ctx.repo.dir, clock: fakeClock() });
    assert.equal(outcome.suites[0].status, 'not tested');
    assert.equal(outcome.suites[0].attempts.length, 1);
    assert.equal(outcome.infra, 'image img-api could not be started: no such image');
  } finally {
    ctx.repo.cleanup();
  }
});

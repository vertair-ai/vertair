'use strict';

// The check of free space before a run and of a full disk during one
// (REQ-11), with the stand-in engine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const { neededSpace, freeSpace, parseMemUsage } = require('../scripts/test-suites/space');
const run = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-9-2';

function suite(name, extra = {}) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 512, diskMiB: 1000, services: [], ...extra };
}

function plan(commit, suites) {
  return {
    commit, tree: null, comparedCommit: null, scope: 'every', cause: 'the declaration changed', othersCount: 0, paths: [],
    selected: suites.map((s) => ({ name: s.name, selectedBy: null })), full: true, declaration: { suites },
  };
}

function fakeClock() {
  let t = 1_790_000_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

const df = (availableMiB) =>
  `Filesystem     1048576-blocks  Used Available Capacity Mounted on\n/dev/loop3               6016  1000 ${availableMiB}      17% /home/rootless/.local/share/docker\n`;

// `state` is {disk, memUsage, afterPrune: {disk, memUsage}, code}: the free
// disk in MiB, `{{.MemUsage}}`, the amounts after the clean-up, and the exit
// code of every suite. The host and the test engine share one stand-in, so one
// list of calls shows their order.
async function runWith(suites, state) {
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  let pruned = false;
  const now = () => (pruned && state.afterPrune ? { ...state, ...state.afterPrune } : state);
  const fake = createFakeEngine((argv) => {
    if (argv[0] === 'exec' && argv.includes('df')) return { stdout: df(now().disk) };
    if (argv[0] === 'stats') return { stdout: `${now().memUsage}\n` };
    if (argv[0] === 'system' && argv[1] === 'prune') {
      pruned = true;
      return { stdout: 'Total reclaimed space: 0B\n' };
    }
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (argv[0] === 'start') return { code: state.code || 0 };
    if (argv[0] === 'cp' && String(argv[1]).endsWith(':/vertair-results/results.txt')) return { code: 1, stderr: 'Could not find the file\n' };
    return undefined;
  });
  const engine = createEngine('test', { run: fake.run });
  const host = createEngine('host', { run: fake.run });
  writePlan(plan(commit, suites), repo.dir);
  const lines = [];
  try {
    const code = await run.main([], { BUILD_TAG: TAG }, { cwd: repo.dir, out: { write: (t) => lines.push(t) }, engine, host, clock: fakeClock() });
    const passed = fs.readFileSync(path.join(repo.dir, '.vertair-test-run', 'passed-suites.txt'), 'utf8');
    const argvs = fake.calls.map((c) => c.argv);
    return { code, lines, passed, argvs, prunes: argvs.filter((a) => a[0] === 'system' && a[1] === 'prune'), creates: argvs.filter((a) => a[0] === 'create') };
  } finally {
    repo.cleanup();
  }
}

// Our own copy of REQ-11's line.
const SHORT = (dn, df_, mn, mf) =>
  `Declared suites: not enough space, nothing was tested. Disk needed ${dn} MiB, free ${df_} MiB. Memory needed ${mn} MiB, free ${mf} MiB. The clean-up ran once.\n`;

test('the needs are the sums of the suites of the first round and their services; the free amounts come from df and docker stats', async () => {
  const suites = [suite('web', { diskMiB: 3000, memoryMiB: 1024, services: [{ name: 'db', memoryMiB: 256 }, { name: 'cache', memoryMiB: 128 }] }), suite('api', { diskMiB: 500, memoryMiB: 512 })];
  assert.deepEqual(neededSpace(suites), { diskMiB: 3500, memoryMiB: 1920 });
  assert.equal(parseMemUsage('512MiB / 2GiB'), 1536);
  assert.equal(parseMemUsage('1.5GiB / 2GiB'), 512);
  assert.equal(parseMemUsage('900kB / 1MiB'), 0);
  const fake = createFakeEngine((argv) => (argv[0] === 'exec' ? { stdout: df(4321) } : { stdout: '100MiB / 2GiB\n' }));
  assert.deepEqual(await freeSpace(createEngine('host', { run: fake.run })), { diskMiB: 4321, memoryMiB: 1948 });
  assert.deepEqual(fake.calls[0].argv, ['exec', 'vertair-test-engine', 'df', '-P', '-m', '/home/rootless/.local/share/docker']);
  assert.deepEqual(fake.calls[1].argv, ['stats', '--no-stream', '--format', '{{.MemUsage}}', 'vertair-test-engine']);
});

test('(d) a disk need above the free disk runs the clean-up once, gives the line with both amounts, passes no suite, and exits 3', async () => {
  const r = await runWith([suite('web'), suite('api')], { disk: 1500, memUsage: '100MiB / 2GiB' });
  assert.equal(r.code, 3);
  assert.equal(r.lines[0], SHORT(2000, 1500, 1024, 1948), 'before the summary');
  assert.equal(r.prunes.length, 1);
  assert.deepEqual(r.prunes[0], ['system', 'prune', '-f', '--filter', 'until=72h']);
  assert.equal(r.passed, '');
  assert.equal(r.creates.length, 0, 'no suite runs');
  // The expired objects are removed before the engine's clean-up.
  const pruneAt = r.argvs.findIndex((a) => a[0] === 'system');
  const sweeps = r.argvs.map((a, i) => (a.includes('label=dev.vertair.test-expires') ? i : -1)).filter((i) => i >= 0);
  assert.ok(sweeps.some((i) => i < pruneAt) && sweeps.filter((i) => i < pruneAt).length >= 6, 'the sweep at the start and the one before the clean-up');
});

test('(e) a shortage that the clean-up removes lets the run start; a memory need above the free memory gives the line with both memory amounts', async () => {
  const freed = await runWith([suite('web'), suite('api')], { disk: 1500, memUsage: '100MiB / 2GiB', afterPrune: { disk: 5000 } });
  assert.equal(freed.code, 0);
  assert.ok(!freed.lines.some((l) => l.includes('not enough space')));
  assert.equal(freed.prunes.length, 1);
  assert.equal(freed.passed, 'web api');

  const enough = await runWith([suite('web')], { disk: 5000, memUsage: '100MiB / 2GiB' });
  assert.equal(enough.code, 0);
  assert.equal(enough.prunes.length, 0, 'no clean-up when nothing is short');

  const memory = await runWith([suite('web', { memoryMiB: 1024, services: [{ name: 'db', memoryMiB: 512 }] })], { disk: 5000, memUsage: '1GiB / 2GiB' });
  assert.equal(memory.code, 3);
  assert.equal(memory.lines[0], SHORT(1000, 5000, 1536, 1024));
  assert.equal(memory.prunes.length, 1);
  assert.equal(memory.passed, '');
});

test('(f) a failed attempt with 10 MiB free gives the full-disk cause, no second attempt, and the run exits 3', async () => {
  // Enough space before the run; then the disk fills during it.
  let reads = 0;
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  const fake = createFakeEngine((argv) => {
    if (argv[0] === 'exec' && argv.includes('df')) return { stdout: df(++reads === 1 ? 5000 : 10) };
    if (argv[0] === 'stats') return { stdout: '100MiB / 2GiB\n' };
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (argv[0] === 'start') return { code: 1 };
    if (argv[0] === 'cp' && String(argv[1]).endsWith(':/vertair-results/results.txt')) return { code: 1, stderr: 'Could not find the file\n' };
    return undefined;
  });
  const engine = createEngine('test', { run: fake.run });
  const host = createEngine('host', { run: fake.run });
  const { runSuites } = require('../scripts/test-suites/run');
  try {
    writePlan(plan(commit, [suite('web')]), repo.dir);
    const code = await run.main([], { BUILD_TAG: TAG }, { cwd: repo.dir, out: { write() {} }, engine, host, clock: fakeClock() });
    assert.equal(code, 3);
    assert.equal(fake.calls.filter((c) => c.argv[0] === 'create').length, 1, 'no second attempt');

    const outcome = await runSuites({ engine, host, plan: plan(commit, [suite('web')]), labels: { run: TAG, expires: 1 }, cwd: repo.dir, clock: fakeClock() });
    assert.equal(outcome.suites[0].status, 'not tested');
    assert.equal(outcome.suites[0].reason, "the test engine's disk is full (10 MiB free)");
    assert.equal(outcome.infra, "the test engine's disk is full (10 MiB free)");
  } finally {
    repo.cleanup();
  }
});

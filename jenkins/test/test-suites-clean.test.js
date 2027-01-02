'use strict';

// The removal of a run's objects (REQ-07): `clean <BUILD_TAG>` and `sweep`,
// with the stand-in engine and an in-memory list of the engine's objects.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const { cleanRun, sweepExpired } = require('../scripts/test-suites/clean');
const clean = require('../scripts/test-suites/commands/clean');
const sweep = require('../scripts/test-suites/commands/sweep');
const run = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-7-3';
const OTHER = 'jenkins-vertair-source-dev-9';
const NOW = 1_800_000_000;

function sink() {
  const parts = [];
  return { write: (t) => parts.push(String(t)), text: () => parts.join('') };
}

// The engine's objects, answering `ps -a`, `network ls` and `volume ls` with
// `--filter label=<k>[=<v>] --format …`, and removing on `rm`.
function memoryEngine(objects, { down = false } = {}) {
  const live = objects.map((o) => ({ ...o }));
  const kindOf = (argv) => (argv[0] === 'ps' ? 'container' : argv[0] === 'network' ? 'network' : argv[0] === 'volume' ? 'volume' : null);
  const fake = createFakeEngine((argv) => {
    if (down) return { code: 1, stderr: 'error during connect: dial tcp test-engine:2376: connect: connection refused\n' };
    const kind = kindOf(argv);
    const listing = argv[0] === 'ps' || argv[1] === 'ls';
    if (listing) {
      const filter = argv[argv.indexOf('--filter') + 1].replace(/^label=/, '');
      const [key, ...rest] = filter.split('=');
      const value = rest.length ? rest.join('=') : null;
      const format = argv[argv.indexOf('--format') + 1];
      const rows = live
        .filter((o) => o.kind === kind && key in o.labels && (value === null || o.labels[key] === value))
        .map((o) => format.replace(/\{\{\.(ID|Name)\}\}/, o.id).replace(/\{\{\.Label "([^"]+)"\}\}/, (_, k) => o.labels[k] || ''));
      return { stdout: rows.map((r) => `${r}\n`).join('') };
    }
    const ids = argv[0] === 'rm' ? argv.slice(3) : argv.slice(argv[2] === '-f' ? 3 : 2);
    for (const id of ids) {
      const i = live.findIndex((o) => o.kind === (argv[0] === 'rm' ? 'container' : kind) && o.id === id);
      if (i >= 0) live.splice(i, 1);
    }
    return {};
  });
  return { fake, live, engine: createEngine('test', { run: fake.run }) };
}

const labels = (run, expires) => ({ 'dev.vertair.test-run': run, 'dev.vertair.test-expires': String(expires) });

function objects() {
  return [
    { kind: 'container', id: 'c-mine-1', labels: labels(TAG, NOW + 600) },
    { kind: 'container', id: 'c-mine-2', labels: labels(TAG, NOW + 600) },
    { kind: 'container', id: 'c-other', labels: labels(OTHER, NOW - 60) },
    { kind: 'container', id: 'c-none', labels: {} },
    { kind: 'network', id: 'n-mine', labels: labels(TAG, NOW + 600) },
    { kind: 'network', id: 'n-other', labels: labels(OTHER, NOW + 600) },
    { kind: 'network', id: 'n-none', labels: {} },
    { kind: 'volume', id: 'v-mine', labels: labels(TAG, NOW + 600) },
    { kind: 'volume', id: 'v-old', labels: labels(OTHER, NOW - 1) },
    { kind: 'volume', id: 'v-none', labels: {} },
  ];
}

function tempDir(withPlan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clean-'));
  if (withPlan) writePlan({ selected: [], declaration: { suites: [] } }, dir);
  return dir;
}

test('(d) clean <tag> removes every container, network and volume with that tag and nothing else', async () => {
  const dir = tempDir(true);
  try {
    const { fake, live, engine } = memoryEngine(objects());
    const out = sink();
    assert.equal(await clean.main([TAG], {}, { cwd: dir, out, engine }), 0);
    assert.deepEqual(live.map((o) => o.id).sort(), ['c-none', 'c-other', 'n-none', 'n-other', 'v-none', 'v-old']);
    assert.equal(out.text(), '');
    const rmContainers = fake.calls.find((c) => c.argv[0] === 'rm');
    assert.deepEqual(rmContainers.argv, ['rm', '-f', '-v', 'c-mine-1', 'c-mine-2']);
    // Containers go first, so no network or volume is still in use.
    const order = fake.calls.filter((c) => c.argv.includes('rm')).map((c) => c.argv[0]);
    assert.deepEqual(order, ['rm', 'network', 'volume']);
    const filters = fake.calls.filter((c) => c.argv.includes('--filter')).map((c) => c.argv[c.argv.indexOf('--filter') + 1]);
    assert.deepEqual(filters, Array(3).fill(`label=dev.vertair.test-run=${TAG}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) clean without plan.json calls no engine and exits 0', async () => {
  const dir = tempDir(false);
  try {
    const { fake, engine } = memoryEngine(objects());
    assert.equal(await clean.main([TAG], {}, { cwd: dir, out: sink(), engine }), 0);
    assert.equal(fake.calls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) sweep removes only the objects whose expiry has passed', async () => {
  const { live, engine } = memoryEngine(objects());
  const out = sink();
  assert.equal(await sweep.main([], {}, { out, engine, now: () => NOW * 1000 }), 0);
  assert.deepEqual(live.map((o) => o.id).sort(), ['c-mine-1', 'c-mine-2', 'c-none', 'n-mine', 'n-none', 'n-other', 'v-mine', 'v-none']);
  assert.equal(out.text(), '');

  const direct = memoryEngine(objects());
  const result = await sweepExpired(direct.engine, NOW);
  assert.equal(result.error, null);
  assert.deepEqual(result.removed, [{ kind: 'container', id: 'c-other' }, { kind: 'volume', id: 'v-old' }]);
});

test('(d) clean and sweep exit 0 with one line when the engine does not answer', async () => {
  const dir = tempDir(true);
  try {
    for (const [name, call] of [
      ['clean', (engine, out) => clean.main([TAG], {}, { cwd: dir, out, engine })],
      ['sweep', (engine, out) => sweep.main([], {}, { out, engine, now: () => NOW * 1000 })],
    ]) {
      const { fake, engine } = memoryEngine(objects(), { down: true });
      const out = sink();
      assert.equal(await call(engine, out), 0, name);
      const lines = out.text().split('\n').filter(Boolean);
      assert.equal(lines.length, 1, name);
      assert.match(lines[0], /connection refused/);
      assert.equal(fake.calls.length, 1, `${name} stops at the first refusal`);
    }
    const thrown = await cleanRun({ docker: () => Promise.reject(new Error('spawn docker ENOENT')) }, TAG);
    assert.equal(thrown.error, 'spawn docker ENOENT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(e) run calls sweep before its first attempt', async () => {
  const repo = createFixtureRepo();
  try {
    repo.write({ 'src/app.js': 'module.exports = 1;\n' });
    const commit = repo.commit('fixture');
    const suite = { name: 'api', image: 'node:20', command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [] };
    writePlan({ commit, scope: 'every', cause: 'no compared commit', selected: [{ name: 'api', selectedBy: null }], full: true, declaration: { suites: [suite] } }, repo.dir);
    const fake = createFakeEngine((argv) => (argv[0] === 'ps' || argv[1] === 'ls' ? { stdout: '' } : undefined));
    const engine = createEngine('test', { run: fake.run });
    const code = await run.main([], { BUILD_TAG: TAG }, { cwd: repo.dir, out: sink(), engine, host: engine });
    assert.equal(code, 0);
    const first = fake.calls.findIndex((c) => c.argv[0] === 'network' && c.argv[1] === 'create');
    const sweeps = fake.calls
      .map((c, i) => [c, i])
      .filter(([c]) => c.argv.includes('label=dev.vertair.test-expires'))
      .map(([, i]) => i);
    assert.equal(sweeps.length, 3, 'containers, networks and volumes are listed');
    assert.ok(first > Math.max(...sweeps), 'every sweep listing comes before the first attempt');
  } finally {
    repo.cleanup();
  }
});

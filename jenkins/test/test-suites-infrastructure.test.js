'use strict';

// The causes of an infrastructure failure, their precedence, the file
// test-evidence/infrastructure and the exit code 3 (REQ-12), and the summary
// as the run's last lines (REQ-13), with the stand-in engine and a fake clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const run = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-9-2';
const BUILD_URL = 'https://jenkins.example/job/vertair-source/job/PR-9/2/';

function suite(name, extra = {}) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [], ...extra };
}

function postgres(extra = {}) {
  return { name: 'postgres', image: 'postgres:16', port: 5432, addressSetting: 'TEST_POSTGRES', ready: 'pg_isready -U postgres', readyTimeoutSeconds: 10, memoryMiB: 512, environment: {}, ...extra };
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

const df = (availableMiB) =>
  `Filesystem     1048576-blocks  Used Available Capacity Mounted on\n/dev/loop3               6016  1000 ${availableMiB}      17% /home/rootless/.local/share/docker\n`;

// Runs `run` with the stand-in engine. `codes[name]` lists each attempt's exit
// code; a missing entry passes. `handler` answers first.
async function runCommand(suites, { codes = {}, handler } = {}) {
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  const containers = new Map();
  let next = 0;
  const fake = createFakeEngine(async (argv, ctx) => {
    if (handler) {
      const answer = await handler(argv, ctx);
      if (answer) return answer;
    }
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (argv[0] === 'exec' && argv.includes('df')) return { stdout: df(5000) };
    if (argv[0] === 'stats') return { stdout: '100MiB / 8GiB\n' };
    if (argv[0] === 'create') {
      const name = argv[argv.length - 4].replace(/^img-/, '');
      const attempt = Number(argv.find((a) => a.startsWith('VERTAIR_TEST_ATTEMPT=')).split('=')[1]);
      const id = `suite-${name}-${attempt}-${++next}`;
      containers.set(id, { name, attempt });
      return { stdout: `${id}\n` };
    }
    if (argv[0] === 'start') {
      const { name, attempt } = containers.get(argv[2]);
      return { code: (codes[name] || [])[attempt - 1] || 0, log: `output of ${name} attempt ${attempt}\n` };
    }
    if (argv[0] === 'cp' && argv[1].endsWith(':/vertair-results/results.txt')) {
      const { name, attempt } = containers.get(argv[1].split(':')[0]);
      const code = (codes[name] || [])[attempt - 1] || 0;
      return { file: code ? 'pass one\nfail broken login\n' : 'pass one\n' };
    }
    return undefined;
  });
  const engine = createEngine('test', { run: fake.run });
  writePlan(plan(commit, suites), repo.dir);
  let printed = '';
  const out = { write: (t) => { printed += t; } };
  const code = await run.main([], { BUILD_TAG: TAG, BUILD_URL }, { cwd: repo.dir, out, engine, host: engine, clock: fakeClock() });
  const read = (rel) => {
    const file = path.join(repo.dir, rel);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  return { repo, code, read, printed, fake };
}

// Each cause of REQ-12's table, word for word, with the stand-in that gives it.
const CAUSES = [
  {
    cause: 'the test engine did not answer at test-engine:2376',
    suites: [suite('api'), suite('web')],
    untested: ['api', 'web'],
    handler: () => ({ code: 1, stderr: 'Cannot connect to the Docker daemon at tcp://test-engine:2376. Is the docker daemon running?\n' }),
  },
  {
    cause: 'image img-api could not be started: Unable to find image img-api:latest locally',
    suites: [suite('api'), suite('web')],
    untested: ['api'],
    handler: (argv) => (argv[0] === 'create' && argv.includes('img-api') ? { code: 125, stderr: 'Unable to find image img-api:latest locally\nmore\n' } : undefined),
  },
  {
    cause: 'service api/postgres did not become ready within 10 seconds',
    suites: [suite('api', { services: [postgres()] }), suite('web')],
    untested: ['api'],
    handler: (argv) => (argv[0] === 'exec' && argv.includes('pg_isready -U postgres') ? { code: 1 } : undefined),
  },
  {
    cause: 'the checkout could not be copied into the test engine',
    suites: [suite('api')],
    untested: ['api'],
    handler: (argv) => (argv[0] === 'cp' && argv[1] === '-' ? { code: 1, stderr: 'archive/tar: write too long\n' } : undefined),
  },
  {
    cause: 'Declared suites: not enough space, nothing was tested. Disk needed 2048 MiB, free 10 MiB. Memory needed 2048 MiB, free 8092 MiB. The clean-up ran once.',
    suites: [suite('api'), suite('web')],
    untested: ['api', 'web'],
    handler: (argv) => (argv[0] === 'exec' && argv.includes('df') ? { stdout: df(10) } : undefined),
  },
  (() => {
    let reads = 0;
    return {
      cause: "the test engine's disk is full (20 MiB free)",
      suites: [suite('api')],
      untested: ['api'],
      codes: { api: [1] },
      handler: (argv) => (argv[0] === 'exec' && argv.includes('df') ? { stdout: df(++reads === 1 ? 5000 : 20) } : undefined),
    };
  })(),
];

for (const c of CAUSES) {
  test(`(d) the cause "${c.cause.slice(0, 50)}" writes test-evidence/infrastructure, lists each untested suite with its cause, and exits 3`, async () => {
    const r = await runCommand(c.suites, { codes: c.codes, handler: c.handler });
    try {
      assert.equal(r.code, 3);
      assert.equal(r.read('test-evidence/infrastructure'), `${c.cause}\n`);
      const summary = r.read('test-evidence/summary.txt');
      const ending = c.cause.endsWith('.') ? '' : '.';
      for (const name of c.untested) {
        assert.ok(summary.split('\n').includes(`${name}: not tested, ${c.cause}${ending}`), summary);
      }
      const nothing = c.untested.length === c.suites.length;
      assert.equal(summary.split('\n')[0], nothing ? 'Declared suites: infrastructure failure, nothing was tested.' : 'Declared suites: infrastructure failure.');
    } finally {
      r.repo.cleanup();
    }
  });
}

test('(e) a suite that failed twice beside a service that never became ready exits 1, writes no infrastructure, and lists the untested suite with its cause', async () => {
  const r = await runCommand([suite('api', { services: [postgres()] }), suite('web')], {
    codes: { web: [1, 1] },
    handler: (argv) => (argv[0] === 'exec' && argv.includes('pg_isready -U postgres') ? { code: 1 } : undefined),
  });
  try {
    assert.equal(r.code, 1);
    assert.equal(r.read('test-evidence/infrastructure'), null);
    const lines = r.read('test-evidence/summary.txt').split('\n');
    assert.equal(lines[0], 'Declared suites: 1 of 2 suites failed.');
    assert.ok(lines.includes('api: not tested, service api/postgres did not become ready within 10 seconds.'), lines.join('\n'));
    assert.ok(lines.includes('web: failed. Attempt 1: exit code 1. Attempt 2: exit code 1. Failing tests: broken login.'), lines.join('\n'));
  } finally {
    r.repo.cleanup();
  }
});

test('(f) the last lines printed are the summary, and summary.txt holds the same text', async () => {
  const r = await runCommand([suite('api'), suite('web')], { codes: { api: [1, 1] } });
  try {
    assert.equal(r.code, 1);
    const summary = r.read('test-evidence/summary.txt');
    assert.ok(summary.startsWith('Declared suites: 1 of 2 suites failed.\n'), summary);
    assert.ok(r.printed.endsWith(summary), r.printed);
    assert.ok(summary.endsWith(`Evidence: ${BUILD_URL}artifact/test-evidence/evidence.json\n`), summary);
    assert.ok(summary.includes('output of api attempt 2\n'), 'the failed suite\'s last log lines');
  } finally {
    r.repo.cleanup();
  }
});

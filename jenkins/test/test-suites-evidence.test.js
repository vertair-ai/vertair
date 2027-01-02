'use strict';

// The evidence of a build (REQ-14) and of a skip (REQ-05), with the stand-in
// engine, git repositories in a temporary folder, and the real tested-tree.sh
// with a temporary JENKINS_HOME.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const run = require('../scripts/test-suites/commands/run');
const skipped = require('../scripts/test-suites/commands/skipped');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-11-1';
const TESTED_TREE = path.join(__dirname, '..', 'scripts', 'tested-tree.sh');

// REQ-14's fields, copied from the requirement.
const TOP_FIELDS = ['commit', 'tree', 'comparedCommit', 'scope', 'cause', 'paths', 'record', 'result', 'suites'];
const SUITE_FIELDS = ['name', 'command', 'image', 'status', 'reason', 'selectedBy', 'attempts'];
const ATTEMPT_FIELDS = ['number', 'exitCode', 'durationSeconds', 'passed', 'failed', 'skipped', 'failing', 'timedOut', 'log'];

function suite(name, extra = {}) {
  return { name, image: `img-${name}`, command: `npm run test:${name}`, paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [], ...extra };
}

function fakeClock() {
  let t = 1_790_000_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

// A stand-in engine. `behaviour[name]` is a list, one entry per attempt, of
// {code, results}; a missing entry passes with no result file.
function setup(behaviour = {}) {
  const repo = createFixtureRepo();
  repo.write({ 'src/api.js': 'module.exports = 1;\n' });
  const commit = repo.commit('fixture');
  const containers = new Map();
  let next = 0;
  const fake = createFakeEngine(async (argv) => {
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
      return { code: b.code || 0, log: `output of ${name} attempt ${attempt}\n` };
    }
    if (argv[0] === 'cp' && argv[1].endsWith(':/vertair-results/results.txt')) {
      const { name, attempt } = containers.get(argv[1].split(':')[0]);
      const b = (behaviour[name] || [])[attempt - 1] || {};
      return b.results ? { file: b.results } : { code: 1, stderr: 'Could not find the file\n' };
    }
    return undefined;
  });
  return { repo, commit, engine: createEngine('test', { run: fake.run }) };
}

const readJson = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
const sink = () => {
  const parts = [];
  return { write: (t) => parts.push(String(t)), text: () => parts.join('') };
};

test('(a) a run\'s evidence.json holds every field of REQ-14, both logs of a suite that ran twice, and a suite that did not run with its reason', async () => {
  const suites = [suite('api'), suite('web'), suite('docs')];
  const ctx = setup({
    api: [{ code: 1, results: 'pass one\nfail flaky login\nskip later\n' }, { code: 0, results: 'pass one\npass flaky login\nskip later\n' }],
    web: [{ code: 0, results: 'pass a\npass b\n' }],
  });
  try {
    const compared = ctx.commit;
    writePlan(
      {
        commit: ctx.commit,
        tree: ctx.repo.git('rev-parse', 'HEAD^{tree}'),
        comparedCommit: compared,
        scope: 'changed',
        cause: null,
        othersCount: 0,
        paths: [{ path: 'src/api.js', suites: ['api', 'web'] }],
        selected: [{ name: 'api', selectedBy: 'src/api.js' }, { name: 'web', selectedBy: 'src/api.js' }],
        full: false,
        declaration: { suites },
      },
      ctx.repo.dir,
    );
    const code = await run.main([], { BUILD_TAG: TAG }, { cwd: ctx.repo.dir, out: sink(), engine: ctx.engine, host: ctx.engine, clock: fakeClock() });
    assert.equal(code, 0);

    const evidence = readJson(ctx.repo.dir, 'test-evidence/evidence.json');
    assert.deepEqual(Object.keys(evidence).sort(), [...TOP_FIELDS].sort());
    assert.equal(evidence.commit, ctx.commit);
    assert.equal(evidence.tree, ctx.repo.git('rev-parse', 'HEAD^{tree}'));
    assert.equal(evidence.comparedCommit, compared);
    assert.equal(evidence.scope, 'changed');
    assert.equal(evidence.cause, null);
    assert.deepEqual(evidence.paths, [{ path: 'src/api.js', suites: ['api', 'web'] }]);
    assert.equal(evidence.record, null);
    assert.equal(evidence.result, 'passed');
    assert.deepEqual(evidence.suites.map((s) => s.name), ['api', 'web', 'docs'], 'one entry per suite of the declaration');
    for (const s of evidence.suites) {
      assert.deepEqual(Object.keys(s).sort(), [...SUITE_FIELDS].sort());
      for (const a of s.attempts) assert.deepEqual(Object.keys(a).sort(), [...ATTEMPT_FIELDS].sort());
    }

    const [api, web, docs] = evidence.suites;
    assert.equal(api.command, 'npm run test:api');
    assert.equal(api.image, 'img-api');
    assert.equal(api.status, 'passed on the second attempt');
    assert.equal(api.selectedBy, 'src/api.js');
    assert.deepEqual(
      api.attempts.map((a) => [a.number, a.exitCode, a.passed, a.failed, a.skipped, a.failing, a.timedOut, a.log]),
      [
        [1, 1, 1, 1, 1, ['flaky login'], false, 'api-1.log'],
        [2, 0, 2, 0, 1, [], false, 'api-2.log'],
      ],
    );
    for (const a of api.attempts) assert.equal(typeof a.durationSeconds, 'number');
    // Both logs of the suite that ran twice are kept beside the evidence.
    assert.equal(fs.readFileSync(path.join(ctx.repo.dir, 'test-evidence', 'api-1.log'), 'utf8'), 'output of api attempt 1\n');
    assert.equal(fs.readFileSync(path.join(ctx.repo.dir, 'test-evidence', 'api-2.log'), 'utf8'), 'output of api attempt 2\n');

    assert.equal(web.status, 'passed');
    assert.deepEqual(web.attempts.map((a) => [a.passed, a.failed, a.log]), [[2, 0, 'web-1.log']]);

    assert.equal(docs.status, 'not run');
    assert.equal(docs.reason, 'no changed path selects it');
    assert.deepEqual(docs.attempts, []);
  } finally {
    ctx.repo.cleanup();
  }
});

test('(d) a plan with no suite writes evidence.json with scope `none` and its text', async () => {
  const suites = [suite('api'), suite('web')];
  const ctx = setup();
  try {
    writePlan(
      {
        commit: ctx.commit,
        tree: ctx.repo.git('rev-parse', 'HEAD^{tree}'),
        comparedCommit: ctx.commit,
        scope: 'none',
        cause: 'every changed path needs no suite',
        othersCount: 0,
        paths: [{ path: 'docs/readme.md', suites: [] }],
        selected: [],
        full: false,
        declaration: { suites },
      },
      ctx.repo.dir,
    );
    const code = await run.main([], {}, { cwd: ctx.repo.dir, out: sink(), engine: ctx.engine, host: ctx.engine });
    assert.equal(code, 0);
    const evidence = readJson(ctx.repo.dir, 'test-evidence/evidence.json');
    assert.deepEqual(Object.keys(evidence).sort(), [...TOP_FIELDS].sort());
    assert.equal(evidence.scope, 'none');
    assert.equal(evidence.cause, 'every changed path needs no suite');
    assert.deepEqual(evidence.paths, [{ path: 'docs/readme.md', suites: [] }]);
    assert.deepEqual(
      evidence.suites.map((s) => [s.name, s.status, s.reason, s.attempts.length]),
      [
        ['api', 'not run', 'every changed path needs no suite', 0],
        ['web', 'not run', 'every changed path needs no suite', 0],
      ],
    );
  } finally {
    ctx.repo.cleanup();
  }
});

test('(c) `skipped` writes the evidence with each suite\'s reason from the record, and prints REQ-05\'s line word for word', async () => {
  const repo = createFixtureRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-home-'));
  try {
    repo.write({
      'vertair-test-suites.json': {
        suites: [
          { name: 'api', image: 'node:22', command: 'npm test', paths: ['services/api/'] },
          { name: 'web', image: 'node:22', command: 'npm run web', paths: ['services/web/'] },
          { name: 'docs', image: 'node:22', command: 'npm run docs', paths: ['docs/'] },
        ],
      },
      'services/api/a.js': 'a\n',
    });
    const commit = repo.commit('declared');
    const tree = repo.git('rev-parse', 'HEAD^{tree}');
    const env = { JENKINS_HOME: home, PATH: process.env.PATH };
    execFileSync('bash', [TESTED_TREE, 'record', 'proj', 'api', 'web'], { cwd: repo.dir, env, stdio: 'pipe' });
    const stored = fs.readFileSync(path.join(home, 'vertair-tested-trees', 'proj', fs.readdirSync(path.join(home, 'vertair-tested-trees', 'proj'))[0]), 'utf8');
    const recorded = /^recorded (\S+)$/m.exec(stored)[1];

    fs.mkdirSync(path.join(repo.dir, '.vertair-test-run'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, '.vertair-test-run', 'scope.txt'), 'api web');

    const out = sink();
    const code = await skipped.main(['--project', 'proj'], env, { cwd: repo.dir, out, lastPassed: () => null });
    assert.equal(code, 0);

    // REQ-05's line and reason, copied from the requirement.
    assert.equal(out.text(), `Declared suites: skipped. Tree ${tree} passed api, web in commit ${commit}, recorded ${recorded}.\n`);
    const reason = `passed on the same tree (record of commit ${commit}, recorded ${recorded})`;

    const evidence = readJson(repo.dir, 'test-evidence/evidence.json');
    assert.deepEqual(Object.keys(evidence).sort(), [...TOP_FIELDS].sort());
    assert.equal(evidence.scope, 'skipped');
    assert.equal(evidence.result, 'skipped');
    assert.equal(evidence.commit, commit);
    assert.equal(evidence.tree, tree);
    assert.deepEqual(evidence.record, { tree, commit, recorded, suites: ['api', 'web'] });
    assert.deepEqual(
      evidence.suites.map((s) => [s.name, s.command, s.status, s.reason, s.attempts.length]),
      [
        ['api', 'npm test', 'not run', reason, 0],
        ['web', 'npm run web', 'not run', reason, 0],
        ['docs', 'npm run docs', 'not run', 'no changed path selects it', 0],
      ],
    );
    const summary = fs.readFileSync(path.join(repo.dir, 'test-evidence', 'summary.txt'), 'utf8');
    assert.equal(summary.split('\n')[0], 'Declared suites: skipped.');
  } finally {
    repo.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('`skipped` fails when there is no record', async () => {
  const repo = createFixtureRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-home-'));
  try {
    repo.write({ 'vertair-test-suites.json': { suites: [{ name: 'api', image: 'node:22', command: 'npm test', paths: ['**'] }] } });
    repo.commit('declared');
    fs.mkdirSync(path.join(repo.dir, '.vertair-test-run'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, '.vertair-test-run', 'scope.txt'), 'api');
    const env = { JENKINS_HOME: home, PATH: process.env.PATH };
    await assert.rejects(skipped.main(['--project', 'proj'], env, { cwd: repo.dir, out: sink(), lastPassed: () => null }));
    assert.equal(fs.existsSync(path.join(repo.dir, 'test-evidence', 'evidence.json')), false);
  } finally {
    repo.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

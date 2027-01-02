'use strict';

// The removal of secrets (REQ-14), with the stand-in engine. The token below is
// a stand-in made for this test; it is no credential.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { writePlan } = require('../scripts/test-suites/plan');
const { secretValues, scrub } = require('../scripts/test-suites/scrub');
const run = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const TAG = 'jenkins-vertair-source-PR-12-1';
const TOKEN = 'standin-token-0123456789';
const SHORT = 'abc1234'; // 7 characters

function suite(name) {
  return { name, image: `img-${name}`, command: 'npm test', paths: ['**'], timeoutMinutes: 10, memoryMiB: 1024, diskMiB: 1024, services: [] };
}

function fakeClock() {
  let t = 1_790_000_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test('secretValues takes the named values of at least 8 characters, and scrub removes them longest first', () => {
  const values = secretValues({
    GITHUB_TOKEN: 'ghp_abcdefgh',
    JENKINS_ADMIN_PASSWORD: 'admin-pass',
    NPM_TOKEN: 'npm-12345678',
    DB_PASSWORD: 'db-secret-1',
    APP_SECRET: 'app-secret-1',
    SSH_KEY: 'ssh-key-value',
    SHORT_TOKEN: SHORT,
    PATH: '/usr/bin:/bin:/usr/local/bin',
    KEYBOARD: 'not-a-secret-name',
    AB_KEY: 'npm-12345678-and-more',
  });
  assert.deepEqual(new Set(values), new Set(['ghp_abcdefgh', 'admin-pass', 'npm-12345678', 'db-secret-1', 'app-secret-1', 'ssh-key-value', 'npm-12345678-and-more']));
  assert.equal(scrub('x npm-12345678-and-more y npm-12345678 z abc1234', values), 'x [removed] y [removed] z abc1234');
});

test('(b) a stand-in token printed by a suite is [removed] in its log, and nowhere in the console or summary.txt; a value of 7 characters stays', async () => {
  const saved = { token: process.env.STANDIN_TOKEN, short: process.env.SHORT_TOKEN };
  // The controller's environment: the attempt scrubs its log with it.
  process.env.STANDIN_TOKEN = TOKEN;
  process.env.SHORT_TOKEN = SHORT;
  const repo = createFixtureRepo();
  try {
    repo.write({ 'src/app.js': 'module.exports = 1;\n' });
    const commit = repo.commit('fixture');
    const fake = createFakeEngine(async (argv) => {
      if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
      if (argv[0] === 'start') {
        // The suite prints the token and fails, so the last lines of its log
        // reach the summary.
        return { code: 1, log: `using ${TOKEN} to log in\nshort ${SHORT}\n` };
      }
      if (argv[0] === 'cp' && argv[1].endsWith(':/vertair-results/results.txt')) {
        return { file: `fail login with ${TOKEN}\n` };
      }
      return undefined;
    });
    const engine = createEngine('test', { run: fake.run });
    writePlan(
      {
        commit,
        tree: null,
        comparedCommit: null,
        scope: 'every',
        cause: 'the declaration changed',
        othersCount: 0,
        paths: [],
        selected: [{ name: 'api', selectedBy: null }],
        full: true,
        declaration: { suites: [suite('api')] },
      },
      repo.dir,
    );
    const parts = [];
    const out = { write: (t) => parts.push(String(t)) };
    const code = await run.main([], { ...process.env, BUILD_TAG: TAG }, { cwd: repo.dir, out, engine, host: engine, clock: fakeClock() });
    assert.equal(code, 1);

    const read = (rel) => fs.readFileSync(path.join(repo.dir, rel), 'utf8');
    for (const log of ['test-evidence/api-1.log', 'test-evidence/api-2.log']) {
      assert.equal(read(log), `using [removed] to log in\nshort ${SHORT}\n`);
    }
    const console = parts.join('');
    const summary = read('test-evidence/summary.txt');
    assert.ok(console.length > 0);
    for (const [name, text] of [['console', console], ['summary.txt', summary], ['evidence.json', read('test-evidence/evidence.json')]]) {
      assert.equal(text.includes(TOKEN), false, `${name} holds the token`);
    }
    assert.match(summary, /using \[removed\] to log in/);
    assert.match(summary, /Failing tests: login with \[removed\]\./);
    assert.match(summary, new RegExp(`short ${SHORT}`), 'a value of 7 characters stays');
  } finally {
    repo.cleanup();
    if (saved.token === undefined) delete process.env.STANDIN_TOKEN;
    else process.env.STANDIN_TOKEN = saved.token;
    if (saved.short === undefined) delete process.env.SHORT_TOKEN;
    else process.env.SHORT_TOKEN = saved.short;
  }
});

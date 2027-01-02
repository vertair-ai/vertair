'use strict';

// T2a: the compared commit (REQ-04), the plan and its two commands, `plan`
// and `scope` (REQ-02, REQ-05).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createFixtureRepo, GIT_ENV } = require('./support/fixture-repo');
const { comparedCommit, runGit } = require('../scripts/test-suites/compare');
const { buildPlan, readPlan } = require('../scripts/test-suites/plan');
const planCommand = require('../scripts/test-suites/commands/plan');
const scopeCommand = require('../scripts/test-suites/commands/scope');

const ENTRY = path.join(__dirname, '..', 'scripts', 'test-suites.js');
const TESTED_TREE = path.join(__dirname, '..', 'scripts', 'tested-tree.sh');

const DECLARATION = {
  shared: ['lib/shared/'],
  noSuite: ['docs/'],
  suites: [
    { name: 'api', image: 'node:22', command: 'npm test', paths: ['services/api/'] },
    { name: 'web', image: 'node:22', command: 'npm test', paths: ['services/web/'] },
  ],
};

// REQ-02's first line, copied from the requirement.
const INVALID_FIRST_LINE = 'Declared suites: the declaration is invalid. No suite ran.';

function withRepo(fn) {
  const repo = createFixtureRepo();
  try {
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}

// A base commit on `dev`, pushed: the declaration and a file of each suite.
function base(repo, declaration = DECLARATION) {
  const files = { 'services/api/a.js': 'a\n', 'services/web/w.js': 'w\n', 'docs/readme.md': 'd\n' };
  if (declaration) files['vertair-test-suites.json'] = declaration;
  repo.write(files);
  const commit = repo.commit('base');
  repo.push('dev');
  return commit;
}

// A runner of git that counts the fetches.
function countingGit() {
  const git = (args, opts) => {
    if (args[0] === 'fetch') git.fetches += 1;
    return runGit(args, opts);
  };
  git.fetches = 0;
  return git;
}

function captured() {
  const out = { text: '', write: (s) => (out.text += s) };
  return out;
}

const PR_DEV = { CHANGE_ID: '7', CHANGE_TARGET: 'dev', BRANCH_NAME: 'PR-7' };

test('a pull request against dev compares with the merge base, also when dev moved on', () =>
  withRepo((repo) => {
    const start = base(repo);
    repo.git('checkout', '--quiet', '-b', 'feat/x');
    repo.write({ 'services/api/a.js': 'a2\n' });
    const branchTip = repo.commit('branch');
    // dev moves on after the branch began: a change to the other suite.
    repo.git('checkout', '--quiet', 'dev');
    repo.write({ 'services/web/w.js': 'w2\n' });
    const devTip = repo.commit('dev moves');
    repo.push('dev');
    // The checkout of the build knows nothing of origin/dev yet.
    repo.git('update-ref', '-d', 'refs/remotes/origin/dev');
    repo.git('checkout', '--quiet', 'feat/x');

    const git = countingGit();
    const answer = comparedCommit({ tested: branchTip, env: PR_DEV, cwd: repo.dir, git });
    assert.deepEqual(answer, { commit: start, cause: null });
    assert.equal(git.fetches, 1);
    assert.equal(repo.git('rev-parse', 'origin/dev'), devTip);

    let plan = buildPlan({ project: 'p', env: PR_DEV, cwd: repo.dir, git: countingGit() });
    assert.equal(plan.comparedCommit, start);
    assert.deepEqual(plan.selected, [{ name: 'api', selectedBy: 'services/api/a.js' }]);

    // The build tests the merge of the branch into the moved dev.
    repo.git('merge', '--quiet', '--no-edit', '--no-ff', 'origin/dev');
    const fetchless = countingGit();
    plan = buildPlan({ project: 'p', env: PR_DEV, cwd: repo.dir, git: fetchless });
    assert.equal(fetchless.fetches, 0);
    assert.equal(plan.comparedCommit, devTip);
    assert.deepEqual(plan.selected, [{ name: 'api', selectedBy: 'services/api/a.js' }]);
  }));

test('a pull request against prod runs every suite, as a release commit', () =>
  withRepo((repo) => {
    base(repo);
    const git = countingGit();
    const env = { CHANGE_ID: '9', CHANGE_TARGET: 'prod', BRANCH_NAME: 'PR-9' };
    assert.deepEqual(comparedCommit({ tested: 'HEAD', env, cwd: repo.dir, git }), {
      commit: null,
      cause: 'this is a release commit',
    });
    assert.equal(git.fetches, 0);
    const plan = buildPlan({ project: 'p', env, cwd: repo.dir });
    assert.equal(plan.scope, 'every');
    assert.equal(plan.cause, 'this is a release commit');
    assert.equal(plan.full, true);
  }));

test('a dev build compares with the commit that lastPassed gives', () =>
  withRepo((repo) => {
    const passed = base(repo);
    repo.write({ 'services/web/w.js': 'w2\n' });
    repo.commit('failed build');
    repo.write({ 'docs/readme.md': 'd2\n' });
    repo.commit('another failed build');
    const asked = [];
    const lastPassed = (branch) => (asked.push(branch), passed);
    const env = { BRANCH_NAME: 'dev' };
    const plan = buildPlan({ project: 'p', env, cwd: repo.dir, lastPassed });
    assert.deepEqual(asked, ['dev']);
    assert.equal(plan.comparedCommit, passed);
    assert.equal(plan.scope, 'changed');
    assert.deepEqual(plan.selected, [{ name: 'web', selectedBy: 'services/web/w.js' }]);
  }));

test('a dev build with no passed build runs every suite, with its cause', () =>
  withRepo((repo) => {
    base(repo);
    const plan = buildPlan({ project: 'p', env: { BRANCH_NAME: 'dev' }, cwd: repo.dir, lastPassed: () => null });
    assert.equal(plan.comparedCommit, null);
    assert.equal(plan.scope, 'every');
    assert.equal(plan.cause, 'no earlier build of dev passed');
    assert.equal(plan.othersCount, 0);
    assert.deepEqual(plan.paths, []);
    assert.equal(plan.full, true);
  }));

test('a compared commit missing from the checkout is fetched once', () =>
  withRepo((repo) => {
    base(repo);
    repo.write({ 'services/web/w.js': 'w2\n' });
    const passed = repo.commit('only on origin');
    repo.push('dev');
    repo.git('reset', '--quiet', '--hard', 'HEAD~1');
    repo.git('update-ref', '-d', 'refs/remotes/origin/dev');
    repo.git('reflog', 'expire', '--expire=now', '--all');
    repo.git('gc', '--quiet', '--prune=now');
    assert.notEqual(spawnSync('git', ['cat-file', '-e', passed], { cwd: repo.dir }).status, 0);

    const git = countingGit();
    const answer = comparedCommit({ tested: 'HEAD', env: { BRANCH_NAME: 'dev' }, cwd: repo.dir, lastPassed: () => passed, git });
    assert.deepEqual(answer, { commit: passed, cause: null });
    assert.equal(git.fetches, 1);
  }));

test('a compared commit that cannot be fetched runs every suite with its cause, and git fetch ran once', () =>
  withRepo((repo) => {
    base(repo);
    const missing = 'a'.repeat(40);
    const git = countingGit();
    const plan = buildPlan({ project: 'p', env: { BRANCH_NAME: 'dev' }, cwd: repo.dir, lastPassed: () => missing, git });
    assert.equal(git.fetches, 1);
    assert.equal(plan.comparedCommit, null);
    assert.equal(plan.scope, 'every');
    assert.equal(plan.cause, `the compared commit ${missing} cannot be read`);
    assert.equal(plan.full, true);
  }));

test('by default, lastPassed reads passed-<branch> through tested-tree.sh', () =>
  withRepo((repo) => {
    const passed = base(repo);
    repo.write({ 'services/api/a.js': 'a2\n' });
    repo.commit('next');
    const home = path.join(repo.root, 'jenkins-home');
    fs.mkdirSync(home);
    const env = { ...GIT_ENV, JENKINS_HOME: home, BRANCH_NAME: 'dev' };
    const r = spawnSync('bash', [TESTED_TREE, 'passed', 'p', 'dev', passed], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(comparedCommit({ tested: 'HEAD', env, project: 'p', cwd: repo.dir }), { commit: passed, cause: null });
    assert.deepEqual(comparedCommit({ tested: 'HEAD', env: { ...env, BRANCH_NAME: 'beta' }, project: 'p', cwd: repo.dir }), {
      commit: null,
      cause: 'no earlier build of beta passed',
    });
  }));

test('no declaration at either commit exits 10 and writes nothing', async () => {
  const repo = createFixtureRepo();
  try {
    const passed = base(repo, null);
    repo.write({ 'services/api/a.js': 'a2\n' });
    repo.commit('next');
    const out = captured();
    const opts = { cwd: repo.dir, out, lastPassed: () => passed };
    assert.equal(await planCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, opts), 10);
    assert.equal(await scopeCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, opts), 10);
    assert.equal(out.text, '');
    assert.equal(fs.existsSync(path.join(repo.dir, '.vertair-test-run')), false);
    assert.equal(fs.existsSync(path.join(repo.dir, 'test-evidence')), false);
    // No compared commit and no declaration is not declared either.
    assert.equal(await planCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, { ...opts, lastPassed: () => null }), 10);
  } finally {
    repo.cleanup();
  }
});

test('an invalid declaration exits 2, prints the lines and writes summary.txt', async () => {
  const repo = createFixtureRepo();
  try {
    base(repo, { suites: [{ name: 'API', image: 'node:22', command: 'npm test', paths: ['/x'] }] });
    const expected = [
      INVALID_FIRST_LINE,
      'vertair-test-suites.json: suites[0].name: must be lowercase letters, digits and hyphens, starting with a letter or a digit.',
      'vertair-test-suites.json: suites[0].paths[0]: "/x" is not a valid path pattern: it starts with /.',
    ].join('\n') + '\n';
    const out = captured();
    const opts = { cwd: repo.dir, out, lastPassed: () => null };
    assert.equal(await planCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, opts), 2);
    assert.equal(out.text, expected);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'test-evidence', 'summary.txt'), 'utf8'), expected);
    assert.equal(readPlan(repo.dir), null);
    const quiet = captured();
    assert.equal(await scopeCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, { ...opts, out: quiet }), 2);
    assert.equal(quiet.text, '');
  } finally {
    repo.cleanup();
  }
});

test('a tested commit without a declaration and an invalid one at the compared commit counts as invalid', () =>
  withRepo((repo) => {
    const passed = base(repo, { suites: [] });
    repo.remove('vertair-test-suites.json');
    repo.commit('remove');
    const plan = buildPlan({ project: 'p', env: { BRANCH_NAME: 'dev' }, cwd: repo.dir, lastPassed: () => passed });
    assert.deepEqual(plan, {
      declared: true,
      valid: false,
      errors: [{ field: 'suites', reason: 'must hold 1 to 50 entries' }],
    });
  }));

test('a change that deletes the declaration runs every suite of the compared commit declaration', async () => {
  const repo = createFixtureRepo();
  try {
    const passed = base(repo);
    repo.remove('vertair-test-suites.json');
    repo.write({ 'docs/readme.md': 'd2\n' });
    repo.commit('remove the declaration');
    const out = captured();
    const code = await planCommand.main(['--project', 'p'], { BRANCH_NAME: 'dev' }, { cwd: repo.dir, out, lastPassed: () => passed });
    assert.equal(code, 0);
    assert.equal(out.text, '');
    const plan = readPlan(repo.dir);
    assert.equal(plan.comparedCommit, passed);
    assert.equal(plan.scope, 'every');
    assert.equal(plan.cause, 'the declaration was removed');
    assert.equal(plan.full, true);
    assert.deepEqual(plan.selected.map((s) => s.name), ['api', 'web']);
    assert.deepEqual(plan.declaration.suites.map((s) => s.name), ['api', 'web']);
    assert.deepEqual(plan.paths.map((p) => p.path), ['docs/readme.md', 'vertair-test-suites.json']);
  } finally {
    repo.cleanup();
  }
});

test('plan.json holds every field, full only when every suite runs, and scope.txt the names in order', async () => {
  const repo = createFixtureRepo();
  try {
    const passed = base(repo);
    repo.write({ 'services/web/w.js': 'w2\n' });
    const commit = repo.commit('web only');
    const env = { BRANCH_NAME: 'dev' };
    const opts = { cwd: repo.dir, out: captured(), lastPassed: () => passed };

    // An old plan is removed first.
    fs.mkdirSync(path.join(repo.dir, '.vertair-test-run'));
    fs.writeFileSync(path.join(repo.dir, '.vertair-test-run', 'plan.json'), '{"old": true}');
    assert.equal(await planCommand.main(['--project', 'p'], env, opts), 0);
    const plan = readPlan(repo.dir);
    assert.deepEqual(Object.keys(plan), [
      'commit', 'tree', 'comparedCommit', 'scope', 'cause', 'othersCount', 'paths', 'selected', 'full', 'declaration',
    ]);
    assert.equal(plan.commit, commit);
    assert.match(plan.commit, /^[0-9a-f]{40}$/);
    assert.equal(plan.tree, repo.git('rev-parse', 'HEAD^{tree}'));
    assert.equal(plan.comparedCommit, passed);
    assert.equal(plan.scope, 'changed');
    assert.equal(plan.cause, null);
    assert.equal(plan.othersCount, 0);
    assert.deepEqual(plan.paths, [{ path: 'services/web/w.js', suites: ['web'] }]);
    assert.deepEqual(plan.selected, [{ name: 'web', selectedBy: 'services/web/w.js' }]);
    assert.equal(plan.full, false);
    // The defaults of REQ-01 are applied.
    assert.equal(plan.declaration.suites[0].timeoutMinutes, 30);
    assert.deepEqual(plan.declaration.suites[0].services, []);
    assert.equal(await scopeCommand.main(['--project', 'p'], env, opts), 0);
    const scopeFile = path.join(repo.dir, '.vertair-test-run', 'scope.txt');
    assert.equal(fs.readFileSync(scopeFile, 'utf8'), 'web');

    // Both suites, each by its own path: full, and in the declaration's order.
    repo.write({ 'services/api/a.js': 'a2\n' });
    repo.commit('api too');
    assert.equal(await planCommand.main(['--project', 'p'], env, opts), 0);
    assert.equal(readPlan(repo.dir).scope, 'changed');
    assert.equal(readPlan(repo.dir).full, true);
    assert.equal(await scopeCommand.main(['--project', 'p'], env, opts), 0);
    assert.equal(fs.readFileSync(scopeFile, 'utf8'), 'api web');

    // No suite selected: scope.txt is empty.
    const docsOnly = { ...opts, lastPassed: () => repo.git('rev-parse', 'HEAD') };
    repo.write({ 'docs/readme.md': 'd2\n' });
    repo.commit('docs');
    assert.equal(await planCommand.main(['--project', 'p'], env, docsOnly), 0);
    assert.equal(readPlan(repo.dir).scope, 'none');
    assert.equal(readPlan(repo.dir).full, false);
    assert.equal(await scopeCommand.main(['--project', 'p'], env, docsOnly), 0);
    assert.equal(fs.readFileSync(scopeFile, 'utf8'), '');
  } finally {
    repo.cleanup();
  }
});

test('through the entry, plan and scope print nothing, and a missing --project is a usage error', () =>
  withRepo((repo) => {
    base(repo);
    const env = { ...GIT_ENV, CHANGE_ID: '3', CHANGE_TARGET: 'prod', BRANCH_NAME: 'PR-3' };
    for (const command of ['plan', 'scope']) {
      const r = spawnSync(process.execPath, [ENTRY, command, '--project', 'p'], { cwd: repo.dir, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, '');
      const u = spawnSync(process.execPath, [ENTRY, command], { cwd: repo.dir, env, encoding: 'utf8' });
      assert.equal(u.status, 64);
    }
    assert.equal(fs.readFileSync(path.join(repo.dir, '.vertair-test-run', 'scope.txt'), 'utf8'), 'api web');
    assert.equal(readPlan(repo.dir).cause, 'this is a release commit');
  }));

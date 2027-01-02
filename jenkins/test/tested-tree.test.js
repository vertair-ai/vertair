'use strict';

/**
 * BF-058: a build of `dev`, `beta` or `prod` skips Install, Test and Build when
 * a pull request's build has already passed on the same tree.
 *
 * The real scripts/tested-tree.sh runs with real `git` on temporary
 * repositories, with $JENKINS_HOME pointed at a temporary directory. The two
 * shell steps that call it are taken verbatim from setup/Jenkinsfile.template
 * and the root Jenkinsfile (Groovy un-escapes `\\`) and executed under `sh -xe`,
 * as Jenkins runs them, with /opt/vertair/jenkins/scripts repointed at this
 * checkout or at an empty directory (a Jenkins image older than this change).
 *
 * What cannot be proved without Jenkins: that Jenkins evaluates the `when`
 * expressions as written and skips the three stages of a real `dev` build. The
 * Vertair Manager compares a `dev` build after a merge on an unchanged base
 * with one after a merge that followed another.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS_DIR = path.join(ROOT, 'jenkins', 'scripts');
const SCRIPT = path.join(SCRIPTS_DIR, 'tested-tree.sh');
const FILES = {
  template: fs.readFileSync(path.join(ROOT, 'setup', 'Jenkinsfile.template'), 'utf8'),
  root: fs.readFileSync(path.join(ROOT, 'Jenkinsfile'), 'utf8'),
};
const STAGES = ['Install', 'Test', 'Build'];
// Source's own Jenkinsfile also skips them on a topic branch.
const RUN_WHEN = {
  template: "when { expression { env.CHANGE_ID != null || !env.TESTED_TREE } }",
  root: "when { expression { env.CHANGE_ID != null || !(env.TESTED_TREE || env.TOPIC_BRANCH) } }",
};
const DAY = 24 * 60 * 60 * 1000;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tested-tree-'));
after(() => {
  // A test makes a directory unreadable; give it back before removing.
  spawnSync('chmod', ['-R', 'u+rwx', TMP]);
  fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function fresh(name) {
  counter += 1;
  return path.join(TMP, `${name}-${counter}`);
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1', HOME: TMP,
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

// A repository with one commit holding `content` in a.txt.
function repo(content = 'one\n') {
  const dir = fresh('repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

function home() {
  const dir = fresh('jenkins-home');
  fs.mkdirSync(dir);
  return dir;
}

function run(cwd, jenkinsHome, ...args) {
  const env = { ...GIT_ENV };
  if (jenkinsHome === undefined) delete env.JENKINS_HOME; else env.JENKINS_HOME = jenkinsHome;
  return spawnSync('bash', [SCRIPT, ...args], { cwd, env, encoding: 'utf8' });
}

function recordsOf(jenkinsHome, project) {
  return path.join(jenkinsHome, 'vertair-tested-trees', project);
}

// ---- The script ---------------------------------------------------------------

test('an equal tree from a different commit is found, and check prints only its id', () => {
  const pr = repo();
  const jh = home();
  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');

  // The squash merge: another repository, another parent, another message,
  // the same content.
  const dev = repo('base\n');
  fs.writeFileSync(path.join(dev, 'a.txt'), 'one\n');
  git(dev, 'commit', '-q', '-am', 'squash (#1)');
  assert.notEqual(git(dev, 'rev-parse', 'HEAD'), git(pr, 'rev-parse', 'HEAD'));

  const result = run(dev, jh, 'check', 'app');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${tree}\n`);
});

test('a different tree is not found', () => {
  const pr = repo();
  const jh = home();
  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  const dev = repo('two\n');
  const result = run(dev, jh, 'check', 'app');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
});

test("another project's record is not used", () => {
  const pr = repo();
  const jh = home();
  assert.equal(run(pr, jh, 'record', 'other').status, 0);
  const result = run(pr, jh, 'check', 'app');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(run(pr, jh, 'check', 'other').status, 0);
});

test('an unreadable record directory gives a failure and not a skip', { skip: process.getuid && process.getuid() === 0 && 'root reads any directory' }, () => {
  const pr = repo();
  const jh = home();
  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  const dir = recordsOf(jh, 'app');
  fs.chmodSync(dir, 0o000);
  try {
    const result = run(pr, jh, 'check', 'app');
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('a record path that is not a directory, no $JENKINS_HOME, no checkout or a bad name give a failure and not a skip', () => {
  const pr = repo();
  const jh = home();
  fs.mkdirSync(path.join(jh, 'vertair-tested-trees'));
  fs.writeFileSync(recordsOf(jh, 'app'), 'not a directory');
  for (const [cwd, home_, args] of [
    [pr, jh, ['check', 'app']],
    [pr, undefined, ['check', 'app']],
    [pr, '', ['check', 'app']],
    [jh, jh, ['check', 'app']],
    [pr, jh, ['check', '../app']],
    [pr, jh, ['check']],
    [pr, jh, ['skip', 'app']],
  ]) {
    const result = run(cwd, home_, ...args);
    assert.notEqual(result.status, 0, `${args.join(' ')} in ${cwd} with JENKINS_HOME=${home_}`);
    assert.equal(result.stdout, '');
  }
});

test('record reads HEAD^{tree}, so a dirty working tree after Build does not matter', () => {
  const pr = repo();
  const jh = home();
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(path.join(pr, 'a.txt'), 'changed by the build\n');
  fs.writeFileSync(path.join(pr, 'build-output.txt'), 'untracked\n');
  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  assert.ok(fs.existsSync(path.join(recordsOf(jh, 'app'), tree)));
  assert.equal(run(repo(), jh, 'check', 'app').stdout, `${tree}\n`);
});

test('record removes records older than 30 days and keeps newer ones; check ignores an old record', () => {
  const pr = repo();
  const jh = home();
  const dir = recordsOf(jh, 'app');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'a'.repeat(40));
  const young = path.join(dir, 'b'.repeat(40));
  fs.writeFileSync(old, '');
  fs.writeFileSync(young, '');
  fs.utimesSync(old, new Date(Date.now() - 31 * DAY), new Date(Date.now() - 31 * DAY));
  fs.utimesSync(young, new Date(Date.now() - 29 * DAY), new Date(Date.now() - 29 * DAY));

  // An old record of this very tree is not a pass.
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');
  const stale = path.join(dir, tree);
  fs.writeFileSync(stale, '');
  fs.utimesSync(stale, new Date(Date.now() - 31 * DAY), new Date(Date.now() - 31 * DAY));
  assert.equal(run(pr, jh, 'check', 'app').status, 1);

  // Another project's old record is not this project's to prune.
  const otherOld = path.join(recordsOf(jh, 'other'), 'c'.repeat(40));
  fs.mkdirSync(path.dirname(otherOld), { recursive: true });
  fs.writeFileSync(otherOld, '');
  fs.utimesSync(otherOld, new Date(Date.now() - 31 * DAY), new Date(Date.now() - 31 * DAY));

  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  assert.equal(fs.existsSync(old), false, 'the 31-day-old record is removed');
  assert.equal(fs.existsSync(young), true, 'the 29-day-old record stays');
  assert.equal(fs.existsSync(stale), true, 'the record just written stays');
  assert.equal(fs.existsSync(otherOld), true, "another project's records are left alone");
  assert.equal(run(pr, jh, 'check', 'app').status, 0, 'the renewed record is a pass');
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('.')), [], 'no temporary file is left');
});

// ---- Suite names and the last passed build (REQ-04, REQ-05) -------------------

function suitesLine(jenkinsHome, project, tree) {
  const text = fs.readFileSync(path.join(recordsOf(jenkinsHome, project), tree), 'utf8');
  return text.split('\n').filter(line => line.startsWith('suites'));
}

test('(a) a record with suites a satisfies a check for a and fails one for a b', () => {
  const pr = repo();
  const jh = home();
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');
  assert.equal(run(pr, jh, 'record', 'app', 'a').status, 0);
  assert.deepEqual(suitesLine(jh, 'app', tree), ['suites a']);

  const one = run(pr, jh, 'check', 'app', 'a');
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout, `${tree}\n`);

  const two = run(pr, jh, 'check', 'app', 'a', 'b');
  assert.equal(two.status, 1);
  assert.equal(two.stdout, '');
  assert.equal(run(pr, jh, 'check', 'app', 'b').status, 1);
});

test('(b) two records of the same tree, with a and then b, leave suites a b', () => {
  const pr = repo();
  const jh = home();
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');
  assert.equal(run(pr, jh, 'record', 'app', 'a').status, 0);
  // The same tree from another commit.
  const dev = repo('base\n');
  fs.writeFileSync(path.join(dev, 'a.txt'), 'one\n');
  git(dev, 'commit', '-q', '-am', 'squash (#1)');
  assert.equal(run(dev, jh, 'record', 'app', 'b', 'a').status, 0);
  assert.deepEqual(suitesLine(jh, 'app', tree), ['suites a b']);
  assert.equal(run(pr, jh, 'check', 'app', 'a', 'b').status, 0);

  // A record without names keeps the names of the same tree.
  assert.equal(run(pr, jh, 'record', 'app').status, 0);
  assert.deepEqual(suitesLine(jh, 'app', tree), ['suites a b']);

  // Another tree starts with its own names.
  const other = repo('two\n');
  const otherTree = git(other, 'rev-parse', 'HEAD^{tree}');
  assert.equal(run(other, jh, 'record', 'app', 'c').status, 0);
  assert.deepEqual(suitesLine(jh, 'app', otherTree), ['suites c']);
});

test('(c) a record without a suites line fails every check with names and passes one without', () => {
  const pr = repo();
  const jh = home();
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');
  // A record as written before the upgrade.
  const dir = recordsOf(jh, 'app');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, tree),
    `tree ${tree}\ncommit ${git(pr, 'rev-parse', 'HEAD')}\nrecorded 2027-01-01T00:00:00Z\n`);

  for (const names of [['a'], ['a', 'b']]) {
    const result = run(pr, jh, 'check', 'app', ...names);
    assert.equal(result.status, 1, names.join(' '));
    assert.equal(result.stdout, '');
  }
  const plain = run(pr, jh, 'check', 'app');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `${tree}\n`);

  // Written today without names, the same holds.
  const fresh_ = home();
  assert.equal(run(pr, fresh_, 'record', 'app').status, 0);
  assert.deepEqual(suitesLine(fresh_, 'app', tree), []);
  assert.equal(run(pr, fresh_, 'check', 'app', 'a').status, 1);
  assert.equal(run(pr, fresh_, 'check', 'app').status, 0);
});

test('(d) passed then last-passed gives the commit; none exits 1; a branch with / is stored and read back', () => {
  const jh = home();
  const cwd = fresh('not-a-checkout');
  fs.mkdirSync(cwd);
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);

  const none = run(cwd, jh, 'last-passed', 'app', 'dev');
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '');

  assert.equal(run(cwd, jh, 'passed', 'app', 'dev', first).status, 0);
  assert.equal(fs.readFileSync(path.join(recordsOf(jh, 'app'), 'passed-dev'), 'utf8'), `${first}\n`);
  let got = run(cwd, jh, 'last-passed', 'app', 'dev');
  assert.equal(got.status, 0, got.stderr);
  assert.equal(got.stdout, `${first}\n`);

  // A later pass replaces it.
  assert.equal(run(cwd, jh, 'passed', 'app', 'dev', second).status, 0);
  assert.equal(run(cwd, jh, 'last-passed', 'app', 'dev').stdout, `${second}\n`);

  // Another branch or project has its own file.
  assert.equal(run(cwd, jh, 'last-passed', 'app', 'beta').status, 1);
  assert.equal(run(cwd, jh, 'last-passed', 'other', 'dev').status, 1);

  assert.equal(run(cwd, jh, 'passed', 'app', 'lane/one', first).status, 0);
  assert.ok(fs.existsSync(path.join(recordsOf(jh, 'app'), 'passed-lane%2Fone')));
  got = run(cwd, jh, 'last-passed', 'app', 'lane/one');
  assert.equal(got.status, 0, got.stderr);
  assert.equal(got.stdout, `${first}\n`);

  // A bad commit or a missing argument writes nothing.
  for (const args of [['passed', 'app', 'dev', 'not-a-commit'], ['passed', 'app', 'dev'], ['last-passed', 'app']]) {
    const result = run(cwd, jh, ...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.equal(run(cwd, jh, 'last-passed', 'app', 'dev').stdout, `${second}\n`);
});

test('(e) show prints the record as stored, and exits 1 for a tree without one', () => {
  const pr = repo();
  const jh = home();
  const tree = git(pr, 'rev-parse', 'HEAD^{tree}');

  const before = run(pr, jh, 'show', 'app');
  assert.equal(before.status, 1);
  assert.equal(before.stdout, '');

  assert.equal(run(pr, jh, 'record', 'app', 'a', 'b').status, 0);
  const shown = run(pr, jh, 'show', 'app');
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, fs.readFileSync(path.join(recordsOf(jh, 'app'), tree), 'utf8'));
  const lines = shown.stdout.split('\n');
  assert.equal(lines[0], `tree ${tree}`);
  assert.equal(lines[1], `commit ${git(pr, 'rev-parse', 'HEAD')}`);
  assert.match(lines[2], /^recorded \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(lines[3], 'suites a b');

  const other = run(repo('two\n'), jh, 'show', 'app');
  assert.equal(other.status, 1);
  assert.equal(other.stdout, '');
});

test('a record or a passed build that cannot be written is a failure and never reported as recorded', { skip: process.getuid && process.getuid() === 0 && 'root writes into any directory' }, () => {
  const cwd = repo();
  const jenkinsHome = home();
  const records = path.join(jenkinsHome, 'vertair-tested-trees');
  fs.mkdirSync(records, { recursive: true });
  fs.chmodSync(records, 0o555);
  const commit = git(cwd, 'rev-parse', 'HEAD').trim();
  for (const args of [['record', 'demo'], ['record', 'demo', 'a'], ['passed', 'demo', 'dev', commit]]) {
    const r = run(cwd, jenkinsHome, ...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.doesNotMatch(r.stderr, /recorded/);
  }
  fs.chmodSync(records, 0o755);
});

test('(f) a passed-<branch> file older than 30 days is deleted with the old records, and is not read', () => {
  const pr = repo();
  const jh = home();
  const dir = recordsOf(jh, 'app');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'passed-dev');
  const young = path.join(dir, 'passed-beta');
  fs.writeFileSync(old, `${'a'.repeat(40)}\n`);
  fs.writeFileSync(young, `${'b'.repeat(40)}\n`);
  fs.utimesSync(old, new Date(Date.now() - 31 * DAY), new Date(Date.now() - 31 * DAY));
  fs.utimesSync(young, new Date(Date.now() - 29 * DAY), new Date(Date.now() - 29 * DAY));

  assert.equal(run(pr, jh, 'last-passed', 'app', 'dev').status, 1, 'an old file is not a last passed build');
  assert.equal(run(pr, jh, 'last-passed', 'app', 'beta').stdout, `${'b'.repeat(40)}\n`);

  assert.equal(run(pr, jh, 'record', 'app', 'a').status, 0);
  assert.equal(fs.existsSync(old), false, 'the 31-day-old passed-dev is removed');
  assert.equal(fs.existsSync(young), true, 'the 29-day-old passed-beta stays');
});

// ---- The Jenkinsfiles -----------------------------------------------------------

function stageText(name, source) {
  const at = source.indexOf(`stage('${name}')`);
  assert.notEqual(at, -1, `stage ${name} exists`);
  const next = source.indexOf("\n    stage('", at);
  return source.slice(at, next === -1 ? source.indexOf('\n  post {', at) : next);
}

function shellOf(stage) {
  const open = stage.indexOf("'''");
  const end = stage.indexOf("'''", open + 3);
  assert.ok(open !== -1 && end !== -1, "the stage has a ''' shell step");
  return stage.slice(open + 3, end).replace(/\\\\/g, '\\');
}

// The block of Resolve that asks for a tested tree.
function checkBlock(source) {
  const resolve = stageText('Resolve', source);
  const at = resolve.indexOf('if (env.CHANGE_ID == null && env.BRANCH_NAME ==~ /dev|beta|prod/)');
  assert.notEqual(at, -1, 'Resolve asks only on a build of dev, beta or prod with no CHANGE_ID');
  return resolve.slice(at, resolve.indexOf('// Resolve is over:', at));
}

function withoutComments(text) {
  return text.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
}

// Runs a shell step as Jenkins does, with the scripts directory repointed.
function runStep(shell, cwd, jenkinsHome, scriptsDir) {
  const body = shell.split('/opt/vertair/jenkins/scripts').join(scriptsDir);
  return spawnSync('sh', ['-xe', '-c', body], {
    cwd, encoding: 'utf8',
    env: { ...GIT_ENV, JENKINS_HOME: jenkinsHome, PROJECT_NAME: 'app' },
  });
}

test('root: only a topic branch without a pull request counts as one', () => {
  const source = withoutComments(FILES.root);
  const setters = [...source.matchAll(/env\.TOPIC_BRANCH\s*=(?!=)/g)].map(m => m.index);
  assert.equal(setters.length, 1, 'TOPIC_BRANCH is set once');
  assert.ok(source.lastIndexOf("env.PIPELINE_KIND = 'other'", setters[0]) > source.lastIndexOf("env.PIPELINE_KIND = 'pr'", setters[0]),
    'it is set on a build that is neither a pull request nor dev');
  const condition = source.slice(0, setters[0]).match(/if \(env\.BRANCH_NAME ==~ \/(.*)\/\) \{\s*$/);
  assert.ok(condition, 'the branch name decides');
  const topic = new RegExp(`^(?:${condition[1]})$`);   // ==~ matches the whole name
  for (const name of ['feat/tl-t6b', 'feature/a', 'fix/a', 'bugfix/a/b', 'chore/a', 'docs/a', 'test/a']) assert.match(name, topic);
  for (const name of ['dev', 'beta', 'prod', 'release/v10.11', 'rc-v10.11', 'features']) assert.doesNotMatch(name, topic);
});

for (const [file, source] of Object.entries(FILES)) {
  test(`${file}: Install, Test and Build run on every pull request build and skip only on a tested tree`, () => {
    for (const name of STAGES) {
      const stage = withoutComments(stageText(name, source));
      const when = stage.match(/^\s*when \{.*\}\s*$/m);
      assert.ok(when, `${file}: ${name} has a when condition`);
      assert.equal(when[0].trim(), RUN_WHEN[file], `${file}: ${name} runs when CHANGE_ID is set or no tested tree was found`);
    }
    // TESTED_TREE is set in one place only, the stage that asks.
    const setters = [...source.matchAll(/env\.TESTED_TREE\s*=(?!=)/g)].map(m => m.index);
    assert.equal(setters.length, 1, `${file}: TESTED_TREE is set once`);
    const block = source.indexOf(checkBlock(source));
    assert.ok(block < setters[0] && setters[0] < block + checkBlock(source).length,
      `${file}: TESTED_TREE is set inside the check in Resolve`);
  });

  test(`${file}: only a build of dev, beta or prod checks, once, before Install, and a pull request build never does`, () => {
    const stage = withoutComments(checkBlock(source));
    assert.equal(source.split('/opt/vertair/jenkins/scripts/tested-tree.sh check').length - 1, 1, `${file}: check is called once`);
    assert.ok(stage.includes('tested-tree.sh check'));
    assert.match(stage, /timeout -k \d+ \d+ \/opt\/vertair\/jenkins\/scripts\/tested-tree\.sh check "\$PROJECT_NAME"/);
    assert.doesNotMatch(stage, /CURRENT_STAGE|error\(|timeout\(/, `${file}: the check cannot fail the build`);
    const at = source.indexOf('/opt/vertair/jenkins/scripts/tested-tree.sh check');
    assert.ok(at < source.indexOf("env.PLATFORM_STAGE_DONE = 'Resolve'") && at < source.indexOf("stage('Install')"),
      `${file}: the check is part of Resolve, before Install`);
  });

  test(`${file}: only a pull request build records, after Build and before the merge is queued`, () => {
    const stage = withoutComments(stageText('Record the tested tree', source));
    assert.match(stage, /when \{ expression \{ env\.CHANGE_ID != null \} \}/);
    assert.equal(source.split('/opt/vertair/jenkins/scripts/tested-tree.sh record').length - 1, 1, `${file}: record is called once`);
    assert.match(stage, /timeout -k \d+ \d+ \/opt\/vertair\/jenkins\/scripts\/tested-tree\.sh record "\$PROJECT_NAME" \\\\\n\s*\|\| echo "WARN:/);
    const at = source.indexOf("stage('Record the tested tree')");
    assert.ok(source.indexOf("stage('Build')") < at && at < source.indexOf("stage('Queue merge to dev')"));
  });

  test(`${file}: the check step prints a tree only when the script succeeds, and never fails`, () => {
    const shell = shellOf(checkBlock(source));
    const pr = repo();
    const jh = home();
    const tree = git(pr, 'rev-parse', 'HEAD^{tree}');

    const empty = fresh('old-image-scripts');
    fs.mkdirSync(empty);
    let result = runStep(shell, pr, jh, empty);
    assert.equal(result.status, 0, 'a missing script does not fail the build');
    assert.equal(result.stdout.trim(), '', 'a missing script gives no tree, so the stages run');

    result = runStep(shell, pr, jh, SCRIPTS_DIR);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), '', 'an unrecorded tree gives no tree');

    assert.equal(runStep(shellOf(stageText('Record the tested tree', source)), pr, jh, SCRIPTS_DIR).status, 0);
    result = runStep(shell, repo(), jh, SCRIPTS_DIR);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), tree, 'a recorded tree is printed');
  });

  test(`${file}: the record step never fails a pull request build`, () => {
    const shell = shellOf(stageText('Record the tested tree', source));
    const empty = fresh('old-image-scripts');
    fs.mkdirSync(empty);
    const result = runStep(shell, repo(), home(), empty);
    assert.equal(result.status, 0, 'a missing script is a warning');
    assert.match(result.stderr, /WARN: the tested tree was not recorded/);
    const noHome = runStep(shell, repo(), '', SCRIPTS_DIR);
    assert.equal(noHome.status, 0, 'a failing script is a warning');
  });
}

test('the check and the record read the same in both files', () => {
  assert.equal(withoutComments(checkBlock(FILES.root)), withoutComments(checkBlock(FILES.template)), 'the check in Resolve');
  assert.equal(withoutComments(stageText('Record the tested tree', FILES.root)),
    withoutComments(stageText('Record the tested tree', FILES.template)), 'Record the tested tree');
});

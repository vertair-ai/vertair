'use strict';

/**
 * Assure §7.13, the join block of the build files (REQ-15, with the build
 * file's parts of REQ-02, REQ-04, REQ-05, REQ-07, REQ-09, REQ-10 and REQ-14).
 *
 * Each part of the block stands between `// BEGIN declared suites` and
 * `// END declared suites` in Jenkinsfile and setup/Jenkinsfile.template
 * (source-pipeline-parity.test.js shows that the parts are the same). Here the
 * parts run:
 *
 *  - their Groovy is turned into JavaScript by a few rewrites (named arguments
 *    become one object, a trailing closure becomes an arrow function, a GString
 *    becomes a template string, `==~` a whole-string match) and evaluated with
 *    stand-ins for the pipeline steps;
 *  - the stand-in `sh` runs each shell step for real, under `sh -xe` as
 *    Jenkins does, with /opt/vertair/jenkins/scripts repointed to a folder
 *    whose test-suites.js and tested-tree.sh record their calls and answer
 *    with the exit codes a test gives them.
 *
 * What cannot be shown without Jenkins: that Jenkins runs these steps as
 * written. The Vertair Manager reads the logs of real builds for that.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const FILES = {
  root: fs.readFileSync(path.join(ROOT, 'Jenkinsfile'), 'utf8'),
  template: fs.readFileSync(path.join(ROOT, 'setup', 'Jenkinsfile.template'), 'utf8'),
};
const SCRIPTS = '/opt/vertair/jenkins/scripts';

// The stage lists of commit 8196f72, before the join block.
const STAGES_8196F72 = {
  root: ['Resolve', 'Delete merged branches', 'Report a late push', 'Install', 'Test', 'Build',
    'Record the tested tree', 'Queue merge to dev', 'Record the merged commit', 'Publish the beta deployment'],
  template: ['Resolve', 'Delete merged branches', 'Report a late push', 'Install', 'Test', 'Build',
    'Record the tested tree', 'Queue merge to dev', 'Promote to beta and deploy', 'Publish the beta deployment'],
};

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `join-block-${name}-`));
  dirs.push(dir);
  return dir;
}

// ---- Reading the block -----------------------------------------------------------

// The parts of the block, in the file's order: the text between each BEGIN line
// and its END line.
function parts(source) {
  const found = [];
  const re = /^[ \t]*(?:\/\/|#) BEGIN declared suites\n([\s\S]*?)^[ \t]*(?:\/\/|#) END declared suites$/gm;
  for (let m; (m = re.exec(source));) found.push({ at: m.index, text: m[1] });
  return found;
}

function stageText(name, source) {
  const at = source.indexOf(`stage('${name}')`);
  assert.notEqual(at, -1, `stage ${name} exists`);
  const next = source.indexOf("\n    stage('", at);
  return source.slice(at, next === -1 ? source.indexOf('\n  post {', at) : next);
}

// The one part of the block inside the named stage that contains `marker`.
function partIn(stage, marker, source) {
  const found = parts(stageText(stage, source)).filter(p => p.text.includes(marker));
  assert.equal(found.length, 1, `one part of the block in ${stage} contains ${marker}`);
  return found[0].text;
}

// The part of the block in the pipeline's own `post`, before `failure {`.
function pipelinePostPart(source) {
  const post = source.slice(source.indexOf('\n  post {'));
  const found = parts(post).filter(p => p.text.includes('always {'));
  assert.equal(found.length, 1, 'the pipeline post holds one part of the block with always');
  return found[0].text;
}

const withoutComments = text => text.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

// The body of a `name { ... }` block, the first one in `text`.
function bodyOf(name, text) {
  const at = text.indexOf(`${name} {`);
  assert.notEqual(at, -1, `${name} { exists`);
  const open = text.indexOf('{', at);
  return text.slice(open + 1, closing(text, open, '{}'));
}

// ---- Groovy, run as JavaScript ---------------------------------------------------

// The index of the bracket that closes the one at `open`. Brackets inside a
// string literal, such as a shell's `case 0)`, do not count.
function closing(text, open, [o, c]) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (`'"`.includes(text[i]) && text[i] !== o) {
      const quote = text[i];
      for (i++; i < text.length && text[i] !== quote; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return i;
  }
  throw new Error(`unbalanced ${o}${c} at ${open}`);
}

function toJavaScript(groovy) {
  let s = withoutComments(groovy);
  // A GString with a value in it.
  s = s.replace(/"([^"\n]*\$\{[^"\n]*)"/g, '`$1`');
  // A ''' string: Groovy un-escapes `\\`, and the shell gets the rest as written.
  s = s.replace(/'''([\s\S]*?)'''/g, (m, body) => JSON.stringify(body.replace(/\\\\/g, '\\')));
  // `sh '...'` and `sh "..."` without brackets.
  s = s.replace(/\b(sh|echo) ('[^'\n]*'|"(?:[^"\\\n]|\\.)*"|`[^`\n]*`)/g, '$1($2)');
  // `archiveArtifacts a: b, c: d` without brackets.
  s = s.replace(/\barchiveArtifacts (\w+: [^\n]*)/g, 'archiveArtifacts({$1})');
  // `a ==~ /re/` matches the whole string.
  s = s.replace(/([\w.]+) ==~ \/(.*?)\/(?=\))/g, '/^(?:$2)$/.test($1)');
  s = s.replace(/\bdef /g, 'let ');
  // Named arguments become one object.
  for (let m, re = /\b\w+\((?=\w+: )/g; (m = re.exec(s));) {
    const open = m.index + m[0].length - 1;
    const close = closing(s, open, '()');
    s = `${s.slice(0, open + 1)}{${s.slice(open + 1, close)}}${s.slice(close)}`;
  }
  // A trailing closure becomes the call's last argument.
  s = s.replace(/\b(timeout|waitUntil|script)(\(\{[^\n]*\}\))? \{/g,
    (m, name, args) => `${name}(${args ? `${args.slice(1, -1)}, ` : ''}() => \u0001{`);
  for (let at; (at = s.indexOf('\u0001')) !== -1;) {
    const close = closing(s, at + 1, '{}');
    s = `${s.slice(0, at)}${s.slice(at + 1, close)}})${s.slice(close + 1)}`;
  }
  return s;
}

// The stand-in scripts folder. test-suites.js answers each command with the
// code `answers[command]` gives (a list is used up in turn; an object can also
// write files and print), and tested-tree.sh prints `tree` for `check` when
// `checked` is true. Both log their arguments.
function scriptsDir(answers, { checked = false, tree = 'a'.repeat(40) } = {}) {
  const dir = tempDir('scripts');
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  fs.writeFileSync(path.join(dir, 'test-suites.js'), `
const fs = require('fs');
const path = require('path');
const [command, ...rest] = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'calls'), ['test-suites.js', command, ...rest].join(' ') + '\\n');
const file = path.join(__dirname, 'answers.json');
const answers = JSON.parse(fs.readFileSync(file, 'utf8'));
let answer = answers[command] === undefined ? 0 : answers[command];
if (Array.isArray(answer)) { answer = answers[command].shift(); fs.writeFileSync(file, JSON.stringify(answers)); }
if (typeof answer === 'object') {
  for (const [name, text] of Object.entries(answer.files || {})) {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
  }
  if (answer.stdout) process.stdout.write(answer.stdout);
  answer = answer.code;
}
process.exit(answer);
`);
  fs.writeFileSync(path.join(dir, 'tested-tree.sh'), `#!/bin/sh
echo "tested-tree.sh $*" >> "${dir}/calls"
if [ "$1" = check ] && [ -n "${checked ? '1' : ''}" ]; then echo ${tree}; fi
exit 0
`, { mode: 0o755 });
  return dir;
}

const callsOf = dir => (fs.existsSync(path.join(dir, 'calls'))
  ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) : []);

// Runs one part of the block's Groovy in a workspace and gives back what the
// steps saw.
function runGroovy(groovy, { env = {}, scripts, workspace } = {}) {
  const cwd = workspace || tempDir('ws');
  const seen = { timeouts: [], own: [], echo: [], waits: 0, steps: [] };
  const limits = [];
  const sh = arg => {
    const opts = typeof arg === 'string' ? { script: arg } : arg;
    const script = opts.script.split(SCRIPTS).join(scripts);
    const result = spawnSync('sh', ['-xe', '-c', script], {
      cwd, encoding: 'utf8',
      env: { PATH: process.env.PATH, PROJECT_NAME: 'app', BUILD_TAG: 'jenkins-app-dev-7', ...env },
    });
    seen.steps.push({ script: opts.script, status: result.status, limits: [...limits], stderr: result.stderr });
    if (opts.returnStatus) return result.status;
    if (result.status !== 0) throw new Error(`script returned exit code ${result.status}\n${result.stderr}`);
    return opts.returnStdout ? result.stdout : undefined;
  };
  const steps = {
    env,
    sh,
    echo: text => seen.echo.push(text),
    error: text => { throw new Error(`error: ${text}`); },
    fileExists: file => fs.existsSync(path.join(cwd, file)),
    readFile: file => fs.readFileSync(path.join(cwd, file), 'utf8'),
    timeout: (opts, body) => {
      seen.timeouts.push(opts);
      limits.push(opts.time);
      try { return body(); } finally { limits.pop(); }
    },
    waitUntil: body => {
      for (let i = 0; i < 10; i++) { if (body()) return; seen.waits++; }
      throw new Error('waitUntil never ended');
    },
    script: body => body(),
    archiveArtifacts: opts => { seen.archived = opts; },
    currentBuild: {},
    Integer: { parseInt: text => { assert.match(text, /^\d+$/, 'limit prints whole minutes'); return Number(text); } },
    ownTests: () => { seen.own.push([...limits]); },
  };
  let error = null;
  try {
    new Function(...Object.keys(steps), toJavaScript(groovy))(...Object.values(steps));
  } catch (e) {
    error = e;
  }
  return { error, seen, currentBuild: steps.currentBuild, cwd };
}

for (const [file, source] of Object.entries(FILES)) {
  const testPart = partIn('Test', 'test-suites.js plan', source);
  const resolvePart = partIn('Resolve', 'tested-tree.sh check', source);

  // ---- (d) A project without a declaration runs exactly as today -----------------

  test(`${file}: the stage list is the one of commit 8196f72`, () => {
    const stages = [...source.matchAll(/^ {4}stage\('([^']+)'\)/gm)].map(m => m[1]);
    assert.deepEqual(stages, STAGES_8196F72[file]);
  });

  test(`${file}: with no declaration (plan exits 10) Test runs its own body under 20 minutes, and nothing else`, () => {
    const scripts = scriptsDir({ plan: 10 });
    const { error, seen, currentBuild } = runGroovy(testPart, { scripts });
    assert.equal(error, null);
    assert.deepEqual(seen.own, [[20]], 'the own body runs once, inside timeout(time: 20)');
    assert.deepEqual(seen.timeouts, [{ time: 20, unit: 'MINUTES' }]);
    assert.deepEqual(callsOf(scripts), ['test-suites.js plan --project app'], 'no lock, no limit, no run');
    assert.equal(seen.waits, 0);
    assert.equal(currentBuild.description, undefined);
  });

  test(`${file}: the own body is the Test body of commit 8196f72, kept outside the block`, () => {
    const stage = stageText('Test', source);
    const own = stage.slice(stage.indexOf('def ownTests = {'), parts(stage)[0].at);
    if (file === 'root') {
      for (const command of ["git ls-files -z '*.js' '*.mjs' '*.cjs' > .js-files", "sh 'cd jenkins && npm test'",
        "sh 'cd setup/graphs/engine && npm test'"]) {
        assert.ok(own.includes(command), `the own body runs ${command}`);
      }
    } else {
      assert.ok(own.includes("echo 'TODO: run tests'"), "the template's own body is its placeholder");
    }
    assert.doesNotMatch(own, /test-suites\.js/);
  });

  test(`${file}: with no declaration the record check and the record get no suite names`, () => {
    const scripts = scriptsDir({ scope: 10 }, { checked: true });
    const env = { BRANCH_NAME: 'dev' };
    assert.equal(runGroovy(resolvePart, { env, scripts }).error, null);
    assert.deepEqual(callsOf(scripts), ['test-suites.js scope --project app', 'tested-tree.sh check app']);
    assert.equal(env.TESTED_TREE, 'a'.repeat(40), 'a recorded tree skips the stages, as today');

    const recordScripts = scriptsDir({});
    const record = partIn('Record the tested tree', 'tested-tree.sh record', source);
    assert.equal(runGroovy(record, { env: { CHANGE_ID: '7' }, scripts: recordScripts }).error, null);
    assert.deepEqual(callsOf(recordScripts), ['tested-tree.sh record app']);
  });

  // ---- (e) REQ-02: an invalid declaration fails Test, never Resolve ---------------

  test(`${file}: plan's exit 2, or another code that is not 0, fails Test and leaves no infrastructure file`, () => {
    for (const code of [2, 1, 64, 70]) {
      const scripts = scriptsDir({ plan: code });
      const { error, seen, cwd } = runGroovy(testPart, { scripts });
      assert.ok(error, `plan exit ${code} fails the stage`);
      assert.deepEqual(callsOf(scripts), ['test-suites.js plan --project app']);
      assert.deepEqual(seen.own, [], 'the own body does not run');
      assert.equal(fs.existsSync(path.join(cwd, 'test-evidence', 'infrastructure')), false);
    }
  });

  test(`${file}: a scope failure in Resolve runs the stages and never fails Resolve`, () => {
    for (const code of [2, 1, 70]) {
      const scripts = scriptsDir({ scope: code }, { checked: true });
      const env = { BRANCH_NAME: 'dev' };
      const { error, seen } = runGroovy(resolvePart, { env, scripts });
      assert.equal(error, null, `scope exit ${code} does not fail Resolve`);
      assert.equal(env.TESTED_TREE, undefined, 'the stages run');
      assert.deepEqual(callsOf(scripts), ['test-suites.js scope --project app'], 'the record is not checked');
      assert.equal(seen.steps[0].status, 0, 'the shell step itself succeeds');
    }
    // A runner that is missing altogether is a scope failure too.
    const env = { BRANCH_NAME: 'dev' };
    assert.equal(runGroovy(resolvePart, { env, scripts: tempDir('empty') }).error, null);
    assert.equal(env.TESTED_TREE, undefined);
    assert.doesNotMatch(withoutComments(resolvePart), /error\(/, 'nothing in the check fails Resolve');
  });

  test(`${file}: a declared project checks the record with the names of scope.txt, and skips only once skipped succeeds`, () => {
    const scope = { code: 0, files: { '.vertair-test-run/scope.txt': 'api web' } };
    for (const [skipped, skips] of [[0, true], [1, false]]) {
      const scripts = scriptsDir({ scope, skipped }, { checked: true });
      const env = { BRANCH_NAME: 'beta' };
      assert.equal(runGroovy(resolvePart, { env, scripts }).error, null);
      assert.deepEqual(callsOf(scripts), ['test-suites.js scope --project app', 'tested-tree.sh check app api web',
        'test-suites.js skipped --project app']);
      assert.equal(env.TESTED_TREE, skips ? 'a'.repeat(40) : undefined);
    }
    // A check that fails runs the stages and never calls skipped.
    const scripts = scriptsDir({ scope }, { checked: false });
    const env = { BRANCH_NAME: 'dev' };
    assert.equal(runGroovy(resolvePart, { env, scripts }).error, null);
    assert.deepEqual(callsOf(scripts), ['test-suites.js scope --project app', 'tested-tree.sh check app api web']);
    assert.equal(env.TESTED_TREE, undefined);
  });

  test(`${file}: a pull-request build, or another branch, checks nothing; reset runs first in every build`, () => {
    for (const env of [{ CHANGE_ID: '7', BRANCH_NAME: 'PR-7' }, { BRANCH_NAME: 'feat/a' }, { BRANCH_NAME: 'dev' }]) {
      const reset = scriptsDir({});
      assert.equal(runGroovy(partIn('Resolve', 'test-suites.js reset', source), { env, scripts: reset }).error, null);
      assert.deepEqual(callsOf(reset), ['test-suites.js reset']);
      if (env.BRANCH_NAME === 'dev') continue;
      const scripts = scriptsDir({}, { checked: true });
      assert.equal(runGroovy(resolvePart, { env, scripts }).error, null);
      assert.deepEqual(callsOf(scripts), []);
    }
    const resolve = stageText('Resolve', source);
    assert.ok(resolve.indexOf('test-suites.js reset') < resolve.indexOf('test-suites.js scope'), 'reset comes first');
    assert.ok(resolve.indexOf('test-suites.js reset') < resolve.indexOf('env.PIPELINE_KIND'), 'before anything else of Resolve');
  });

  // ---- (f) The lock, the limit, the archive and the passed commit ----------------

  test(`${file}: a declared run waits for the lock while it answers 1, then runs under limit's minutes`, () => {
    const scripts = scriptsDir({
      plan: 0, lock: [1, 1, 0], limit: { code: 0, stdout: '37\n' },
      run: { code: 0, files: { '.vertair-test-run/description.txt': 'Tests passed on the second attempt: api\n' } },
    });
    const { error, seen, currentBuild } = runGroovy(testPart, { scripts });
    assert.equal(error, null);
    assert.equal(seen.waits, 2, 'waits at 1, twice');
    assert.deepEqual(callsOf(scripts), ['test-suites.js plan --project app', 'test-suites.js lock',
      'test-suites.js lock', 'test-suites.js lock', 'test-suites.js limit', 'test-suites.js run']);
    assert.deepEqual(seen.timeouts, [{ time: 37, unit: 'MINUTES' }], "the stage's limit is limit's minutes");
    const run = seen.steps.find(s => s.script.includes('test-suites.js run'));
    assert.deepEqual(run.limits, [37], 'run is inside the timeout');
    for (const step of seen.steps.filter(s => !s.script.includes('test-suites.js run'))) {
      assert.deepEqual(step.limits, [], 'the wait for the lock is outside the limit');
    }
    assert.deepEqual(seen.own, [], 'the own body does not run');
    assert.equal(currentBuild.description, 'Tests passed on the second attempt: api');
  });

  test(`${file}: the lock's wait ends at 0, and a code other than 0 or 1 fails the stage`, () => {
    let scripts = scriptsDir({ plan: 0, lock: 0, limit: { code: 0, stdout: '20\n' } });
    let result = runGroovy(testPart, { scripts });
    assert.equal(result.error, null);
    assert.equal(result.seen.waits, 0);
    assert.equal(result.currentBuild.description, undefined, 'no description file, no description');

    scripts = scriptsDir({ plan: 0, lock: [1, 2] });
    result = runGroovy(testPart, { scripts });
    assert.ok(result.error, 'lock exit 2 fails the stage');
    assert.deepEqual(callsOf(scripts), ['test-suites.js plan --project app', 'test-suites.js lock', 'test-suites.js lock'],
      'nothing runs after a failed lock');
  });

  test(`${file}: a run that fails fails the stage`, () => {
    for (const code of [1, 3]) {
      const scripts = scriptsDir({ plan: 0, limit: { code: 0, stdout: '15\n' }, run: code });
      assert.ok(runGroovy(testPart, { scripts }).error, `run exit ${code} fails the stage`);
    }
  });

  test(`${file}: the Test stage's post always cleans the run by BUILD_TAG, then releases the lock, and never fails`, () => {
    const post = partIn('Test', 'test-suites.js clean', source);
    const always = bodyOf('always', bodyOf('post', post));
    for (const code of [0, 1, 70]) {
      const scripts = scriptsDir({ clean: code, unlock: code });
      assert.equal(runGroovy(always, { scripts }).error, null);
      assert.deepEqual(callsOf(scripts), ['test-suites.js clean jenkins-app-dev-7', 'test-suites.js unlock']);
    }
  });

  test(`${file}: the pipeline's post archives test-evidence, allowing an empty folder, and records a passed branch build only`, () => {
    const post = pipelinePostPart(source);
    const always = bodyOf('always', post);
    let run = runGroovy(always, { env: { CURRENT_STAGE: 'Test' }, scripts: scriptsDir({}) });
    assert.equal(run.error, null);
    assert.deepEqual(run.seen.archived, { artifacts: 'test-evidence/**', allowEmptyArchive: true });
    run = runGroovy(always, { env: {}, scripts: scriptsDir({}) });
    assert.equal(run.seen.archived, undefined, 'a build that reached no stage holds no workspace to archive');

    const workspace = tempDir('git');
    const git = (...args) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' }).stdout.trim();
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
    const head = git('rev-parse', 'HEAD');
    const success = bodyOf('success', post);
    for (const [env, calls] of [
      [{ BRANCH_NAME: 'dev' }, [`tested-tree.sh passed app dev ${head}`]],
      [{ BRANCH_NAME: 'PR-7', CHANGE_ID: '7' }, []],
    ]) {
      const scripts = scriptsDir({});
      assert.equal(runGroovy(success, { env, scripts, workspace }).error, null);
      assert.deepEqual(callsOf(scripts), calls);
    }
    // The archive and the record stand in the pipeline's post, not in failure.
    const pipelinePost = source.slice(source.indexOf('\n  post {'));
    assert.ok(pipelinePost.indexOf(post) < pipelinePost.indexOf('\n    failure {'));
  });

  test(`${file}: Record the tested tree keeps its condition and passes the names of passed-suites.txt`, () => {
    assert.match(stageText('Record the tested tree', source), /when \{ expression \{ env\.CHANGE_ID != null \} \}/);
    const record = partIn('Record the tested tree', 'tested-tree.sh record', source);
    const workspace = tempDir('rec');
    fs.mkdirSync(path.join(workspace, '.vertair-test-run'));
    fs.writeFileSync(path.join(workspace, '.vertair-test-run', 'passed-suites.txt'), 'api web');
    const scripts = scriptsDir({});
    assert.equal(runGroovy(record, { env: { CHANGE_ID: '7' }, scripts, workspace }).error, null);
    assert.deepEqual(callsOf(scripts), ['tested-tree.sh record app api web']);
  });
}

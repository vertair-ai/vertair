'use strict';

// The temporary folder of a PM Agents session: one for each session, named by
// its process id and start time, and removed once that process has ended
// (services/pm-agents/session, `session --sweep` from setup/runtime/turn.ts).
//
// Run through the script itself, as this test's own user, with the session
// root and the harness's credential directory pointed at a temporary
// directory. No Redis and no container: that the session runs as its agent's
// user, and that another agent cannot read its folder, is the container's
// check (services/core/tests/test_pm_agents_container.py and the live run).
//
//   node --test services/pm-agents/session.test.js

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SESSION = path.join(__dirname, 'session');
const PROJECT = 'session-test';
const USER = os.userInfo().username;
const FOLDER = /^[0-9]+\.[0-9]+$/;

// Waits, in the command, until the file $GO exists.
const WAIT = 'while [ ! -e "$GO" ]; do sleep 0.05; done';

// Every session a test started, ended however the test went.
const children = new Set();
after(() => { for (const child of children) child.kill('SIGKILL'); });

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-session-'));
  t.after(() => {
    try { fs.writeFileSync(path.join(root, 'go'), ''); } catch { /* gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const harness = path.join(root, 'harness');
  const commons = path.join(root, 'commons');
  fs.mkdirSync(harness);
  fs.mkdirSync(path.join(commons, 'tools'), { recursive: true });
  const go = path.join(root, 'go');
  const env = {
    PATH: process.env.PATH,
    PM_AGENTS_SESSION_ROOT: path.join(root, 'sessions'),
    PM_AGENTS_HARNESS_DIR: harness,
    PROJECT_NAME: PROJECT,
    VERTAIR_COMMONS_DIR: commons,
    GO: go,
  };
  const dir = path.join(root, 'sessions', USER, PROJECT);
  return { root, env, go, dir, tmp: path.join(dir, 'tmp') };
}

const run = (env, args) => spawnSync(SESSION, args, { env, encoding: 'utf8', timeout: 20000 });

// A session that runs until it is ended, with its output gathered.
function start(env, args) {
  const child = spawn(SESSION, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.on('close', () => children.delete(child));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { child, done, out: () => stdout };
}

async function until(check, what) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

const startTime = pid => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19];
const folders = tmp => (fs.existsSync(tmp) ? fs.readdirSync(tmp).filter(n => FOLDER.test(n)).sort() : []);
// Whether the process has exec'd the command: before, the script's own
// command line holds the command's name as an argument.
const runsCommand = (pid, name) => {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] === name; } catch { return false; }
};

test('(a) two sessions at the same time each read back their own block.md', async t => {
  const { env, go, tmp } = setup(t);
  const script = `printf %s "$1" > "$TMPDIR/block.md"; ${WAIT}; cat "$TMPDIR/block.md"`;
  const one = start(env, ['sh', '-c', script, 'sh', 'menu of the first decision']);
  const two = start(env, ['sh', '-c', script, 'sh', 'menu of the second decision']);
  await until(() => folders(tmp).filter(n => fs.existsSync(path.join(tmp, n, 'block.md'))).length === 2, 'both files');
  fs.writeFileSync(go, '');
  const [a, b] = await Promise.all([one.done, two.done]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(a.stdout, 'menu of the first decision');
  assert.equal(b.stdout, 'menu of the second decision');
});

test('(b) the folder has mode 0700 and is named by the process id and start time of the command', async t => {
  const { env, go, tmp } = setup(t);
  const s = start(env, ['sh', '-c', `echo "$TMPDIR"; ${WAIT}`]);
  await until(() => s.out().includes('\n'), 'the folder');
  const folder = s.out().trim();
  assert.equal(path.dirname(folder), tmp);
  assert.equal(path.basename(folder), `${s.child.pid}.${startTime(s.child.pid)}`);
  assert.equal(fs.statSync(folder).mode & 0o7777, 0o700);
  fs.writeFileSync(go, '');
  assert.equal((await s.done).code, 0);
});

test('(c) two sessions of one agent and project share one HOME', async t => {
  const { env, go, dir } = setup(t);
  const script = `echo "$HOME"; ${WAIT}`;
  const one = start(env, ['sh', '-c', script]);
  const two = start(env, ['sh', '-c', script]);
  await until(() => one.out() && two.out(), 'both homes');
  fs.writeFileSync(go, '');
  const [a, b] = await Promise.all([one.done, two.done]);
  assert.equal(a.stdout.trim(), path.join(dir, 'home'));
  assert.equal(b.stdout.trim(), a.stdout.trim());
});

test('(d) the exit code and a SIGTERM reach the command unchanged', async t => {
  const { env } = setup(t);
  assert.equal(run(env, ['sh', '-c', 'exit 7']).status, 7);
  const s = start(env, ['sleep', '30']);
  await until(() => runsCommand(s.child.pid, 'sleep'), 'the command');
  s.child.kill('SIGTERM');
  const end = await s.done;
  assert.equal(end.signal, 'SIGTERM');
  assert.equal(end.code, null);
});

test('(e) after a normal end, a failure and a SIGKILL, --sweep leaves no folder', async t => {
  const { env, tmp } = setup(t);
  const sweptClean = () => {
    assert.equal(folders(tmp).length, 1);
    const swept = run(env, ['--sweep']);
    assert.equal(swept.status, 0, swept.stderr);
    assert.deepEqual(folders(tmp), []);
  };
  assert.equal(run(env, ['true']).status, 0);
  sweptClean();
  assert.equal(run(env, ['sh', '-c', 'exit 3']).status, 3);
  sweptClean();
  const s = start(env, ['sleep', '30']);
  await until(() => runsCommand(s.child.pid, 'sleep'), 'the command');
  s.child.kill('SIGKILL');
  assert.equal((await s.done).signal, 'SIGKILL');
  sweptClean();
});

test('(f) --sweep while one session runs removes only the others', async t => {
  const { env, go, tmp } = setup(t);
  const s = start(env, ['sh', '-c', `echo "$TMPDIR"; printf mine > "$TMPDIR/block.md"; ${WAIT}; cat "$TMPDIR/block.md"`]);
  await until(() => s.out().includes('\n'), 'the folder');
  const own = path.basename(s.out().trim());
  // Each start sweeps the sessions ended before it, so one ended folder stays.
  assert.equal(run(env, ['true']).status, 0);
  assert.equal(run(env, ['true']).status, 0);
  assert.equal(folders(tmp).length, 2);
  const swept = run(env, ['--sweep']);
  assert.equal(swept.status, 0, swept.stderr);
  assert.deepEqual(folders(tmp), [own]);
  fs.writeFileSync(go, '');
  const end = await s.done;
  assert.equal(end.code, 0);
  assert.equal(end.stdout.trim().split('\n').pop(), 'mine');
});

test('(g) the next start removes the folder of a killed session', async t => {
  const { env, tmp } = setup(t);
  const s = start(env, ['sleep', '30']);
  await until(() => runsCommand(s.child.pid, 'sleep'), 'the command');
  const killed = folders(tmp);
  assert.equal(killed.length, 1);
  s.child.kill('SIGKILL');
  await s.done;
  const next = run(env, ['sh', '-c', 'basename "$TMPDIR"']);
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(folders(tmp), [next.stdout.trim()]);
  assert.notEqual(next.stdout.trim(), killed[0]);
});

test('(h) a running process id with another start time is removed; other names stay', async t => {
  const { env, tmp } = setup(t);
  fs.mkdirSync(tmp, { recursive: true });
  const stale = `${process.pid}.1`;
  assert.notEqual(startTime(process.pid), '1');
  for (const name of [stale, 'keep', 'note.1']) fs.mkdirSync(path.join(tmp, name));
  fs.writeFileSync(path.join(tmp, '12.34'), 'a file, not a folder');
  const next = run(env, ['sh', '-c', 'basename "$TMPDIR"']);
  assert.equal(next.status, 0, next.stderr);
  const names = fs.readdirSync(tmp).sort();
  assert.ok(!names.includes(stale), names.join(' '));
  assert.ok(names.includes('keep'));
  assert.ok(names.includes('note.1'));
  assert.ok(names.includes('12.34'));
  assert.ok(names.includes(next.stdout.trim()));
});

test('(i) arguments with spaces and an empty argument reach the command unchanged', t => {
  const { env } = setup(t);
  const r = run(env, ['sh', '-c', 'for a; do printf "[%s]" "$a"; done', 'sh', 'a b', '', '  c  ', '*']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '[a b][][  c  ][*]');
});

test('(j) --sweep works without VERTAIR_COMMONS_DIR, and starts nothing', t => {
  const { env, tmp } = setup(t);
  assert.equal(run(env, ['true']).status, 0);
  assert.equal(folders(tmp).length, 1);
  const { VERTAIR_COMMONS_DIR, ...without } = env;
  const swept = run(without, ['--sweep']);
  assert.equal(swept.status, 0, swept.stderr);
  assert.equal(swept.stdout, '');
  assert.deepEqual(folders(tmp), []);
  // Without a project there is nothing to sweep.
  const { PROJECT_NAME, ...noProject } = without;
  assert.notEqual(run(noProject, ['--sweep']).status, 0);
});

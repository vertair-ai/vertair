'use strict';

// One attempt of one suite (REQ-07, REQ-08), with the stand-in engine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createEngine } = require('../scripts/test-suites/engine');
const { runAttempt } = require('../scripts/test-suites/attempt');
const { writePlan } = require('../scripts/test-suites/plan');
const { attemptReason } = require('../scripts/test-suites/run');
const runCommand = require('../scripts/test-suites/commands/run');
const { createFakeEngine } = require('./support/fake-engine');
const { createFixtureRepo } = require('./support/fixture-repo');

const LABELS = { run: 'jenkins-vertair-source-dev-7', expires: 1800000000 };

function service(extra = {}) {
  return {
    name: 'postgres',
    image: 'postgres:16',
    port: 5432,
    addressSetting: 'TEST_POSTGRES',
    ready: 'pg_isready -U postgres',
    readyTimeoutSeconds: 120,
    memoryMiB: 512,
    environment: { POSTGRES_PASSWORD: 'fixture', POSTGRES_DB: 'app' },
    ...extra,
  };
}

function suite(extra = {}) {
  return {
    name: 'api',
    image: 'node:20',
    command: 'npm test',
    paths: ['**'],
    timeoutMinutes: 30,
    memoryMiB: 1024,
    diskMiB: 2048,
    services: [service(), service({ name: 'redis', image: 'redis:7', port: 6379, addressSetting: 'TEST_REDIS', ready: 'redis-cli ping', memoryMiB: 256, environment: {} })],
    ...extra,
  };
}

function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

function setup(handler) {
  const repo = createFixtureRepo();
  repo.write({ 'src/app.js': 'module.exports = 1;\n', 'README.md': 'fixture\n' });
  const commit = repo.commit('fixture');
  fs.writeFileSync(path.join(repo.dir, 'untracked.txt'), 'left by Install\n');
  const fake = createFakeEngine(handler);
  const engine = createEngine('test', { run: fake.run });
  return { repo, commit, fake, engine };
}

const isCmd = (c, ...words) => words.every((w, i) => c.argv[i] === w);
const containerCalls = (calls) => calls.filter((c) => isCmd(c, 'run') || isCmd(c, 'create'));

// The entry names of a tar stream.
function tarNames(buf) {
  const names = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('ascii').replace(/\0.*$/s, '');
    const prefix = header.subarray(345, 500).toString('ascii').replace(/\0.*$/s, '');
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156]);
    if (type !== 'g' && type !== 'x') names.push(prefix ? `${prefix}/${name}` : name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test('(a) every container and the network carry both labels; no name, port, mount, privilege or bare --env', async () => {
  const { repo, commit, fake, engine } = setup();
  try {
    const out = await runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    assert.equal(out.infra, null);
    const labelled = [...containerCalls(fake.calls), ...fake.calls.filter((c) => isCmd(c, 'network', 'create'))];
    assert.equal(labelled.length, 4);
    for (const c of labelled) {
      const labels = c.argv.filter((a, i) => c.argv[i - 1] === '--label');
      assert.deepEqual(labels, ['dev.vertair.test-run=jenkins-vertair-source-dev-7', 'dev.vertair.test-expires=1800000000']);
    }
    const network = fake.calls.find((c) => isCmd(c, 'network', 'create')).argv.at(-1);
    assert.match(network, /^vertair-test-[0-9a-f]{12}$/);
    for (const c of fake.calls) {
      for (const bad of ['--name', '-p', '--publish', '-v', '--volume', '--mount', '--privileged', '--env-file', '--config']) {
        if (bad === '-v' && isCmd(c, 'rm', '-f', '-v')) continue;
        assert.ok(!c.argv.includes(bad), `${c.argv.join(' ')} holds ${bad}`);
      }
      assert.ok(!c.argv.some((a) => /^--(publish|volume|mount|name|env-file)=/.test(a)));
      c.argv.forEach((a, i) => {
        if (a === '--env') assert.ok(String(c.argv[i + 1]).includes('='), `bare --env in ${c.argv.join(' ')}`);
      });
      assert.ok(!isCmd(c, 'login'));
    }
    for (const c of containerCalls(fake.calls)) {
      assert.equal(c.argv[c.argv.indexOf('--network') + 1], network);
      const memory = c.argv[c.argv.indexOf('--memory') + 1];
      assert.equal(c.argv[c.argv.indexOf('--memory-swap') + 1], memory);
    }
    const [pg, redis, s] = containerCalls(fake.calls);
    assert.deepEqual(pg.argv.slice(0, 6), ['run', '-d', '--network', network, '--network-alias', 'postgres']);
    assert.equal(pg.argv[pg.argv.indexOf('--memory') + 1], '512m');
    assert.equal(redis.argv[redis.argv.indexOf('--memory') + 1], '256m');
    assert.equal(s.argv[s.argv.indexOf('--memory') + 1], '1024m');
    assert.equal(s.argv[s.argv.indexOf('--workdir') + 1], '/work');
    assert.deepEqual(s.argv.slice(-4), ['node:20', 'sh', '-c', 'npm test']);
    assert.ok(!s.argv.includes('--user'));
  } finally {
    repo.cleanup();
  }
});

test("(b) the suite's --env are exactly the addresses and the two settings; a service's exactly its environment", async () => {
  const { repo, commit, fake, engine } = setup();
  try {
    await runAttempt({ engine, suite: suite(), commit, number: 2, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    const envOf = (c) => c.argv.filter((a, i) => c.argv[i - 1] === '--env');
    const [pg, redis, s] = containerCalls(fake.calls);
    assert.deepEqual(envOf(s), [
      'TEST_POSTGRES=postgres:5432',
      'TEST_REDIS=redis:6379',
      'VERTAIR_TEST_RESULTS=/vertair-results/results.txt',
      'VERTAIR_TEST_ATTEMPT=2',
    ]);
    assert.deepEqual(envOf(pg), ['POSTGRES_PASSWORD=fixture', 'POSTGRES_DB=app']);
    assert.deepEqual(envOf(redis), []);
  } finally {
    repo.cleanup();
  }
});

test("(c) the controller's settings reach no call's environment and no argument", async () => {
  const names = ['JENKINS_ADMIN_PASSWORD', 'GITHUB_TOKEN', 'REDIS_HOST', 'WORKITEM_SERVICE_URL'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  const values = names.map((n) => `stand-in-${n.toLowerCase()}-4f1c`);
  names.forEach((n, i) => (process.env[n] = values[i]));
  const { repo, commit, fake, engine } = setup();
  try {
    await runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    assert.ok(fake.calls.length > 0);
    for (const c of fake.calls) {
      const expected = ['DOCKER_CERT_PATH', 'DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_TLS_VERIFY', ...['HOME', 'PATH'].filter((k) => k in process.env)];
      assert.deepEqual(Object.keys(c.env).sort(), expected.sort());
      assert.equal(c.env.DOCKER_HOST, 'tcp://test-engine:2376');
      assert.equal(c.env.DOCKER_TLS_VERIFY, '1');
      assert.equal(c.env.DOCKER_CERT_PATH, '/test-engine-certs/client');
      assert.equal(c.env.DOCKER_CONFIG, '/nonexistent/docker-config', 'no registry login of the controller');
      const text = JSON.stringify([c.argv, c.env]);
      for (const v of values) assert.ok(!text.includes(v), `${v} in ${text}`);
      for (const n of names) assert.ok(!(n in c.env));
      // No container is given the engine's address or its certificates.
      assert.ok(!c.argv.some((a) => a.includes('test-engine')), c.argv.join(' '));
    }
    // The host engine has no engine address of its own.
    const host = createFakeEngine();
    await createEngine('host', { run: host.run }).docker(['ps']);
    assert.deepEqual(Object.keys(host.calls[0].env).filter((k) => !['PATH', 'HOME'].includes(k)), []);
  } finally {
    repo.cleanup();
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
});

test('(d) readiness is checked every 2 seconds until it passes, and gives the cause after readyTimeoutSeconds', async () => {
  const clock = fakeClock();
  const times = [];
  const { repo, commit, fake, engine } = setup((argv) => {
    if (argv[0] === 'exec') {
      times.push(clock.now());
      return { code: times.length >= 3 ? 0 : 1 };
    }
    return undefined;
  });
  try {
    const one = suite({ services: [service()] });
    const out = await runAttempt({ engine, suite: one, commit, number: 1, labels: LABELS, cwd: repo.dir, clock });
    assert.equal(out.infra, null);
    assert.equal(times.length, 3);
    assert.deepEqual([times[1] - times[0], times[2] - times[1]], [2000, 2000]);
    const exec = fake.calls.find((c) => c.argv[0] === 'exec');
    assert.deepEqual(exec.argv, ['exec', 'fake-service-0002', 'sh', '-c', 'pg_isready -U postgres']);
  } finally {
    repo.cleanup();
  }

  const clock2 = fakeClock();
  const checks = [];
  const s2 = setup((argv) => (argv[0] === 'exec' ? (checks.push(clock2.now()), { code: 1 }) : undefined));
  try {
    const one = suite({ services: [service({ readyTimeoutSeconds: 10 })] });
    const out = await runAttempt({ engine: s2.engine, suite: one, commit: s2.commit, number: 1, labels: LABELS, cwd: s2.repo.dir, clock: clock2 });
    assert.equal(out.infra, 'service api/postgres did not become ready within 10 seconds');
    assert.ok(checks.at(-1) - checks[0] >= 10000);
    assert.ok(checks.at(-2) - checks[0] < 10000);
    assert.ok(clock2.sleeps.every((ms) => ms === 2000));
    assert.equal(out.exitCode, null);
    assert.ok(!s2.fake.calls.some((c) => c.argv[0] === 'create'));
  } finally {
    s2.repo.cleanup();
  }
});

test("(e) a failing service image and a failing copy each give REQ-07's cause, and everything is removed", async () => {
  const s1 = setup((argv) => {
    if (argv[0] === 'run' && argv.includes('redis:7')) {
      return { code: 125, stderr: 'Unable to find image \'redis:7\' locally\nError response from daemon: pull access denied\n' };
    }
    return undefined;
  });
  try {
    const out = await runAttempt({ engine: s1.engine, suite: suite(), commit: s1.commit, number: 1, labels: LABELS, cwd: s1.repo.dir, clock: fakeClock() });
    assert.equal(out.infra, 'image redis:7 could not be started: Error response from daemon: pull access denied');
    const rm = s1.fake.calls.filter((c) => isCmd(c, 'rm', '-f', '-v')).map((c) => c.argv[3]);
    assert.deepEqual(rm, ['fake-service-0002']);
    assert.equal(s1.fake.calls.filter((c) => isCmd(c, 'network', 'rm')).length, 1);
  } finally {
    s1.repo.cleanup();
  }

  const s2 = setup((argv) => (argv[0] === 'cp' && argv[1] === '-' ? { code: 1, stderr: 'Error response from daemon: connection reset\n' } : undefined));
  try {
    const out = await runAttempt({ engine: s2.engine, suite: suite(), commit: s2.commit, number: 1, labels: LABELS, cwd: s2.repo.dir, clock: fakeClock() });
    assert.equal(out.infra, 'the checkout could not be copied into the test engine');
    assert.ok(!s2.fake.calls.some((c) => isCmd(c, 'start')));
    const rm = s2.fake.calls.filter((c) => isCmd(c, 'rm', '-f', '-v')).map((c) => c.argv[3]);
    assert.deepEqual(rm, ['fake-service-0002', 'fake-service-0003', 'fake-suite-0004']);
    const net = s2.fake.calls.find((c) => isCmd(c, 'network', 'create')).argv.at(-1);
    assert.deepEqual(s2.fake.calls.filter((c) => isCmd(c, 'network', 'rm')).map((c) => c.argv[2]), [net]);
  } finally {
    s2.repo.cleanup();
  }
});

test('(f) the copy pipes git archive of the tested commit, with no .git folder and no untracked file', async () => {
  const { repo, commit, fake, engine } = setup();
  try {
    repo.write({ 'src/app.js': 'changed after the commit\n' });
    await runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    const copies = fake.calls.filter((c) => isCmd(c, 'cp', '-'));
    assert.equal(copies.length, 2);
    assert.equal(copies[0].argv[2], 'fake-suite-0004:/work');
    const names = tarNames(copies[0].input);
    assert.ok(names.includes('src/app.js'), names.join(','));
    assert.ok(names.includes('README.md'));
    assert.ok(!names.some((n) => n === '.git' || n.startsWith('.git/') || n.includes('/.git/')), names.join(','));
    assert.ok(!names.includes('untracked.txt'));
    // The bytes are those of the commit, not of the workspace.
    assert.ok(copies[0].input.includes(Buffer.from('module.exports = 1;')));
    assert.ok(!copies[0].input.includes(Buffer.from('changed after the commit')));
    // The second copy is the empty results folder, writable by every user.
    assert.equal(copies[1].argv[2], 'fake-suite-0004:/');
    assert.deepEqual(tarNames(copies[1].input), ['vertair-results/']);
    assert.equal(copies[1].input.subarray(100, 107).toString('ascii'), '0000777');
  } finally {
    repo.cleanup();
  }
});

test('(f) a refused /work is copied again with the prefix work/ into /', async () => {
  const { repo, commit, fake, engine } = setup((argv) =>
    argv[0] === 'cp' && argv[2].endsWith(':/work') ? { code: 1, stderr: 'Error response from daemon: Could not find the file /work in container x\n' } : undefined,
  );
  try {
    const out = await runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    assert.equal(out.infra, null);
    const retry = fake.calls.filter((c) => isCmd(c, 'cp', '-'))[1];
    assert.equal(retry.argv[2], 'fake-suite-0004:/');
    assert.ok(tarNames(retry.input).includes('work/src/app.js'));
  } finally {
    repo.cleanup();
  }
});

test('(g) the exit code, the counts and the log; nothing of the output reaches the console', async () => {
  const handler = (withResults) => (argv) => {
    if (isCmd({ argv }, 'start', '-a')) return { code: 0, log: 'SUITE OUTPUT 9d2e\n', stdout: 'more output 9d2e\n' };
    if (argv[0] === 'cp' && argv[1].endsWith(':/vertair-results/results.txt')) {
      return withResults ? { file: 'pass one\npass two\nfail three\nskip four\n' } : { code: 1, stderr: 'Could not find the file\n' };
    }
    return undefined;
  };
  const written = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const s1 = setup(handler(true));
  const s2 = setup(handler(false));
  try {
    process.stdout.write = function (chunk, ...rest) {
      written.push(String(chunk));
      return origOut.call(this, chunk, ...rest);
    };
    process.stderr.write = function (chunk, ...rest) {
      written.push(String(chunk));
      return origErr.call(this, chunk, ...rest);
    };
    const out = await runAttempt({ engine: s1.engine, suite: suite(), commit: s1.commit, number: 1, labels: LABELS, cwd: s1.repo.dir, clock: fakeClock() });
    const none = await runAttempt({ engine: s2.engine, suite: suite(), commit: s2.commit, number: 2, labels: LABELS, cwd: s2.repo.dir, clock: fakeClock() });
    process.stdout.write = origOut;
    process.stderr.write = origErr;

    assert.equal(out.exitCode, 0);
    assert.equal(out.infra, null);
    assert.equal(out.timedOut, false);
    assert.equal(out.number, 1);
    assert.equal(out.log, 'api-1.log');
    assert.deepEqual(out.results, { passed: 2, failed: 1, skipped: 1, failing: ['three'], unreadable: 0 });
    assert.equal(fs.readFileSync(path.join(s1.repo.dir, '.vertair-test-run/results/api-1.txt'), 'utf8'), 'pass one\npass two\nfail three\nskip four\n');
    const log = fs.readFileSync(path.join(s1.repo.dir, 'test-evidence/api-1.log'), 'utf8');
    assert.match(log, /SUITE OUTPUT 9d2e/);
    assert.match(log, /more output 9d2e/);

    assert.equal(none.exitCode, 0);
    assert.equal(none.results, null);
    assert.equal(none.log, 'api-2.log');
    assert.ok(fs.existsSync(path.join(s2.repo.dir, 'test-evidence/api-2.log')));

    assert.ok(!written.join('').includes('9d2e'));
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    s1.repo.cleanup();
    s2.repo.cleanup();
  }
});

test('(g) a result path that is a link or a folder is not read', async () => {
  for (const make of [(to) => fs.symlinkSync('/etc/hostname', to), (to) => fs.mkdirSync(to)]) {
    const s = setup((argv) => {
      if (argv[0] !== 'cp' || !argv[1].endsWith(':/vertair-results/results.txt')) return undefined;
      make(argv[2]);
      return { code: 0 };
    });
    try {
      const out = await runAttempt({ engine: s.engine, suite: suite(), commit: s.commit, number: 1, labels: LABELS, cwd: s.repo.dir, clock: fakeClock() });
      assert.equal(out.exitCode, 0);
      assert.equal(out.results, null);
    } finally {
      s.repo.cleanup();
    }
  }
});

test('(h) after a pass and after a failure every container and the network are removed', async () => {
  for (const code of [0, 1]) {
    const { repo, commit, fake, engine } = setup((argv) => (isCmd({ argv }, 'start', '-a') ? { code } : undefined));
    try {
      const out = await runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
      assert.equal(out.exitCode, code);
      const rm = fake.calls.filter((c) => isCmd(c, 'rm', '-f', '-v')).map((c) => c.argv[3]);
      assert.deepEqual(rm, ['fake-service-0002', 'fake-service-0003', 'fake-suite-0004']);
      const net = fake.calls.find((c) => isCmd(c, 'network', 'create')).argv.at(-1);
      const rmNet = fake.calls.filter((c) => isCmd(c, 'network', 'rm'));
      assert.deepEqual(rmNet.map((c) => c.argv[2]), [net]);
      // The network goes last, after its containers.
      assert.equal(fake.calls.at(-1), rmNet[0]);
    } finally {
      repo.cleanup();
    }
  }
});

test('(h) a handler that throws still removes what was started', async () => {
  const { repo, commit, fake, engine } = setup((argv) => {
    if (isCmd({ argv }, 'start', '-a')) throw new Error('engine went away');
    return undefined;
  });
  try {
    await assert.rejects(runAttempt({ engine, suite: suite(), commit, number: 1, labels: LABELS, cwd: repo.dir, clock: fakeClock() }), /engine went away/);
    assert.equal(fake.calls.filter((c) => isCmd(c, 'rm', '-f', '-v')).length, 3);
    assert.equal(fake.calls.filter((c) => isCmd(c, 'network', 'rm')).length, 1);
  } finally {
    repo.cleanup();
  }
});

test('(c) a suite that sleeps past its limit of 1 minute is killed with docker kill, on both attempts, and the run exits 1', async () => {
  // The suite's container runs until it is killed; the fake clock passes the
  // limit while it runs.
  const running = new Map();
  const { repo, commit, fake, engine } = setup((argv) => {
    if (argv[0] === 'ps' || argv[1] === 'ls') return { stdout: '' };
    if (isCmd({ argv }, 'start', '-a')) {
      return new Promise((resolve) => running.set(argv[2], () => resolve({ code: 137, log: 'sleeping\n' })));
    }
    if (argv[0] === 'kill') {
      running.get(argv[1])();
      return { stdout: `${argv[1]}\n` };
    }
    return undefined;
  });
  const one = suite({ services: [], timeoutMinutes: 1 });
  try {
    const clock = fakeClock();
    const started = clock.now();
    const out = await runAttempt({ engine, suite: one, commit, number: 1, labels: LABELS, cwd: repo.dir, clock });
    assert.equal(out.timedOut, true);
    assert.equal(out.infra, null);
    assert.equal(attemptReason(one, out), 'time limit of 1 minutes exceeded');
    assert.ok(clock.now() - started >= 60_000);
    assert.ok(clock.now() - started < 62_000, 'killed within a check of the limit');
    const kills = fake.calls.filter((c) => c.argv[0] === 'kill');
    assert.deepEqual(kills.map((c) => c.argv), [['kill', 'fake-suite-0002']]);
    // The kill comes before the container is removed.
    assert.ok(fake.calls.indexOf(kills[0]) < fake.calls.findIndex((c) => isCmd(c, 'rm', '-f', '-v')));

    fake.calls.length = 0;
    const plan = {
      commit,
      tree: null,
      comparedCommit: null,
      scope: 'every',
      cause: 'the declaration changed',
      othersCount: 0,
      paths: [],
      selected: [{ name: 'api', selectedBy: null }],
      full: true,
      declaration: { suites: [one] },
    };
    writePlan(plan, repo.dir);
    const code = await runCommand.main([], { BUILD_TAG: LABELS.run }, { cwd: repo.dir, out: { write: () => {} }, engine, host: engine, clock: fakeClock() });
    assert.equal(code, 1);
    assert.equal(fake.calls.filter((c) => c.argv[0] === 'kill').length, 2, 'both attempts are killed');
    assert.equal(fs.readFileSync(path.join(repo.dir, '.vertair-test-run/passed-suites.txt'), 'utf8'), '');
  } finally {
    repo.cleanup();
  }
});

test('(c) both attempts of a suite past its limit give the time-limit reason', async () => {
  const { runSuites } = require('../scripts/test-suites/run');
  const running = new Map();
  const { repo, commit, engine } = setup((argv) => {
    if (isCmd({ argv }, 'start', '-a')) return new Promise((resolve) => running.set(argv[2], () => resolve({ code: 137 })));
    if (argv[0] === 'kill') {
      running.get(argv[1])();
      return {};
    }
    return undefined;
  });
  const one = suite({ services: [], timeoutMinutes: 1 });
  try {
    const plan = { commit, scope: 'every', cause: null, selected: [{ name: 'api', selectedBy: null }], declaration: { suites: [one] } };
    const outcome = await runSuites({ engine, host: engine, plan, labels: LABELS, cwd: repo.dir, clock: fakeClock() });
    const [api] = outcome.suites;
    assert.equal(api.status, 'failed');
    assert.deepEqual(api.attempts.map((a) => [a.number, a.timedOut, attemptReason(one, a)]), [
      [1, true, 'time limit of 1 minutes exceeded'],
      [2, true, 'time limit of 1 minutes exceeded'],
    ]);
    assert.equal(api.reason, 'time limit of 1 minutes exceeded');
  } finally {
    repo.cleanup();
  }
});

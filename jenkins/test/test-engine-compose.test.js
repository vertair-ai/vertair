'use strict';

// Pipeline Test Suites REQ-06: the pipeline's own rootless container engine,
// which only the pipeline's controller reaches. Read from the real
// docker-compose.yml text, and the real engine-disk.sh run with stand-ins for
// the commands that touch a disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const COMPOSE = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
const ENGINE_DISK = path.join(__dirname, '..', '..', 'Docker Templates', 'engine-disk.sh');

// The lines of a top-level section's entries, by name: each entry starts at an
// indent of two spaces, and runs to the next one. Comment lines are left out.
function entries(section) {
  const lines = COMPOSE.split('\n');
  const start = lines.indexOf(`${section}:`);
  assert.notEqual(start, -1, `no ${section}:`);
  const out = {};
  let name = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = line.match(/^ {2}([\w-]+):/);
    if (m) { name = m[1]; out[name] = []; continue; }
    if (name) out[name].push(line);
  }
  return out;
}

const services = entries('services');

// A list setting of a service: its `- item` lines, or its inline `[a, b]`.
function list(service, key) {
  const lines = services[service];
  const i = lines.findIndex((l) => new RegExp(`^ {4}${key}:`).test(l));
  if (i === -1) return null;
  const inline = lines[i].match(/:\s*\[(.*)\]\s*$/);
  if (inline) return inline[1].split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const items = [];
  for (const l of lines.slice(i + 1)) {
    if (!/^ {6}/.test(l)) break;
    const m = l.match(/^ {6}- (.*)$/);
    if (m) items.push(m[1].trim());
  }
  return items;
}

function setting(service, key) {
  const line = services[service].find((l) => new RegExp(`^ {4}${key}:`).test(l));
  return line === undefined ? undefined : line.replace(new RegExp(`^ {4}${key}:\\s*`), '');
}

const jenkins = Object.keys(services).find((s) => setting(s, 'container_name') === 'vertair-jenkins');

test('(a) test-engine is built as a verifier engine, with its own limits, and is on only its two networks', () => {
  assert.ok(services['test-engine'], 'no test-engine service');
  assert.equal(setting('test-engine', 'container_name'), 'vertair-test-engine');
  assert.equal(setting('test-engine', 'build'), '{ context: "../Docker Templates", dockerfile: Dockerfile-engine }');
  assert.equal(setting('test-engine', 'entrypoint'), undefined, 'the image\'s own entrypoint, engine-entrypoint.sh');
  assert.equal(setting('test-engine', 'user'), undefined, 'the entrypoint itself gives up root for uid 300000');
  assert.deepEqual(list('test-engine', 'cap_drop'), ['ALL']);
  assert.deepEqual(list('test-engine', 'cap_add'), ['SETUID', 'SETGID', 'SETPCAP', 'NET_ADMIN']);
  assert.ok(list('test-engine', 'security_opt').includes('"seccomp=../Docker Templates/engine-seccomp.json"'));
  assert.equal(setting('test-engine', 'read_only'), 'true');
  assert.equal(setting('test-engine', 'cpus'), "'${TEST_ENGINE_CPUS:-2}'");
  assert.equal(setting('test-engine', 'mem_limit'), '${TEST_ENGINE_MEMORY:-2g}');
  assert.equal(setting('test-engine', 'memswap_limit'), '${TEST_ENGINE_MEMORY:-2g}');
  assert.equal(setting('test-engine', 'pids_limit'), '${TEST_ENGINE_PIDS:-1024}');
  assert.equal(setting('test-engine', 'privileged'), undefined);
  assert.equal(setting('test-engine', 'ports'), undefined);
  assert.equal(setting('test-engine', 'network_mode'), undefined);
  assert.doesNotMatch(services['test-engine'].join('\n'), /docker\.sock|privileged|ports:/);
  const volumes = list('test-engine', 'volumes');
  assert.ok(volumes.includes('test-engine-certs:/certs'), 'it writes its certificates to test-engine-certs');
  assert.ok(services['test-engine'].some((l) => /^ {6}DOCKER_TLS_CERTDIR: \/certs$/.test(l)),
    'the client certificates are in client/ of the volume');
  assert.deepEqual(list('test-engine', 'networks'), ['test-engine', 'test-engine-outgoing']);
  assert.ok(services['test-engine'].some((l) => /^ {8}condition: service_completed_successfully$/.test(l)),
    'it starts only on its attached disk');

  assert.ok(services['test-engine-disk'], 'no test-engine-disk service');
  assert.match(setting('test-engine-disk', 'entrypoint'), /^\["\/usr\/local\/bin\/engine-disk\.sh", /);
  assert.ok(services['test-engine-disk'].some((l) => /^ {6}ENGINE_DISK_BYTES: \$\{TEST_ENGINE_DISK_BYTES:-6442450944\}$/.test(l)));
  assert.equal(setting('test-engine-disk', 'network_mode'), 'none');

  const networks = entries('networks');
  assert.ok(networks['test-engine'] && networks['test-engine-outgoing'], 'both networks are declared');
});

test('a plain `docker compose up -d` starts Jenkins alone: the engine and its disk stand behind a profile', () => {
  for (const name of ['test-engine', 'test-engine-disk']) assert.ok(services[name].includes('    profiles: [test-engine]'), name);
  assert.ok(!services.jenkins.some((l) => /^ {4}profiles:/.test(l)));
});

test('(b) only vertair-jenkins joins test-engine and mounts its certificates, read-only, and it does not wait for the engine', () => {
  assert.ok(jenkins, 'no vertair-jenkins');
  assert.deepEqual(list(jenkins, 'networks'), ['vertair', 'test-engine']);
  const volumes = list(jenkins, 'volumes');
  assert.ok(volumes.includes('test-engine-certs:/test-engine-certs:ro'), volumes.join(', '));
  assert.ok(volumes.includes('/var/run/docker.sock:/var/run/docker.sock'), 'it keeps the host\'s socket');
  assert.equal(setting(jenkins, 'depends_on'), undefined);
  assert.deepEqual(list(jenkins, 'environment'), [
    'CASC_JENKINS_CONFIG=/var/jenkins_home/casc_configs',
    'JENKINS_ADMIN_PASSWORD',
    'GITHUB_TOKEN',
    'JENKINS_URL',
    'BETA_VM_HOST',
    'PROD_VM_HOST',
    'REDIS_HOST=vertair-redis',
    'WORKITEM_SERVICE_URL=http://core:9100',
  ]);

  for (const name of Object.keys(services)) {
    if (name === jenkins) continue;
    if (name !== 'test-engine') {
      assert.doesNotMatch(services[name].join('\n'), /test-engine-certs/, `${name} mounts test-engine-certs`);
    }
    assert.ok(!(list(name, 'networks') || []).includes(name === 'test-engine' ? 'vertair' : 'test-engine'),
      `${name} is on a network it must not join`);
  }
});

// engine-disk.sh, with stand-ins that record what the commands making and
// attaching a disk were asked.
function runEngineDisk(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-disk-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(dir, 'calls.log');
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    stub('fallocate', ': > "$3"');
    stub('mkfs.ext4', 'exit 0');
    stub('losetup', '[ $# -ge 2 ] || exit 1');
    const file = path.join(dir, 'engine.img');
    const out = spawnSync('sh', [ENGINE_DISK, '/dev/loop9', file], {
      env: { PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: 'utf8',
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    return { status: out.status, stderr: out.stderr, calls, file };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('(c) engine-disk.sh, called with the setting unset, makes a disk of today\'s size', () => {
  const r = runEngineDisk({});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, new RegExp(`^fallocate -l 6442450944 ${r.file}\\.new$`, 'm'));
  assert.match(r.calls, new RegExp(`^losetup /dev/loop9 ${r.file}$`, 'm'));
});

test('engine-disk.sh makes a disk of the size the setting names, and refuses one that is not a number', () => {
  const r = runEngineDisk({ ENGINE_DISK_BYTES: '10737418240' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /^fallocate -l 10737418240 /m);
  for (const bad of ['10g', '-1', '0', '012']) {
    const b = runEngineDisk({ ENGINE_DISK_BYTES: bad });
    assert.equal(b.status, 1, bad);
    assert.match(b.stderr, /not a whole number of bytes\. The engine does not start\./, bad);
    assert.equal(b.calls, '', `${bad}: nothing is made`);
  }
});

const REPO = path.join(__dirname, '..', '..');
const START = path.join(REPO, 'scripts', 'start-test-engine.sh');

// Runs scripts/start-test-engine.sh with a stand-in for docker and a folder in
// the place of /sys/block. `busy` loop devices have a backing file, and
// `named` ones stand in a project's compose file.
function start({ env = '', busy = [], named = [], dockerExit = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-engine-'));
  const made = (...p) => { const d = path.join(dir, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  for (let n = 0; n < 8; n += 1) {
    made('block', `loop${n}`);
    if (busy.includes(n)) fs.writeFileSync(path.join(made('block', `loop${n}`, 'loop'), 'backing_file'), 'x');
  }
  for (const n of named) fs.writeFileSync(path.join(made('projects', `p${n}`), 'docker-compose.yml'), `devices: ["/dev/loop${n}"]\n`);
  const bin = made('bin');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@ loop=$TEST_ENGINE_LOOP_DEVICE" >> "${dir}/calls"\nexit ${dockerExit}\n`, { mode: 0o755 });
  const hqEnv = path.join(dir, '.env');
  fs.writeFileSync(hqEnv, env);
  const { TEST_ENGINE_LOOP_DEVICE: _unset, ...rest } = process.env;
  const r = spawnSync('bash', [START], {
    encoding: 'utf8',
    env: { ...rest, PATH: `${bin}:${process.env.PATH}`, HQ_ENV: hqEnv, VERTAIR_PROJECTS_DIR: path.join(dir, 'projects'), VERTAIR_SYS_BLOCK_DIR: path.join(dir, 'block') },
  });
  const calls = fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : '';
  const out = { ...r, calls, env: fs.readFileSync(hqEnv, 'utf8') };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test('the starter picks a loop device that nothing uses and no project names, keeps it in .env and starts the engine', () => {
  const r = start({ env: 'A=1\n', busy: [0], named: [1] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.env, /^A=1\n\nTEST_ENGINE_LOOP_DEVICE=\/dev\/loop2\n$/);
  assert.match(r.calls, /jenkins\/docker-compose\.yml up -d --build test-engine loop=\/dev\/loop2\n$/);
});

test('the starter keeps a device that .env already names', () => {
  const r = start({ env: 'TEST_ENGINE_LOOP_DEVICE=/dev/loop5\n' });
  assert.equal(r.env, 'TEST_ENGINE_LOOP_DEVICE=/dev/loop5\n');
  assert.match(r.calls, /loop=\/dev\/loop5\n$/);
});

test('an engine that does not start, and a host without a free loop device, only warn', () => {
  const failed = start({ dockerExit: 1 });
  assert.equal(failed.status, 0);
  assert.match(failed.stderr, /did not start/);
  const none = start({ busy: [0, 1, 2, 3, 4, 5, 6, 7] });
  assert.equal(none.status, 0);
  assert.match(none.stderr, /no free loop device/);
  assert.equal(none.calls, '');
});

test('both scripts that start Jenkins start it alone, and the engine after it', () => {
  for (const name of ['init-jenkins.sh', 'setup-beta-vm.sh']) {
    const text = fs.readFileSync(path.join(REPO, 'scripts', name), 'utf8');
    const ups = text.split('\n').filter((l) => /docker-compose\.yml" (up|build)\b/.test(l));
    assert.ok(ups.length > 0);
    for (const l of ups) assert.match(l, / jenkins\)?$/, `${name}: ${l}`);
    assert.ok(text.indexOf('start-test-engine.sh"') > text.lastIndexOf(ups.at(-1)), name);
  }
});

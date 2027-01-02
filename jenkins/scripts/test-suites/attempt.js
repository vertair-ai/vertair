'use strict';

// One attempt of one suite (REQ-07, REQ-08): its own network, its services
// and their readiness, the suite's container with the addresses of the
// services, the tested commit's files, the result file and the log, and the
// removal of all of it when the attempt ends, also after a failure.
//
// Every container gets its settings by name and value (`--env NAME=value`)
// and nothing else of the pipeline: no mount, no published port, no fixed
// name, no privilege and no credential. Images are pulled without
// credentials: the runner runs no `docker login` and passes no `--config`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { EVIDENCE_DIR, RUN_DIR } = require('./paths');
const { readResults } = require('./results');
const { LABEL_RUN, LABEL_EXPIRES } = require('./engine');

const READY_INTERVAL_MS = 2000;
const RESULTS_DIR_IN_CONTAINER = '/vertair-results';
const RESULTS_FILE_IN_CONTAINER = `${RESULTS_DIR_IN_CONTAINER}/results.txt`;
const WORKDIR = '/work';

// The causes of REQ-07, word for word.
const CAUSE = {
  notReady: (suite, service, seconds) => `service ${suite}/${service} did not become ready within ${seconds} seconds`,
  image: (image, error) => `image ${image} could not be started: ${error}`,
  copy: () => 'the checkout could not be copied into the test engine',
  // No requirement gives this one's text; see the pull request.
  network: (error) => `the test engine could not create a network: ${error}`,
};

const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

function labelArgs(labels) {
  return ['--label', `${LABEL_RUN}=${labels.run}`, '--label', `${LABEL_EXPIRES}=${labels.expires}`];
}

function memoryArgs(memoryMiB) {
  return ['--memory', `${memoryMiB}m`, '--memory-swap', `${memoryMiB}m`];
}

function envArgs(entries) {
  const out = [];
  for (const [name, value] of entries) out.push('--env', `${name}=${value}`);
  return out;
}

// The settings of a suite's container, and nothing else (REQ-07, REQ-08).
function suiteEnv(suite, number) {
  const entries = (suite.services || []).map((s) => [s.addressSetting, `${s.name}:${s.port}`]);
  entries.push(['VERTAIR_TEST_RESULTS', RESULTS_FILE_IN_CONTAINER]);
  entries.push(['VERTAIR_TEST_ATTEMPT', String(number)]);
  return entries;
}

// The whole argument list of `docker run -d` for a service, `run` included.
function serviceArgs(service, { network, labels }) {
  return [
    'run',
    '-d',
    '--network',
    network,
    '--network-alias',
    service.name,
    ...labelArgs(labels),
    ...memoryArgs(service.memoryMiB),
    ...envArgs(Object.entries(service.environment || {})),
    service.image,
  ];
}

// The whole argument list of `docker create` for a suite, `create` included.
function suiteArgs(suite, { network, number, labels }) {
  return [
    'create',
    '--network',
    network,
    ...labelArgs(labels),
    ...memoryArgs(suite.memoryMiB),
    '--workdir',
    WORKDIR,
    ...envArgs(suiteEnv(suite, number)),
    suite.image,
    'sh',
    '-c',
    suite.command,
  ];
}

function firstLine(text) {
  const line = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    // The client says this before each pull; the error follows it.
    .find((l) => l !== '' && !/^Unable to find image '.*' locally$/.test(l));
  return line || 'no error was reported';
}

function isFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile();
}

function idOf(result) {
  return String(result.stdout || '').trim().split('\n').pop().trim();
}

// A tar stream holding one empty folder that every user may write to.
function emptyFolderTar(name) {
  const header = Buffer.alloc(512, 0);
  const put = (text, offset, length) => header.write(text, offset, length, 'ascii');
  const octal = (n, length) => n.toString(8).padStart(length - 1, '0') + '\0';
  put(`${name}/`, 0, 100);
  put(octal(0o777, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(0, 12), 124, 12);
  put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  put('        ', 148, 8);
  put('5', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return Buffer.concat([header, Buffer.alloc(1024, 0)]);
}

// Streams `git archive` of the commit into the container. Resolves to true
// when both the archive and the copy succeed.
async function copyCommit(engine, container, commit, cwd, { prefix, destination }) {
  const args = ['archive', '--format=tar'];
  if (prefix) args.push(`--prefix=${prefix}`);
  args.push(commit);
  const git = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const gitDone = new Promise((resolve) => {
    git.on('error', () => resolve(1));
    git.on('close', (code) => resolve(code));
  });
  git.stderr.resume();
  const copied = await engine.docker(['cp', '-', `${container}:${destination}`], { input: git.stdout });
  git.stdout.resume();
  const gitCode = await gitDone;
  return { ok: copied.code === 0 && gitCode === 0, copied };
}

function missingWorkdir(result) {
  return /no such file or directory|could not find the file/i.test(`${result.stderr || ''}`);
}

async function waitReady(engine, suite, service, id, clock) {
  const limitMs = service.readyTimeoutSeconds * 1000;
  const start = clock.now();
  for (;;) {
    const check = await engine.docker(['exec', id, 'sh', '-c', service.ready]);
    if (check.code === 0) return true;
    if (clock.now() - start >= limitMs) return false;
    await clock.sleep(READY_INTERVAL_MS);
  }
}

// One attempt of one suite. Resolves to
// {number, exitCode, durationSeconds, results, timedOut, infra, log}.
async function runAttempt({ engine, suite, commit, number, labels, cwd = process.cwd(), clock = realClock }) {
  const started = clock.now();
  const logName = `${suite.name}-${number}.log`;
  const logFile = path.join(cwd, EVIDENCE_DIR, logName);
  const resultFile = path.join(cwd, RUN_DIR, 'results', `${suite.name}-${number}.txt`);
  const outcome = { number, exitCode: null, durationSeconds: 0, results: null, timedOut: false, infra: null, log: logName };

  const network = `vertair-test-${crypto.randomBytes(6).toString('hex')}`;
  let networkCreated = false;
  const containers = [];

  try {
    const created = await engine.docker(['network', 'create', ...labelArgs(labels), network]);
    if (created.code !== 0) {
      outcome.infra = CAUSE.network(firstLine(created.stderr));
      return outcome;
    }
    networkCreated = true;

    for (const service of suite.services || []) {
      const ranService = await engine.docker(serviceArgs(service, { network, labels }));
      const id = idOf(ranService);
      if (id && ranService.code === 0) containers.push(id);
      if (ranService.code !== 0 || !id) {
        outcome.infra = CAUSE.image(service.image, firstLine(ranService.stderr));
        return outcome;
      }
    }
    for (const [i, service] of (suite.services || []).entries()) {
      if (!(await waitReady(engine, suite, service, containers[i], clock))) {
        outcome.infra = CAUSE.notReady(suite.name, service.name, service.readyTimeoutSeconds);
        return outcome;
      }
    }

    const createdSuite = await engine.docker(suiteArgs(suite, { network, number, labels }));
    const container = idOf(createdSuite);
    if (createdSuite.code === 0 && container) containers.push(container);
    if (createdSuite.code !== 0 || !container) {
      outcome.infra = CAUSE.image(suite.image, firstLine(createdSuite.stderr));
      return outcome;
    }

    let copy = await copyCommit(engine, container, commit, cwd, { destination: WORKDIR });
    if (!copy.ok && missingWorkdir(copy.copied)) {
      // The engine refuses to copy into a folder that does not exist yet.
      copy = await copyCommit(engine, container, commit, cwd, { prefix: 'work/', destination: '/' });
    }
    if (!copy.ok) {
      outcome.infra = CAUSE.copy();
      return outcome;
    }
    const folder = await engine.docker(['cp', '-', `${container}:/`], {
      input: emptyFolderTar(RESULTS_DIR_IN_CONTAINER.slice(1)),
    });
    if (folder.code !== 0) {
      outcome.infra = CAUSE.copy();
      return outcome;
    }

    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const ran = await engine.docker(['start', '-a', container], { logFile });
    outcome.exitCode = ran.code;

    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.rmSync(resultFile, { force: true });
    const out = await engine.docker(['cp', `${container}:${RESULTS_FILE_IN_CONTAINER}`, resultFile]);
    // The suite made this path. Only a real file is read: a link could lead to
    // a file of the controller.
    outcome.results = out.code === 0 && isFile(resultFile) ? readResults(resultFile) : null;
    return outcome;
  } finally {
    for (const id of containers) {
      await engine.docker(['rm', '-f', '-v', id]).catch(() => {});
    }
    if (networkCreated) await engine.docker(['network', 'rm', network]).catch(() => {});
    outcome.durationSeconds = Math.round((clock.now() - started) / 1000);
  }
}

module.exports = { serviceArgs, suiteArgs, runAttempt, READY_INTERVAL_MS };

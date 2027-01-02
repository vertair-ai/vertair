'use strict';

// The container engine's command, `docker`, for the declared test suites.
//
// `createEngine('test')` talks to the pipeline's own test engine over TLS
// (REQ-06). `createEngine('host')` uses the host's socket. Neither passes the
// controller's environment on (REQ-08): the command gets only the settings
// named here, so no credential of the install reaches the engine's client,
// and no container inherits one.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TEST_ENGINE_ADDRESS = 'tcp://test-engine:2376';
const TEST_ENGINE_CERT_PATH = '/test-engine-certs/client';
const NO_CONFIG = '/nonexistent/docker-config';
const TEST_ENGINE_CONTAINER = 'vertair-test-engine';
const LABEL_RUN = 'dev.vertair.test-run';
const LABEL_EXPIRES = 'dev.vertair.test-expires';

function engineEnv(target) {
  const env = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (target === 'test') {
    env.DOCKER_HOST = TEST_ENGINE_ADDRESS;
    env.DOCKER_TLS_VERIFY = '1';
    env.DOCKER_CERT_PATH = TEST_ENGINE_CERT_PATH;
    // Images are pulled without credentials, also when the controller's home
    // folder holds a client configuration with a registry login.
    env.DOCKER_CONFIG = NO_CONFIG;
  }
  return env;
}

// Runs `docker <argv>` with exactly `env`. `input` is a readable stream or a
// Buffer piped into the command. With `logFile`, the command's output and
// error streams go to that file and `stdout`/`stderr` stay empty.
function runDocker(argv, { env, input, logFile } = {}) {
  return new Promise((resolve) => {
    let fd = null;
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fd = fs.openSync(logFile, 'w');
    }
    const out = fd === null ? 'pipe' : fd;
    let child;
    try {
      child = spawn('docker', argv, { env, stdio: [input ? 'pipe' : 'ignore', out, out] });
    } catch (err) {
      if (fd !== null) fs.closeSync(fd);
      resolve({ code: 127, stdout: '', stderr: err.message });
      return;
    }
    const stdout = [];
    const stderr = [];
    if (child.stdout) child.stdout.on('data', (d) => stdout.push(d));
    if (child.stderr) child.stderr.on('data', (d) => stderr.push(d));
    if (input) {
      child.stdin.on('error', () => {});
      if (Buffer.isBuffer(input) || typeof input === 'string') child.stdin.end(input);
      else input.pipe(child.stdin);
    }
    let done = false;
    const finish = (code, extra) => {
      if (done) return;
      done = true;
      if (fd !== null) fs.closeSync(fd);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8') + (extra || ''),
      });
    };
    child.on('error', (err) => finish(127, err.message));
    child.on('close', (code, signal) => finish(code === null ? 128 + (signal ? 15 : 0) : code));
  });
}

// {docker(argv, {input, logFile})}, resolving to {code, stdout, stderr}.
// `run(argv, {env, input, logFile})` replaces the real command in tests.
function createEngine(target, { run = runDocker } = {}) {
  if (target !== 'test' && target !== 'host') throw new Error(`unknown engine target: ${target}`);
  const env = engineEnv(target);
  return {
    docker(argv, { input, logFile } = {}) {
      return Promise.resolve(run(argv.slice(), { env: { ...env }, input, logFile }));
    },
  };
}

module.exports = {
  createEngine,
  TEST_ENGINE_ADDRESS,
  TEST_ENGINE_CERT_PATH,
  TEST_ENGINE_CONTAINER,
  LABEL_RUN,
  LABEL_EXPIRES,
};

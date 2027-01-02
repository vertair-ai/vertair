'use strict';

// A stand-in for the engine's command, `docker`, for the tests of the declared
// test suites. Nothing here starts a container or reaches the network.
//
// `createFakeEngine(handler)` returns {run, calls}. `run` goes into
// `createEngine(target, {run})`. Each call is recorded in `calls` as
// {argv, env, input, logFile}, `input` the piped bytes as a Buffer or null.
//
// `handler(argv, {input, logFile, call})` may be async and returns nothing for
// the default answer, or an answer with any of:
//   code, stdout, stderr — the command's result (code defaults to 0);
//   log      — text written to `logFile`;
//   file     — text written to the destination of a `docker cp` out of a
//              container (the engine's file that the runner copies out);
//   delayMs  — a real delay before the answer.
// The default answer succeeds, and gives an id for `network create`, `run -d`
// and `create`.

const fs = require('node:fs');
const path = require('node:path');

function collect(input) {
  if (!input) return Promise.resolve(null);
  if (Buffer.isBuffer(input)) return Promise.resolve(input);
  if (typeof input === 'string') return Promise.resolve(Buffer.from(input));
  return new Promise((resolve, reject) => {
    const parts = [];
    input.on('data', (d) => parts.push(Buffer.from(d)));
    input.on('end', () => resolve(Buffer.concat(parts)));
    input.on('error', reject);
  });
}

function createFakeEngine(handler = () => undefined) {
  const calls = [];
  let next = 0;
  const newId = (kind) => `fake-${kind}-${String(++next).padStart(4, '0')}`;

  async function run(argv, { env, input, logFile } = {}) {
    const bytes = await collect(input);
    const call = { argv: argv.slice(), env: { ...env }, input: bytes, logFile: logFile || null };
    calls.push(call);
    let answer = await handler(argv, { input: bytes, logFile, call });
    if (answer === undefined || answer === null) {
      if (argv[0] === 'network' && argv[1] === 'create') answer = { stdout: `${newId('network')}\n` };
      else if (argv[0] === 'run' && argv.includes('-d')) answer = { stdout: `${newId('service')}\n` };
      else if (argv[0] === 'create') answer = { stdout: `${newId('suite')}\n` };
      else answer = {};
    }
    if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
    if (answer.file !== undefined && argv[0] === 'cp' && argv[2]) {
      fs.mkdirSync(path.dirname(argv[2]), { recursive: true });
      fs.writeFileSync(argv[2], answer.file);
    }
    let stdout = answer.stdout || '';
    let stderr = answer.stderr || '';
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, (answer.log || '') + stdout + stderr);
      stdout = '';
      stderr = '';
    }
    return { code: answer.code === undefined ? 0 : answer.code, stdout, stderr };
  }

  return { run, calls };
}

module.exports = { createFakeEngine };

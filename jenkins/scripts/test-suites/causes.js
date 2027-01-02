'use strict';

// The causes of an infrastructure failure (REQ-12) that this track owns, and
// the file that marks one: `test-evidence/infrastructure`, one line, the
// run's first cause. The image, readiness and copy causes are the attempt's
// (S/attempt.js); the space line and the full disk are S/space.js's.

const fs = require('node:fs');
const path = require('node:path');
const { EVIDENCE_DIR } = require('./paths');

const INFRASTRUCTURE_FILE = 'infrastructure';

// The engine does not answer, word for word (REQ-12).
const ENGINE_CAUSE = 'the test engine did not answer at test-engine:2376';

// The docker client's ways of saying that it reached no engine: the engine's
// name did not resolve, the connection was refused or timed out, or the client
// itself could not start (code 127 from the runner's spawn).
const NO_ANSWER = [
  /cannot connect to the docker daemon/i,
  /error during connect/i,
  /connection refused/i,
  /no such host/i,
  /i\/o timeout/i,
  /connection reset/i,
  /network is unreachable/i,
  /ENOENT/,
];

// True when an engine call's answer, {code, stdout, stderr}, says that the
// engine could not be reached.
function isNoAnswer(answer) {
  if (!answer || answer.code === 0) return false;
  if (answer.code === 127) return true;
  return NO_ANSWER.some((re) => re.test(String(answer.stderr || '')));
}

// Wraps an engine so that the first call's answer is kept. `noAnswer()` is
// true when that first call could not reach the engine.
function watchFirstCall(engine) {
  let first = null;
  const watched = {
    ...engine,
    async docker(argv, options) {
      const answer = await engine.docker(argv, options);
      if (first === null) first = answer;
      return answer;
    },
    noAnswer: () => isNoAnswer(first),
  };
  return watched;
}

// Writes test-evidence/infrastructure: one line, the cause.
function writeInfrastructure(cwd, cause) {
  const file = path.join(cwd, EVIDENCE_DIR, INFRASTRUCTURE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${cause}\n`);
  return file;
}

module.exports = { writeInfrastructure, isNoAnswer, watchFirstCall, ENGINE_CAUSE, INFRASTRUCTURE_FILE };

'use strict';

// `unlock`: Test's `post { always }` calls it. Removes the full-run lock
// (REQ-10) when this build holds it, and leaves another build's lock alone.
// Exit 0.

const { EXIT } = require('../paths');
const { releaseLock } = require('../lock');

async function main(_args, env = {}) {
  try {
    releaseLock({ home: env.JENKINS_HOME, buildTag: env.BUILD_TAG });
  } catch (err) {
    process.stderr.write(`test-suites: unlock: ${String((err && err.message) || err).replace(/\s*\n\s*/g, ' ')}\n`);
  }
  return EXIT.PASSED;
}

module.exports = { main };

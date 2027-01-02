#!/usr/bin/env node
'use strict';

// The runner of declared test suites. The build file calls it the way it
// calls tested-tree.sh, from the root of the checkout:
//
//   node test-suites.js <command> [<args>…]
//
// Each command lives in test-suites/commands/<command>.js and exports
// main(args, env), a promise of the exit code. With no command, the entry
// prints its usage and exits 0: `npm test` in jenkins/ runs this file as a
// test file, because Node's default patterns include `test-*.js`.

const fs = require('node:fs');
const path = require('node:path');
const { EXIT } = require('./test-suites/paths');

const USAGE = [
  'Usage: node test-suites.js <command> [<args>…]',
  'Commands: reset, validate [<file>], scope, plan, limit, lock, run, unlock, clean, sweep, skipped',
].join('\n');

async function main(argv, env) {
  const [command, ...args] = argv;
  if (command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT.PASSED;
  }
  const file = path.join(__dirname, 'test-suites', 'commands', `${command}.js`);
  if (!/^[a-z]+$/.test(command) || !fs.existsSync(file)) {
    process.stderr.write(`test-suites: unknown command: ${command}\n${USAGE}\n`);
    return EXIT.USAGE;
  }
  try {
    return await require(file).main(args, env);
  } catch (err) {
    const message = String((err && err.message) || err).replace(/\s*\n\s*/g, ' ');
    process.stderr.write(`test-suites: ${command}: ${message}\n`);
    return EXIT.INTERNAL;
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };

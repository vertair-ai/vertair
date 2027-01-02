'use strict';

// `validate [<file>]`: validates a declaration file, by default
// vertair-test-suites.json in the current folder, and prints REQ-02's lines
// when it is invalid. Exit 0 valid, 2 invalid.

const fs = require('node:fs');
const path = require('node:path');
const { DECLARATION_FILE, EXIT } = require('../paths');
const { parseDeclaration, invalidLines } = require('../declaration');

async function main(args, _env, { cwd = process.cwd(), out = process.stdout } = {}) {
  if (args.length > 1) {
    process.stderr.write('Usage: node test-suites.js validate [<file>]\n');
    return EXIT.USAGE;
  }
  const file = path.resolve(cwd, args[0] || DECLARATION_FILE);
  const result = parseDeclaration(fs.readFileSync(file, 'utf8'));
  if (!result.ok) {
    out.write(`${invalidLines(result.errors).join('\n')}\n`);
    return EXIT.INVALID;
  }
  const n = result.declaration.suites.length;
  out.write(`Declared suites: the declaration is valid, with ${n} suite${n === 1 ? '' : 's'}.\n`);
  return EXIT.PASSED;
}

module.exports = { main };

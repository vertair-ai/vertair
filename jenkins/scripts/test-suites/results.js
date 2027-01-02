'use strict';

// A suite's result file (REQ-01): one line per test, `pass <name>`,
// `fail <name>` or `skip <name>`, the name the rest of the line. Any other
// line counts as unreadable.

const fs = require('node:fs');

const LINE = /^(pass|fail|skip) (.+)$/;

function parseResults(text) {
  const out = { passed: 0, failed: 0, skipped: 0, failing: [], unreadable: 0 };
  const lines = String(text).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const m = LINE.exec(line);
    if (!m) {
      out.unreadable += 1;
    } else if (m[1] === 'pass') {
      out.passed += 1;
    } else if (m[1] === 'fail') {
      out.failed += 1;
      out.failing.push(m[2]);
    } else {
      out.skipped += 1;
    }
  }
  return out;
}

// parseResults of the file, or null when it does not exist.
function readResults(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return parseResults(text);
}

module.exports = { parseResults, readResults };

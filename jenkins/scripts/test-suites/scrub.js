'use strict';

// The removal of secrets (REQ-14). Jenkins masks only bound credentials, and
// `GITHUB_TOKEN` is not one. Before the runner writes a log or prints a line,
// it replaces each value of the controller's environment whose name is
// `GITHUB_TOKEN` or `JENKINS_ADMIN_PASSWORD`, or ends with `TOKEN`,
// `PASSWORD`, `SECRET` or `KEY`, and is at least 8 characters long, with
// `[removed]`.

const fs = require('node:fs');

const REMOVED = '[removed]';
const MIN_LENGTH = 8;
const NAMES = new Set(['GITHUB_TOKEN', 'JENKINS_ADMIN_PASSWORD']);
const SUFFIXES = ['TOKEN', 'PASSWORD', 'SECRET', 'KEY'];

const isSecretName = (name) => NAMES.has(name) || SUFFIXES.some((s) => name.endsWith(s));

// The values to remove, each once, longest first, so that a value that holds
// another is removed whole.
function secretValues(env = process.env) {
  const values = new Set();
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value === 'string' && value.length >= MIN_LENGTH && isSecretName(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

// The text with each value replaced by `[removed]`, longest first.
function scrub(text, values) {
  let out = String(text);
  const sorted = [...(values || [])].sort((a, b) => b.length - a.length);
  for (const value of sorted) {
    if (value) out = out.split(value).join(REMOVED);
  }
  return out;
}

// Every string of a JSON-like value, scrubbed, so that a value is removed
// before JSON's escaping could change its form.
function scrubValue(value, values) {
  if (typeof value === 'string') return scrub(value, values);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(v, values)]));
  }
  return value;
}

// Scrubs a file in place. Does nothing when there is no such file.
function scrubFile(file, values) {
  if (!values || values.length === 0) return;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const clean = scrub(text, values);
  if (clean !== text) fs.writeFileSync(file, clean);
}

// A writer that scrubs every text before it reaches `out`.
function scrubbingWriter(out, values) {
  return { write: (text) => out.write(scrub(text, values)) };
}

module.exports = { secretValues, scrub, scrubValue, scrubFile, scrubbingWriter, REMOVED };

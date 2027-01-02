'use strict';

// vertair-test-suites.json: reading, validation and defaults (REQ-01, REQ-02).
//
// parseDeclaration collects every invalid field, not only the first. A field
// that is present is reported in the file's order; a required field that is
// missing is reported after the present fields of its object. A repeated name
// or setting is reported on the later field, naming the earlier one.

const { execFileSync } = require('node:child_process');
const { patternError } = require('./patterns');
const { DECLARATION_FILE } = require('./paths');

const FIRST_LINE = 'Declared suites: the declaration is invalid. No suite ran.';
const MAX_FIELD_LINES = 20;

const NAME_FORM = /^[a-z0-9][a-z0-9-]*$/;
const SETTING_FORM = /^[A-Z_][A-Z0-9_]*$/;
const ENV_NAME_FORM = /^[A-Za-z_][A-Za-z0-9_]*$/;

const REASON = {
  name: 'must be lowercase letters, digits and hyphens, starting with a letter or a digit',
  setting: 'must be uppercase letters, digits and _, not starting with a digit',
  vertair: 'must not start with VERTAIR_',
  image: 'must be an image reference with no spaces',
};

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function charCount(s) {
  return [...s].length;
}

// Each checker returns a reason, or null when the value is valid.

function str(max) {
  return (v) => {
    if (typeof v !== 'string') return 'must be a string';
    const n = charCount(v);
    if (n < 1 || n > max) return `must be 1 to ${max} characters`;
    return null;
  };
}

function whole(min, max) {
  return (v) => {
    if (typeof v !== 'number' || !Number.isInteger(v)) return 'must be a whole number';
    if (v < min || v > max) return `must be between ${min} and ${max}`;
    return null;
  };
}

function name(v) {
  return str(40)(v) || (NAME_FORM.test(v) ? null : REASON.name);
}

function image(v) {
  return str(255)(v) || (/\s/.test(v) ? REASON.image : null);
}

function addressSetting(v) {
  return (
    str(64)(v) ||
    (SETTING_FORM.test(v) ? null : REASON.setting) ||
    (v.startsWith('VERTAIR_') ? REASON.vertair : null)
  );
}

// A validation context: the errors so far, in the order they were found.
function collector() {
  const errors = [];
  return {
    errors,
    add(field, reason) {
      errors.push({ field, reason });
    },
  };
}

function at(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  return base ? `${base}.${key}` : key;
}

// Validates one object against its field specification. `spec` maps each
// known field, in the table's order, to {required, check, default}. `check`
// is (value, field, ctx) => reason or null; it may add nested errors itself.
function checkObject(value, field, spec, ctx) {
  if (!isObject(value)) {
    ctx.add(field || '(root)', 'must be an object');
    return null;
  }
  const out = {};
  let ok = true;
  for (const key of Object.keys(value)) {
    const f = at(field, key);
    const s = Object.hasOwn(spec, key) ? spec[key] : null;
    if (!s) {
      ctx.add(f, 'is not a known field');
      ok = false;
      continue;
    }
    const before = ctx.errors.length;
    const result = s.check(value[key], f, ctx);
    if (result && typeof result === 'object' && 'reason' in result) {
      if (result.reason) {
        ctx.add(f, result.reason);
        ok = false;
      } else {
        out[key] = result.value;
      }
    } else if (typeof result === 'string') {
      ctx.add(f, result);
      ok = false;
    } else {
      out[key] = value[key];
    }
    if (ctx.errors.length !== before) ok = false;
  }
  for (const [key, s] of Object.entries(spec)) {
    if (Object.hasOwn(value, key)) continue;
    if (s.required) {
      ctx.add(at(field, key), 'is required');
      ok = false;
    }
  }
  if (!ok) return null;
  const ordered = {};
  for (const [key, s] of Object.entries(spec)) {
    if (key in out) ordered[key] = out[key];
    else if ('default' in s) ordered[key] = typeof s.default === 'function' ? s.default() : s.default;
  }
  return ordered;
}

// A list of `min` to `max` entries, each checked by `entry(value, field, ctx)`,
// which returns {reason} / {value} as checkObject reads it.
function list(min, max, entry) {
  return (v, field, ctx) => {
    if (!Array.isArray(v)) return { reason: 'must be a list' };
    let reason = null;
    if (v.length < min || v.length > max) reason = `must hold ${min} to ${max} entries`;
    if (reason) ctx.add(field, reason);
    const values = [];
    let ok = !reason;
    v.forEach((item, i) => {
      const before = ctx.errors.length;
      const r = entry(item, at(field, i), ctx, values);
      if (r && r.reason) ctx.add(at(field, i), r.reason);
      if (ctx.errors.length !== before) ok = false;
      values.push(r ? r.value : undefined);
    });
    return ok ? { reason: null, value: values } : { reason: null, value: undefined };
  };
}

function pattern(v) {
  if (typeof v !== 'string') return { reason: 'must be a string' };
  const rule = patternError(v);
  if (rule) return { reason: `"${v}" is not a valid path pattern: ${rule}` };
  return { value: v };
}

// Adds a `repeats` error when `value` was already seen in `seen` (a Map of
// value to the earlier field's path).
function unique(seen, value, field, ctx) {
  if (seen.has(value)) {
    ctx.add(field, `repeats "${value}" of ${seen.get(value)}`);
    return false;
  }
  seen.set(value, field);
  return true;
}

function environment(v, field, ctx) {
  if (!isObject(v)) return { reason: 'must be an object' };
  const keys = Object.keys(v);
  let ok = true;
  if (keys.length > 50) {
    ctx.add(field, 'must hold 0 to 50 entries');
    ok = false;
  }
  for (const key of keys) {
    const f = at(field, key);
    // REQ-02 has one reason for a setting name of the wrong form; it is used
    // here too, although these names may also hold lowercase letters.
    let reason = charCount(key) < 1 || charCount(key) > 64 ? 'must be 1 to 64 characters' : null;
    if (!reason && !ENV_NAME_FORM.test(key)) reason = REASON.setting;
    // A value may be empty: the table limits only its length.
    if (!reason && v[key] !== '') reason = str(1000)(v[key]);
    if (reason) {
      ctx.add(f, reason);
      ok = false;
    }
  }
  return ok ? { reason: null, value: { ...v } } : { reason: null, value: undefined };
}

function serviceSpec(names, settings) {
  return {
    name: {
      required: true,
      check: (v, f, ctx) => name(v) || (unique(names, v, f, ctx), null) || { value: v },
    },
    image: { required: true, check: image },
    port: { required: true, check: whole(1, 65535) },
    addressSetting: {
      required: true,
      check: (v, f, ctx) => addressSetting(v) || (unique(settings, v, f, ctx), null) || { value: v },
    },
    ready: { required: true, check: str(1000) },
    readyTimeoutSeconds: { check: whole(5, 600), default: 120 },
    memoryMiB: { check: whole(64, 16384), default: 512 },
    environment: { check: environment, default: () => ({}) },
  };
}

function suiteSpec(suiteNames) {
  const serviceNames = new Map();
  const settings = new Map();
  return {
    name: {
      required: true,
      check: (v, f, ctx) => name(v) || (unique(suiteNames, v, f, ctx), null) || { value: v },
    },
    image: { required: true, check: image },
    command: { required: true, check: str(2000) },
    paths: { required: true, check: list(1, 200, pattern) },
    timeoutMinutes: { check: whole(1, 240), default: 30 },
    memoryMiB: { check: whole(64, 65536), default: 1024 },
    diskMiB: { check: whole(64, 262144), default: 2048 },
    services: {
      check: list(0, 5, (item, f, ctx) => {
        const value = checkObject(item, f, serviceSpec(serviceNames, settings), ctx);
        return { value };
      }),
      default: () => [],
    },
  };
}

function rootSpec() {
  const suiteNames = new Map();
  return {
    shared: { check: list(0, 200, pattern), default: () => [] },
    noSuite: { check: list(0, 200, pattern), default: () => [] },
    suites: {
      required: true,
      check: list(1, 50, (item, f, ctx) => ({ value: checkObject(item, f, suiteSpec(suiteNames), ctx) })),
    },
  };
}

// {ok: true, declaration} with the defaults applied, or {ok: false, errors}.
function parseDeclaration(text) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch (err) {
    return {
      ok: false,
      errors: [{ field: '(root)', reason: `the file is not valid JSON (${err.message})` }],
    };
  }
  const ctx = collector();
  const declaration = checkObject(data, '', rootSpec(), ctx);
  if (ctx.errors.length || !declaration) return { ok: false, errors: ctx.errors };
  return { ok: true, declaration };
}

// The lines REQ-02 prints for an invalid declaration.
function invalidLines(errors) {
  const lines = [FIRST_LINE];
  for (const e of errors.slice(0, MAX_FIELD_LINES)) {
    lines.push(`${DECLARATION_FILE}: ${e.field}: ${e.reason}.`);
  }
  if (errors.length > MAX_FIELD_LINES) {
    lines.push(`… and ${errors.length - MAX_FIELD_LINES} more invalid fields.`);
  }
  return lines;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

// The declaration of a commit: {present: false}, or {present: true} with the
// fields of parseDeclaration. A commit that cannot be read throws.
function readDeclarationAt(commit, { cwd } = {}) {
  let resolved;
  try {
    resolved = git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], cwd).toString().trim();
  } catch (err) {
    throw new Error(`cannot read commit ${commit}`);
  }
  const entry = git(['ls-tree', '--full-tree', resolved, '--', DECLARATION_FILE], cwd).toString().trim();
  if (!entry) return { present: false };
  const text = git(['show', `${resolved}:${DECLARATION_FILE}`], cwd).toString('utf8');
  return { present: true, ...parseDeclaration(text) };
}

module.exports = { parseDeclaration, invalidLines, readDeclarationAt, FIRST_LINE };

'use strict';

// The removal of a run's objects in the test engine (REQ-07): the containers
// with their volumes, the networks and the volumes that carry the run's
// label, and every object whose expiry label has passed.
//
// Each function resolves to {removed, error}: `removed` the ids and names it
// removed, `error` the first line of the engine's error when the engine did
// not answer a listing, otherwise null. They never reject.

const { LABEL_RUN, LABEL_EXPIRES } = require('./engine');

const KINDS = [
  // The containers first: a network or a volume still in use is not removed.
  { kind: 'container', list: ['ps', '-a'], remove: (ids) => ['rm', '-f', '-v', ...ids] },
  { kind: 'network', list: ['network', 'ls'], remove: (ids) => ['network', 'rm', ...ids] },
  { kind: 'volume', list: ['volume', 'ls'], remove: (ids) => ['volume', 'rm', '-f', ...ids] },
];

// Volumes are named; containers and networks have ids.
function idField(kind) {
  return kind === 'volume' ? '{{.Name}}' : '{{.ID}}';
}

function firstLine(text, fallback) {
  const line = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  return line || fallback;
}

async function call(engine, argv) {
  try {
    return await engine.docker(argv);
  } catch (err) {
    return { code: 1, stdout: '', stderr: String((err && err.message) || err) };
  }
}

function failure(result) {
  return firstLine(result.stderr, `the test engine did not answer (exit ${result.code})`);
}

async function removeEach(engine, spec, ids, removed) {
  if (ids.length === 0) return null;
  const result = await call(engine, spec.remove(ids));
  if (result.code !== 0) return failure(result);
  removed.push(...ids.map((id) => ({ kind: spec.kind, id })));
  return null;
}

// Removes every container, network and volume labelled
// `dev.vertair.test-run=<buildTag>`.
async function cleanRun(engine, buildTag) {
  const removed = [];
  let error = null;
  for (const spec of KINDS) {
    const listed = await call(engine, [...spec.list, '--filter', `label=${LABEL_RUN}=${buildTag}`, '--format', idField(spec.kind)]);
    if (listed.code !== 0) return { removed, error: failure(listed) };
    const ids = lines(listed.stdout);
    error = error || (await removeEach(engine, spec, ids, removed));
  }
  return { removed, error };
}

// Removes every container, network and volume whose
// `dev.vertair.test-expires` value, in seconds since 1970, has passed.
async function sweepExpired(engine, nowSeconds) {
  const removed = [];
  let error = null;
  for (const spec of KINDS) {
    const format = `${idField(spec.kind)} {{.Label "${LABEL_EXPIRES}"}}`;
    const listed = await call(engine, [...spec.list, '--filter', `label=${LABEL_EXPIRES}`, '--format', format]);
    if (listed.code !== 0) return { removed, error: failure(listed) };
    const ids = [];
    for (const line of lines(listed.stdout)) {
      const [id, value] = line.split(/\s+/);
      const expires = Number(value);
      // A value that is not a number is not ours to judge: it stays.
      if (id && /^\d+$/.test(value || '') && expires < nowSeconds) ids.push(id);
    }
    error = error || (await removeEach(engine, spec, ids, removed));
  }
  return { removed, error };
}

function lines(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

module.exports = { cleanRun, sweepExpired };

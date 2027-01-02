'use strict';

// The install's one full-run lock (REQ-10): the folder
// $JENKINS_HOME/vertair-full-test-run, created with `mkdir`, which fails when
// it exists, holding holder.json: {"buildTag", "buildUrl", "expiresAt"},
// `expiresAt` in ISO 8601 UTC. Only the build whose `mkdir` succeeds holds the
// lock. A holder whose `expiresAt` has passed is dead, and a waiting build
// takes the lock over.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOCK_DIR = 'vertair-full-test-run';
const HOLDER_FILE = 'holder.json';
// A lock folder without a readable holder.json is one whose builder is still
// writing it, or one whose builder ended between `mkdir` and the write. After
// this long it is the second, and counts as dead.
const UNWRITTEN_GRACE_MS = 10 * 60 * 1000;

const lockPath = (home) => path.join(home, LOCK_DIR);
const toMs = (now) => (now === undefined ? Date.now() : now instanceof Date ? now.getTime() : Number(now));

function readHolder(dir) {
  try {
    const holder = JSON.parse(fs.readFileSync(path.join(dir, HOLDER_FILE), 'utf8'));
    if (holder && typeof holder === 'object' && typeof holder.buildTag === 'string') return holder;
  } catch {
    // Missing or half-written: no holder yet.
  }
  return null;
}

function isDead(dir, holder, nowMs) {
  if (holder) {
    const expires = Date.parse(holder.expiresAt);
    return Number.isFinite(expires) && expires < nowMs;
  }
  try {
    return fs.statSync(dir).mtimeMs + UNWRITTEN_GRACE_MS < nowMs;
  } catch {
    return false;
  }
}

function tryMkdir(dir) {
  try {
    fs.mkdirSync(dir);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

function writeHolder(dir, holder) {
  // Written beside and renamed into place, so a reader never sees half of it.
  const tmp = path.join(dir, `.${HOLDER_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, `${JSON.stringify(holder)}\n`);
  fs.renameSync(tmp, path.join(dir, HOLDER_FILE));
}

// Moves a dead lock aside under a name of its own, then removes it. When the
// folder that was moved turns out to hold a live lock (another build took the
// dead one over in between), it is put back.
function removeDead(dir, nowMs) {
  const aside = `${dir}.dead-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(dir, aside);
  } catch (err) {
    if (err.code === 'ENOENT') return; // Another build moved it first.
    throw err;
  }
  const moved = readHolder(aside);
  if (!isDead(aside, moved, nowMs)) {
    try {
      fs.renameSync(aside, dir);
      return;
    } catch {
      // A third build holds the lock now; the moved one cannot go back.
    }
  }
  fs.rmSync(aside, { recursive: true, force: true });
}

// {held: true} when this build holds the lock now, or {held: false, holder},
// `holder` the current holder's record, or null when it cannot be read yet.
function takeLock({ home, buildTag, buildUrl, expiresAt, now } = {}) {
  if (!home) throw new Error('JENKINS_HOME is not set');
  if (!buildTag) throw new Error('BUILD_TAG is not set');
  const dir = lockPath(home);
  const nowMs = toMs(now);
  const record = { buildTag, buildUrl: buildUrl || null, expiresAt: new Date(expiresAt).toISOString() };

  let took = tryMkdir(dir);
  if (!took) {
    const holder = readHolder(dir);
    if (holder && holder.buildTag === buildTag) return { held: true };
    if (!isDead(dir, holder, nowMs)) return { held: false, holder };
    removeDead(dir, nowMs);
    took = tryMkdir(dir);
    if (!took) return { held: false, holder: readHolder(dir) };
  }
  writeHolder(dir, record);
  return { held: true };
}

// Removes the lock only when holder.json names this build.
// {released: true} or {released: false, holder}.
function releaseLock({ home, buildTag } = {}) {
  if (!home || !buildTag) return { released: false, holder: null };
  const dir = lockPath(home);
  const holder = readHolder(dir);
  if (!holder || holder.buildTag !== buildTag) return { released: false, holder };
  fs.rmSync(dir, { recursive: true, force: true });
  return { released: true };
}

module.exports = { takeLock, releaseLock, readHolder, LOCK_DIR, HOLDER_FILE };

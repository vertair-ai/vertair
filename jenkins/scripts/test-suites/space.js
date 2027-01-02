'use strict';

// The check of free space before a declared run, and of a full disk during
// one (REQ-11).

const { TEST_ENGINE_CONTAINER } = require('./engine');
const { sweepExpired } = require('./clean');

// The test engine's data folder, the one that engine-entrypoint.sh checks is
// on the engine's own disk file.
const ENGINE_DATA_DIR = '/home/rootless/.local/share/docker';
// Below this, a failed attempt is the disk's fault (REQ-11).
const FULL_DISK_MIB = 64;
const PRUNE = ['system', 'prune', '-f', '--filter', 'until=72h'];

// REQ-11's lines, word for word.
const shortLine = (need, free) =>
  `Declared suites: not enough space, nothing was tested. Disk needed ${need.diskMiB} MiB, free ${free.diskMiB} MiB. ` +
  `Memory needed ${need.memoryMiB} MiB, free ${free.memoryMiB} MiB. The clean-up ran once.`;
const fullDiskCause = (freeMiB) => `the test engine's disk is full (${freeMiB} MiB free)`;

// The needs of the suites of the first round: their `diskMiB`, and their
// `memoryMiB` with every `memoryMiB` of their services.
function neededSpace(suites) {
  let diskMiB = 0;
  let memoryMiB = 0;
  for (const suite of suites) {
    diskMiB += suite.diskMiB || 0;
    memoryMiB += suite.memoryMiB || 0;
    for (const service of suite.services || []) memoryMiB += service.memoryMiB || 0;
  }
  return { diskMiB, memoryMiB };
}

const UNITS = {
  b: 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
  kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12,
};

// "512MiB", "1.5GiB", "900kB" → bytes, or null.
function parseSize(text) {
  const m = /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(String(text || ''));
  if (!m) return null;
  const unit = UNITS[m[2].toLowerCase()];
  const value = Number(m[1]);
  if (unit === undefined || !Number.isFinite(value)) return null;
  return value * unit;
}

// The available column of `df -P -m`, in MiB, or null.
function parseDf(stdout) {
  const rows = String(stdout || '').trim().split('\n').slice(1).filter((l) => l.trim() !== '');
  if (rows.length === 0) return null;
  const fields = rows[rows.length - 1].trim().split(/\s+/);
  const available = Number(fields[3]);
  return fields.length >= 4 && Number.isInteger(available) ? available : null;
}

// The limit less the use of `{{.MemUsage}}`, "<use> / <limit>", in whole MiB,
// or null.
function parseMemUsage(stdout) {
  const parts = String(stdout || '').trim().split('\n')[0].split('/');
  if (parts.length !== 2) return null;
  const used = parseSize(parts[0]);
  const limit = parseSize(parts[1]);
  if (used === null || limit === null) return null;
  return Math.max(0, Math.floor((limit - used) / 1024 ** 2));
}

async function call(host, argv) {
  try {
    return await host.docker(argv);
  } catch (err) {
    return { code: 1, stdout: '', stderr: String((err && err.message) || err) };
  }
}

async function freeDisk(host) {
  const r = await call(host, ['exec', TEST_ENGINE_CONTAINER, 'df', '-P', '-m', ENGINE_DATA_DIR]);
  return r.code === 0 ? parseDf(r.stdout) : null;
}

async function freeMemory(host) {
  const r = await call(host, ['stats', '--no-stream', '--format', '{{.MemUsage}}', TEST_ENGINE_CONTAINER]);
  return r.code === 0 ? parseMemUsage(r.stdout) : null;
}

// {diskMiB, memoryMiB}, read through the host's client. An amount that
// cannot be read is null.
async function freeSpace(host) {
  const [diskMiB, memoryMiB] = await Promise.all([freeDisk(host), freeMemory(host)]);
  return { diskMiB, memoryMiB };
}

// An amount that cannot be read is not judged short: the check cannot tell,
// and an engine that does not answer fails the attempts with their own cause.
const isShort = (need, free) =>
  (free.diskMiB !== null && need.diskMiB > free.diskMiB) || (free.memoryMiB !== null && need.memoryMiB > free.memoryMiB);

// REQ-11's line when the space is short after one clean-up, otherwise null.
// The clean-up: every expired run object, then the pipeline's engine clean-up
// once against the test engine.
async function checkSpace({ engine, host, suites, now = Date.now } = {}) {
  const need = neededSpace(suites);
  let free = await freeSpace(host);
  if (!isShort(need, free)) return null;
  await sweepExpired(engine, Math.floor(now() / 1000));
  await call(engine, PRUNE);
  free = await freeSpace(host);
  if (!isShort(need, free)) return null;
  const shown = { diskMiB: free.diskMiB === null ? 'unknown' : free.diskMiB, memoryMiB: free.memoryMiB === null ? 'unknown' : free.memoryMiB };
  return shortLine(need, shown);
}

// The full-disk cause when the engine's free disk is below 64 MiB, otherwise
// null.
async function diskFullCause(host) {
  if (!host) return null;
  const free = await freeDisk(host);
  return free !== null && free < FULL_DISK_MIB ? fullDiskCause(free) : null;
}

module.exports = { neededSpace, freeSpace, checkSpace, diskFullCause, parseMemUsage, parseDf, ENGINE_DATA_DIR, FULL_DISK_MIB };

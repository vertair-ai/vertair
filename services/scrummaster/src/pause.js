'use strict';

// A project's pause after a usage limit (Quota-Aware Dispatch REQ-05), and the
// two rows of the project's activity that it writes (REQ-07).
//
// THE RECORD. At most one Redis string per project, with no expiry, holding
// one JSON object. `{project}` is registry.normalizeProjectName's form, as in
// admission.js's records. Times are ISO 8601 strings in UTC.
//
//   vertair:dispatch:pause:{project}
//     id          the pause's id, derived from the id of the report that
//                 started it (pauseIdOf)
//     startedAt   when that report was handled
//     resetAt     the latest reset time that a report has given
//
// THE ROWS. Core's `recordActivity` command, published as ScrumMaster's other
// commands to Core are. Each source message id derives from the pause's id and
// the kind, so a pause has one row of each kind, however often its reset
// moves and however often ScrumMaster restarts. Core adds nothing for an id it
// has already recorded.
//
//   dispatch-paused    when the pause starts: { startedAt, resetAt }, the
//                      reset known then. Published after the record is
//                      stored, so a report handled again after a stop in
//                      between publishes it again, with the same id.
//   dispatch-resumed   when the pause ends: { startedAt, resetAt, endedAt },
//                      the final reset. Published before the record is
//                      deleted, so an end that stops in between is repeated.
//
// THE QUEUE. Every function here reads and writes the record without taking
// the project's admission queue: the caller already runs inside its
// `inProjectQueue` section, and the queue is not re-entrant, so entering it
// here would wait for ever.
//
// THE TIMERS (REQ-06). Each project with a pause has at most one timer, for
// its reset time. reportLimit sets it when it starts a pause or moves its
// reset; startPauseTimers sets it at start-up for each configured project
// that has a record; endPause clears it. Setting a timer never enters the
// queue. When one fires, one section of the queue reads the record again: with
// no record nothing happens; with a reset still ahead by the present clock
// the timer is set again; otherwise endPause runs, its row first and then the
// removal. The offer of the project's held work starts after that section,
// once, and only when that section ended the pause. A section that fails is
// logged and its timer is set again a minute later. A delay is cut to the
// largest that setTimeout keeps, and a timer that fires early is set again.
// startPauseTimers receives the queue and the offer as `inQueue` and `offer`
// (admission.js's queue and dispatchConsumer.js's offerHeldWork), because
// admission.js requires this module, and a require back would be circular.
// Before startPauseTimers and after stopPauseTimers no timer is set, and a
// section that is still running then sets none and starts no offer.

const redis = require('./redis');
const registry = require('./registry');
const canonicalWorkItems = require('./canonicalWorkItems');

const KIND = Object.freeze({ PAUSED: 'dispatch-paused', RESUMED: 'dispatch-resumed' });

function pauseKey(project) {
  return `vertair:dispatch:pause:${registry.normalizeProjectName(project)}`;
}

const pauseIdOf = reportId => `pause:${reportId}`;
const sourceMessageIdOf = (pause, kind) => `${pause.id}:${kind}`;

// A time as UTC ISO 8601. A value that names no time raises, so that a report
// with an unreadable reset changes no record.
function isoTime(value, name) {
  const time = value instanceof Date ? value : new Date(value);
  if (value === null || value === undefined || value === '' || Number.isNaN(time.getTime())) {
    throw new Error(`pause: ${name} is not a time: ${JSON.stringify(value)}`);
  }
  return time.toISOString();
}

// The project's pause, or null when it has none.
async function readPause(project) {
  const value = await redis.getClient().get(pauseKey(project));
  return value ? JSON.parse(value) : null;
}

async function writePause(project, pause) {
  await redis.getClient().set(pauseKey(project), JSON.stringify(pause));
}

function publishRow(project, pause, kind, occurredAt, detail) {
  return canonicalWorkItems.publishCommand(project, {
    command: 'recordActivity',
    actor: 'system',
    kind,
    occurredAt,
    detail,
    sourceMessageId: sourceMessageIdOf(pause, kind),
  });
}

const publishPaused = (project, pause) => publishRow(project, pause, KIND.PAUSED, pause.startedAt,
  { startedAt: pause.startedAt, resetAt: pause.resetAt });

// One limit report, `reportId` being its id and `resetAt` the reset it gives.
// A reset that is not after `now` changes nothing. With no pause it starts
// one; with a pause it moves the reset later, or changes nothing when the
// reset is not later. A report that started the present pause publishes its
// row again, because a stop may have come between the store and the publish.
// Answers { pause, started, moved }: the pause after the report, or null, and
// whether this report started it or moved its reset.
async function reportLimit(project, { reportId, resetAt }, now) {
  if (typeof reportId !== 'string' || reportId === '') {
    throw new Error(`pause: reportId must be a non-empty text: ${JSON.stringify(reportId)}`);
  }
  const reset = isoTime(resetAt, 'resetAt');
  const at = isoTime(now, 'now');
  const present = await readPause(project);
  if (Date.parse(reset) <= Date.parse(at)) return { pause: present, started: false, moved: false };

  if (!present) {
    const pause = { id: pauseIdOf(reportId), startedAt: at, resetAt: reset };
    await writePause(project, pause);
    setPauseTimer(project, pause.resetAt);
    await publishPaused(project, pause);
    return { pause, started: true, moved: false };
  }

  let pause = present;
  const moved = Date.parse(reset) > Date.parse(present.resetAt);
  if (moved) {
    pause = { ...present, resetAt: reset };
    await writePause(project, pause);
  }
  if (moved) setPauseTimer(project, pause.resetAt);
  if (present.id === pauseIdOf(reportId)) {
    await publishPaused(project, present);
  }
  return { pause, started: false, moved };
}

// Ends the project's pause at `now`: its row first, then the record. Answers
// the pause that ended, or null when there was none.
async function endPause(project, now) {
  const at = isoTime(now, 'now');
  const pause = await readPause(project);
  if (!pause) return null;
  await publishRow(project, pause, KIND.RESUMED, at,
    { startedAt: pause.startedAt, resetAt: pause.resetAt, endedAt: at });
  await redis.getClient().del(pauseKey(project));
  clearPauseTimer(project);
  return pause;
}

// ---------------------------------------------------------------------------
// The timers (REQ-06)
// ---------------------------------------------------------------------------

// setTimeout fires at once for a delay above this.
const MAX_DELAY_MS = 2147483647;
// How long a section that failed waits before it is tried again.
const RETRY_MS = 60 * 1000;

// The present run: { inQueue, offer, now, setTimer, clearTimer }, or null
// before startPauseTimers and after stopPauseTimers.
let run = null;
// Each project's timer, by its normalized name.
const timers = new Map();

function clearPauseTimer(project) {
  const name = registry.normalizeProjectName(project);
  if (!timers.has(name)) return;
  const { timer, owner } = timers.get(name);
  timers.delete(name);
  owner.clearTimer(timer);
}

// Sets the project's one timer to fire `delay` ms from now, in place of any
// it has. Does nothing while no run is present.
function scheduleCheck(project, delay, owner = run) {
  if (!owner || owner !== run) return;
  clearPauseTimer(project);
  const name = registry.normalizeProjectName(project);
  const timer = owner.setTimer(() => {
    if (timers.has(name) && timers.get(name).timer === timer) timers.delete(name);
    checkPause(project, owner);
  }, Math.min(Math.max(delay, 0), MAX_DELAY_MS));
  if (timer && typeof timer.unref === 'function') timer.unref();
  timers.set(name, { timer, owner });
}

function setPauseTimer(project, resetAt, owner = run) {
  if (!owner) return;
  scheduleCheck(project, Date.parse(resetAt) - owner.now(), owner);
}

// The section of a timer that fired: answers whether it ended the pause.
function endIfDue(project, owner) {
  return owner.inQueue(project, async () => {
    const present = await readPause(project);
    if (!present) return false;
    if (Date.parse(present.resetAt) > owner.now()) {
      setPauseTimer(project, present.resetAt, owner);
      return false;
    }
    return !!(await endPause(project, owner.now()));
  });
}

// What a timer does when it fires. Never rejects.
async function checkPause(project, owner, { offer = true } = {}) {
  if (owner !== run) return false;
  let ended;
  try {
    ended = await endIfDue(project, owner);
  } catch (err) {
    console.error(`[pause] ${project}: the pause could not be ended (${err.message}) — tried again in a minute`);
    scheduleCheck(project, RETRY_MS, owner);
    return false;
  }
  if (ended && offer && owner === run) {
    try {
      await owner.offer(project);
    } catch (err) {
      console.error(`[pause] ${project}: the offer after the pause failed (${err.message})`);
    }
  }
  return ended;
}

// Starts the timers: for each configured project that has a record, a timer
// for its reset, or, when the reset has passed, the end of the pause now,
// with no offer, because the start-up offer comes after. `now`, `setTimer`
// and `clearTimer` default to the present clock and the global timers.
async function startPauseTimers({
  inQueue, offer, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
} = {}) {
  if (typeof inQueue !== 'function' || typeof offer !== 'function') {
    throw new Error('pause: startPauseTimers needs inQueue and offer');
  }
  stopPauseTimers();
  const owner = { inQueue, offer, now, setTimer, clearTimer };
  run = owner;
  for (const project of registry.getProjectNames()) {
    try {
      const present = await readPause(project);
      if (!present) continue;
      if (Date.parse(present.resetAt) > owner.now()) setPauseTimer(project, present.resetAt, owner);
      else await checkPause(project, owner, { offer: false });
    } catch (err) {
      console.error(`[pause] ${project}: the pause could not be read at start-up (${err.message}) — tried again in a minute`);
      scheduleCheck(project, RETRY_MS, owner);
    }
  }
}

// Clears every timer. A section that is running may finish, but sets no timer
// and starts no offer.
function stopPauseTimers() {
  run = null;
  for (const name of [...timers.keys()]) clearPauseTimer(name);
}

module.exports = { KIND, pauseKey, readPause, reportLimit, endPause, startPauseTimers, stopPauseTimers };

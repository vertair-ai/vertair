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
    await publishPaused(project, pause);
    return { pause, started: true, moved: false };
  }

  let pause = present;
  const moved = Date.parse(reset) > Date.parse(present.resetAt);
  if (moved) {
    pause = { ...present, resetAt: reset };
    await writePause(project, pause);
  }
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
  return pause;
}

module.exports = { KIND, pauseKey, readPause, reportLimit, endPause };

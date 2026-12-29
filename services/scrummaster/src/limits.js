'use strict';

// A turn that a usage limit stopped (Quota-Aware Dispatch REQ-04, REQ-05): the
// report `{status: 'limited', resetAt}` that gateway.js hands here, after it
// has judged the report as it judges every report.
//
// ONE SECTION. Everything that the report changes is decided and written in
// one section of the project's admission queue, in this order: the pause, the
// hold, its comment, the move to `ready`. Every read comes before the first
// write, so a read that fails changes nothing, and the report, which then
// raises, is delivered and handled again. A repeat of the report finishes
// what is missing and adds nothing: the pause, the hold and its comment are
// keyed to the report's id, and Core changes nothing for a move to the status
// an item has already.
//
// AFTER THE SECTION. Nothing is dispatched, offered or closed inside it,
// because each of those enters the queue itself, and the queue is not
// re-entrant. After it has ended, a verification that has its verdict is
// closed as at the end of any turn, and a report whose reset time had passed
// offers the held work at once.
//
// THE CASES. The pause comes first, whatever the item's case is. The item then
// returns to `ready`, unless:
//
//   - it is at baseline `done` or `cancelled`: nothing more;
//   - the report is not for its latest dispatch: nothing more;
//   - it is a verification with its verdict: nothing more in the section;
//   - an open blocker makes Core refuse `ready`: it keeps its status, and its
//     one hold names the blocker beside the pause (admission.holdLimitStop).

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
const admission = require('./admission');
const pause = require('./pause');
const verifications = require('./verifications');

// streams.publish keeps a dispatch's publish record this long. A latest
// dispatch older than that has lost it, and a report counts as its own.
const PUBLISH_RECORD_MS = 7 * 24 * 60 * 60 * 1000;

const CASES = Object.freeze({
  RETURNED: 'returned',
  BLOCKED: 'blocked',
  FINISHED: 'finished',
  NOT_LATEST: 'not-latest',
  VERDICT: 'verdict',
  RESUMED: 'resumed',
  GONE: 'gone',
});

// Whether the report is for the item's latest dispatch: the latest dispatch's
// publish record holds the envelope id that the report names as its
// correlationId, as reprompt.js compares them. A flight with no latest
// dispatch, because it was rebuilt, and no flight at all, count as a match.
async function isForLatestDispatch(flight, envelope, now) {
  const latest = flight && flight.latestDispatch;
  if (!latest) return true;
  if (now - Date.parse(latest.at) > PUBLISH_RECORD_MS) return true;
  if (!envelope.correlationId) return false;
  return await redis.getClient().get(admission.publishClaim(latest.dispatchId)) === envelope.correlationId;
}

const isFinishedAtBaseline = full => ['done', 'cancelled'].includes(admission.baselineStatus(full));

// The section. Answers what the report did to its item, and whether the
// report started no pause because its reset time had passed.
function applyReport(project, envelope, now) {
  const id = String(envelope.taskId);
  const reportId = envelope.messageId;
  const { resetAt } = envelope.payload || {};
  return admission.inProjectQueue(project, async () => {
    // The reads.
    const full = await canonicalWorkItems.getWorkItem(id, { full: true });
    const flight = (await admission.readFlights(project))[id];
    const forLatest = await isForLatestDispatch(flight, envelope, now.getTime());
    const verdict = full && !isFinishedAtBaseline(full) && forLatest ? await verifications.readVerdict(full) : null;

    // The pause, first in every case.
    const report = await pause.reportLimit(project, { reportId, resetAt }, now);
    const passed = Date.parse(resetAt) <= now.getTime();

    let outcome;
    if (!full) outcome = CASES.GONE;
    else if (isFinishedAtBaseline(full)) outcome = CASES.FINISHED;
    else if (!forLatest) outcome = CASES.NOT_LATEST;
    else if (verdict) outcome = CASES.VERDICT;
    if (outcome) return { outcome, passed };

    // A report whose reset had passed started no pause. Its item is still
    // held, under a pause that has already ended, and offered at once.
    const present = report.pause || { id: `pause:${reportId}`, resetAt: new Date(resetAt).toISOString() };
    const held = await admission.holdLimitStop(full, present, reportId);
    if (!held) return { outcome: CASES.RESUMED, passed };
    if (held.reasons.some(reason => reason.kind === 'blocker')) return { outcome: CASES.BLOCKED, passed };
    await admission.publishLimitMove(full);
    return { outcome: CASES.RETURNED, passed };
  });
}

// One `limited` report. Raises when the section could not read what it needs,
// having changed nothing, so that the report is handled again.
async function handleLimitReport(project, envelope, { now = () => new Date() } = {}) {
  const taskId = String(envelope.taskId);
  const at = now();
  const { outcome, passed } = await applyReport(project, envelope, at);
  console.log(`[limits] ${taskId}: a usage limit stopped its turn — ${outcome}, reset at ${(envelope.payload || {}).resetAt}`);

  if (outcome === CASES.VERDICT) await verifications.closeAtTurnEnd(taskId);
  // Required here, because dispatchConsumer.js reaches this module again
  // through gateway.js.
  if (passed) await require('./dispatchConsumer').offerHeldWork(project);
  return { taskId, status: 'limited', outcome };
}

module.exports = { CASES, handleLimitReport };

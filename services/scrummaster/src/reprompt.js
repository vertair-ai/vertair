'use strict';

// A session that ended without reporting (Delivery Monitoring REQ-04, REQ-05):
// what a session submitted, whether its report ends a silent one, and what then
// happens to the item. The first silent session is dispatched again, once. The
// second one asks a person.
//
// The mark, the verdicts and the latest dispatch are fields of the item's
// flight record, which admission.js describes. Each write here is one section
// of the project's admission queue. gateway.js calls this module, and never
// from inside a section, because the queue is not re-entrant.

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');
const admission = require('./admission');
const { SILENT_AFTER_RECOVERY_SENTENCE } = require('./recoveryTexts');

// How many judged reports a flight record keeps. The gateway stream delivers a
// report again within a few attempts, long before 20 later sessions have ended.
const REPORTS_KEPT = 20;

const rePromptId = reportId => `re-prompt:${reportId}`;

// Session Recovery REQ-05: the new attempt after a failed session takes its id
// from the failed report, as the re-prompt does from a silent one. One report
// is silent or has a recovery, never both, so the two ids never meet.
const recoveryDispatchId = reportId => `recovery:${reportId}`;

// The new attempt's evidence (REQ-06): the failed dispatch's id, path and
// evidence, the cause, and the failed dispatch's `resumes` when it has one.
// `failed` is the flight's latest dispatch, the failed session's own.
function recoveryEvidence(failed, cause) {
  return {
    kind: 'recovery', endedDispatchId: failed.dispatchId, path: failed.path, evidence: failed.evidence ?? null, cause,
    ...(failed.resumes ? { resumes: failed.resumes } : {}),
  };
}

// ---------------------------------------------------------------------------
// The mark and the verdict
// ---------------------------------------------------------------------------

// An agent's message for the item is being handled. Called before the message
// is accepted or refused, because a refused submission is still a submission.
function markSubmitted(project, workItemId) {
  const id = String(workItemId);
  return admission.inProjectQueue(project, async () => {
    const flights = await admission.readFlights(project);
    if (!flights[id] || flights[id].submitted) return;
    flights[id].submitted = true;
    await admission.writeFlights(project, flights);
  });
}

// Whether a report is for this dispatch: the dispatch's publish record holds
// the id of the envelope that the report answers.
async function isReportFor(dispatchId, envelope) {
  if (!envelope.correlationId) return false;
  return await redis.getClient().get(admission.publishClaim(dispatchId)) === envelope.correlationId;
}

// Session Recovery REQ-01: the cause of a `failed` report whose reason asks
// for a new attempt, `timeout` or `process`, or null. The list is closed, and
// each reason matches whole: a whole number above 0 as an exit code, a
// signal's name, no exit code at all, or a limit stop that was not recognised.
// Any other reason is a fault that a second session would meet again.
const PROCESS_FAILURE = /^(?:exit_code_(?:[1-9][0-9]*|SIG[A-Z0-9]+|unknown)|limit_unrecognised)$/;

function recoveryCause(reason) {
  if (typeof reason !== 'string') return null;
  if (reason === 'timeout') return 'timeout';
  return PROCESS_FAILURE.test(reason) ? 'process' : null;
}

// The paths of a dispatch's second session. Its failure gets no new attempt.
const SECOND_SESSION_PATHS = ['re-prompt', 'recovery'];

// Session Recovery REQ-02's fifth condition: the item still waits for the agent
// of the dispatch. It has an agent and was not reassigned after `dispatchTime`,
// is at no baseline that waits for nobody, and has no status row after that time
// but the dispatch's own move to `in-progress`. As isWanted sees it, that move
// is no dispatching one; it can only be the first row after the dispatch,
// because the item then is in progress, and a later move there follows another
// row. A time that cannot be read waits for nothing. The report cannot say who
// the agent is: its `agent_name` is the name that the container shows, which is
// the project's.
function itemStillWaits(item, dispatchTime) {
  if (!item || !item.assignee_agent_id) return false;
  if (NOT_WAITING_FOR_AN_AGENT.includes(admission.baselineStatus(item))) return false;
  const since = typeof dispatchTime === 'number' ? dispatchTime : Date.parse(dispatchTime);
  if (Number.isNaN(since)) return false;
  const later = (item.history || []).filter(row => Date.parse(row.occurred_at) > since);
  if (later.some(row => row.field === 'assignee_agent_id')) return false;
  const moves = later.filter(row => row.field === 'status');
  return moves.length === 0 || (moves.length === 1 && moves[0].new_value === 'in-progress');
}

// Judge a report of any outcome, once, and clear the mark. Returns the verdict
// `silent`, and `repeated` when the report was judged before: it then keeps its
// first verdict, and the mark is a later session's and stays.
//
// The same write judges a failed report (Session Recovery REQ-02), before the
// mark is cleared: `ownPath` is the path of the latest dispatch when the report
// is for it, and `recovery` the cause of REQ-01 when that dispatch's session
// submitted nothing, was not itself a second session, and its item still waits
// for the agent. `readItem`, when given, reads the item from Core inside the
// section. When it throws, nothing is written and the promise rejects, so the
// report is handled again. Without it, `recovery` is null.
function judgeReport(project, envelope, readItem) {
  const id = String(envelope.taskId);
  return admission.inProjectQueue(project, async () => {
    const flights = await admission.readFlights(project);
    const flight = flights[id];
    if (!flight) return { silent: false, repeated: false, recovery: null, ownPath: null };
    const reports = flight.reports || [];
    const known = reports.find(report => report.id === envelope.messageId);
    if (known) {
      return { silent: known.silent, repeated: true, recovery: known.recovery ?? null, ownPath: known.ownPath ?? null };
    }

    const latest = flight.latestDispatch;
    const forLatest = Boolean(latest) && await isReportFor(latest.dispatchId, envelope);
    const ownPath = forLatest ? latest.path ?? null : null;
    const silent = envelope.payload?.status === 'completed'
      && !flight.submitted
      && forLatest;
    const recovery = await recoveryOf(envelope, flight, ownPath, readItem);
    delete flight.submitted;
    flight.reports = [...reports, { id: envelope.messageId, silent, recovery, ownPath }].slice(-REPORTS_KEPT);
    await admission.writeFlights(project, flights);
    return { silent, repeated: false, recovery, ownPath };
  });
}

// REQ-02's five conditions, read in judgeReport's section before the mark is
// cleared. The item is read last, and only when the rest hold.
async function recoveryOf(envelope, flight, ownPath, readItem) {
  const { status, reason } = envelope.payload || {};
  if (status !== 'failed') return null;
  const cause = recoveryCause(reason);
  if (!cause) return null;
  if (ownPath === null || SECOND_SESSION_PATHS.includes(ownPath)) return null;
  if (flight.submitted) return null;
  if (typeof readItem !== 'function') return null;
  return itemStillWaits(await readItem(), flight.latestDispatch.at) ? cause : null;
}

// ---------------------------------------------------------------------------
// The conditions
// ---------------------------------------------------------------------------

const NOT_WAITING_FOR_AN_AGENT = ['done', 'cancelled', 'failed', 'needs-clarification'];

// Whether the item was moved, since its latest dispatch, in a way that
// dispatches it. The gate's own move of an item from `in-review` is the row
// right after the one the flight began at. Every row is read, because a
// person's move can be followed by another row. The move to `ready` that a
// usage limit made is no dispatching move (Quota-Aware Dispatch REQ-04).
function hasDispatchingMove(full, flight, held) {
  const rows = (full.history || []).filter(row => row.field === 'status');
  const limitMove = limitMoveRowId(rows, held);
  return rows.some((row, i) => {
    if (!(Date.parse(row.occurred_at) > Date.parse(flight.latestDispatch.at))) return false;
    if (row.new_value === 'ready') return String(row.id) !== limitMove;
    if (row.old_value !== 'in-review' || row.new_value !== 'in-progress') return false;
    return !(flight.fromReview && i > 0 && String(rows[i - 1].id) === flight.statusRowId);
  });
}

// The id of the limit's own move to `ready` while a limit stop's hold stands,
// or null. Known as admission.js knows it, by the rows' values and order and
// never by their actor: once the hold has taken it, its own row; before, the
// move to `ready` that follows the hold's row, after at most one move to
// `in-progress`, and is the newest row.
function limitMoveRowId(rows, held) {
  if (!held || !held.limitedDispatch) return null;
  if (held.limitRowsTaken) {
    const own = rows.find(row => String(row.id) === held.statusRowId);
    return own && own.new_value === 'ready' ? held.statusRowId : null;
  }
  const known = held.statusRowId === null ? -1 : rows.findIndex(row => String(row.id) === held.statusRowId);
  const later = rows.slice(known + 1);
  const i = later[0] && later[0].new_value === 'in-progress' ? 1 : 0;
  return later.length === i + 1 && later[i].new_value === 'ready' ? String(later[i].id) : null;
}

// REQ-04's four conditions, on an item, a flight and a hold that were read in
// the caller's queue section. `dispatchIds` are the ended dispatch and, for a
// re-prompt, the re-prompt itself: the latest dispatch must be one of them, and
// a hold of any other dispatch is that dispatch's to finish.
//
// They do not apply to a resume after a usage limit, the dispatch of a hold
// with `resumes` (Quota-Aware Dispatch REQ-04): the stopped dispatch was
// allowed already, and the limit's move and its new dispatch id would refuse
// it for ever.
function isWanted(full, flight, held, dispatchIds) {
  if (full && held && held.resumes && dispatchIds.includes(held.dispatchId)) return true;
  return Boolean(full && flight && flight.latestDispatch)
    && dispatchIds.includes(flight.latestDispatch.dispatchId)
    && Boolean(full.assignee_agent_id)
    && !NOT_WAITING_FOR_AN_AGENT.includes(full.status)
    && !NOT_WAITING_FOR_AN_AGENT.includes(admission.baselineStatus(full))
    && !hasDispatchingMove(full, flight, held)
    && !(held && !dispatchIds.includes(held.dispatchId));
}

// Session Recovery REQ-06's four conditions for a new attempt, in the form
// isWanted takes them: the latest dispatch is the failed one or the new
// attempt itself; the item has an agent and was not reassigned, is at no
// baseline that waits for nobody, and has no status row after the failed
// dispatch but its own move to `in-progress` (itemStillWaits: every move
// counts, not only a dispatching one); and no other dispatch holds it. The
// time is the latest dispatch's, as isWanted takes it.
//
// A resume after a usage limit of a new attempt skips them, as isWanted's
// resume does (Session Recovery REQ-04, Quota-Aware Dispatch REQ-04).
function isRecoveryWanted(full, flight, held, dispatchIds) {
  if (full && held && held.resumes && dispatchIds.includes(held.dispatchId)) return true;
  return Boolean(full && flight && flight.latestDispatch)
    && dispatchIds.includes(flight.latestDispatch.dispatchId)
    && !NOT_WAITING_FOR_AN_AGENT.includes(full.status)
    && itemStillWaits(full, flight.latestDispatch.at)
    && !(held && !dispatchIds.includes(held.dispatchId));
}

// ---------------------------------------------------------------------------
// After a silent session
// ---------------------------------------------------------------------------

// What a report with the verdict `silent` leads to. A repeat of the report
// comes here again and does what is still missing. The latest dispatch says
// which case it is:
//
//  - this report's own re-prompt, which was admitted before: run it again;
//  - the session's own dispatch: dispatch the item again, or ask a person when
//    that dispatch was a re-prompt already;
//  - any other: a later dispatch has the item, and nothing is left to do.
async function answerSilentSession(project, envelope) {
  const id = String(envelope.taskId);
  const dispatchId = rePromptId(envelope.messageId);
  const flight = (await admission.readFlights(project))[id];
  const latest = flight && flight.latestDispatch;
  if (!latest) return;

  let { evidence } = latest;
  if (latest.dispatchId !== dispatchId) {
    if (!(await isReportFor(latest.dispatchId, envelope))) return;
    // A second session of the dispatch, a re-prompt or the new attempt after a
    // failed session (Session Recovery REQ-04), gets no third: a person is asked.
    if (latest.path === admission.PATHS.RE_PROMPT || latest.path === admission.PATHS.RECOVERY) {
      // As the gate does before a re-prompt: a hold that its item has left
      // sends nothing, so it is no reason not to ask.
      const item = await canonicalWorkItems.getWorkItem(id, { full: true });
      if (item) await admission.settleOldHold(item, latest);
      await askPerson(project, envelope, latest.dispatchId, latest.path);
      return;
    }
    // A resume after a usage limit is named as the ended dispatch, which the
    // conditions compare with the latest dispatch. Its `resumes` is carried for
    // the choice of the prompt alone, and is absent for any other dispatch.
    evidence = {
      kind: 're_prompt', endedDispatchId: latest.dispatchId, path: latest.path, evidence: latest.evidence,
      ...(latest.resumes ? { resumes: latest.resumes } : {}),
    };
  }

  // Sent already, or held, and then its offers finish it.
  if (await admission.wasSent(dispatchId)) return;
  const held = (await admission.readHolds(project))[id];
  if (held && held.dispatchId === dispatchId) return;

  const full = await canonicalWorkItems.getWorkItem(id, { full: true });
  if (!full) return;
  console.log(`[reprompt] ${id}: the session of ${evidence.endedDispatchId} ended without reporting anything`);
  // Required here, because dispatchConsumer.js reaches this module again
  // through gateway.js.
  await require('./dispatchConsumer').dispatchRePrompt(full, dispatchId, evidence);
}

// REQ-05: the re-prompted session was silent too, or the new attempt after a
// failed session was silent (Session Recovery REQ-08), which has its own
// sentence. The comment comes first, and both writes are keyed to the report,
// so a stop between them leaves an item that the report's next delivery moves.
const SILENT_TWICE_SENTENCE = 'A person must decide: two sessions in a row ended without reporting anything.';

function askPerson(project, envelope, endedDispatchId, endedPath) {
  const sentence = endedPath === admission.PATHS.RECOVERY ? SILENT_AFTER_RECOVERY_SENTENCE : SILENT_TWICE_SENTENCE;
  const id = String(envelope.taskId);
  const key = `silent-twice:${envelope.messageId}`;
  return admission.inProjectQueue(project, async () => {
    const full = await canonicalWorkItems.getWorkItem(id, { full: true });
    const flight = (await admission.readFlights(project))[id];
    const held = (await admission.readHolds(project))[id];
    if (!isWanted(full, flight, held, [endedDispatchId])) return;
    console.log(`[reprompt] ${id}: a second session ended without reporting anything — asking a person`);
    await canonicalWorkItems.publishCommand(project, {
      command: 'appendComment',
      actor: 'system',
      workItemId: id,
      author: 'system',
      body: `[system] ${sentence}\n`
        + 'Read what the sessions did, and then move this item to `ready` to dispatch it again.\n'
        + `Ticket: ${id}`,
      sourceMessageId: key,
    });
    await canonicalWorkItems.publishCommand(project, {
      command: 'transitionStatus', actor: 'system', workItemId: id, status: 'needs-clarification',
    }, { dedupeKey: key });
  });
}

module.exports = {
  markSubmitted,
  recoveryCause,
  itemStillWaits,
  recoveryDispatchId,
  recoveryEvidence,
  isReportFor,
  isRecoveryWanted,
  judgeReport,
  isWanted,
  answerSilentSession,
};

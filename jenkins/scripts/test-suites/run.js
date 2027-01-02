'use strict';

// A declared run (REQ-07, REQ-09). The first round: every selected suite's
// first attempt starts at the same time, each with its own services and
// network. The second attempt: when the first round has ended, each suite whose
// first attempt failed runs once more, one at a time in the declaration's
// order, with fresh services and a fresh copy, and nothing else of the build
// beside it. An attempt with an infrastructure cause gets no second attempt.

const { runAttempt } = require('./attempt');
const { diskFullCause } = require('./space');

// A suite's own limit, word for word (REQ-09).
const TIME_LIMIT_REASON = (minutes) => `time limit of ${minutes} minutes exceeded`;

// The reason of a suite that does not run. No requirement text reached this
// track for it; see the pull request.
function notRunReason(plan) {
  if (plan.scope === 'none' && plan.cause) return plan.cause;
  return 'no changed path selects it';
}

const PASSED_SECOND = 'passed on the second attempt';

// The reason of one attempt: its infrastructure cause, the time limit's
// reason, or, for an attempt that was not stopped and exited with a code
// other than 0, `exit code <n>` (no requirement gives this one's text; see the
// pull request). null for a pass.
function attemptReason(suite, attempt) {
  if (attempt.infra) return attempt.infra;
  if (attempt.timedOut) return TIME_LIMIT_REASON(suite.timeoutMinutes);
  if (attempt.exitCode === 0) return null;
  return `exit code ${attempt.exitCode}`;
}

const failedPlainly = (attempt) => !attempt.infra && (attempt.timedOut || attempt.exitCode !== 0);

// The status and reason of a suite from its attempts. After a second attempt
// the reason is the first attempt's for a pass, and the second's otherwise.
function statusOf(suite, attempts) {
  const [first, second] = attempts;
  if (!second) {
    if (first.infra) return { status: 'not tested', reason: first.infra };
    if (!failedPlainly(first)) return { status: 'passed', reason: null };
    return { status: 'failed', reason: attemptReason(suite, first) };
  }
  if (second.infra) return { status: 'not tested', reason: second.infra };
  if (!failedPlainly(second)) return { status: PASSED_SECOND, reason: attemptReason(suite, first) };
  return { status: 'failed', reason: attemptReason(suite, second) };
}

// True for a status that lets the build continue.
const isPassed = (status) => status === 'passed' || status === PASSED_SECOND;

// The outcome: {suites, infra}. `suites` has one entry per suite of the
// declaration, in its order: {name, status, reason, selectedBy, attempts}.
// `infra` is the first infrastructure cause in the declaration's order, or
// null. `host` is the host's engine: after an attempt fails, it reads the
// test engine's free disk, and below 64 MiB the attempt's cause is the full
// disk (REQ-11), so the suite is `not tested` and gets no second attempt.
async function runSuites({ engine, host, plan, labels, cwd = process.cwd(), clock } = {}) {
  const attempt = async (suite, number) => {
    const answer = await runAttempt({ engine, suite, commit: plan.commit, number, labels, cwd, clock });
    if (failedPlainly(answer)) {
      const cause = await diskFullCause(host);
      if (cause) answer.infra = cause;
    }
    return answer;
  };
  const selected = new Map((plan.selected || []).map((s) => [s.name, s]));
  const suites = plan.declaration.suites;

  const firsts = await Promise.all(
    suites.map((suite) =>
      selected.has(suite.name)
        ? attempt(suite, 1)
        : Promise.resolve(null),
    ),
  );
  const attempts = firsts.map((first) => (first === null ? null : [first]));

  // The second attempts, one after another: the next starts only when the
  // last has ended, and every first attempt has ended before the first starts.
  for (const [i, suite] of suites.entries()) {
    const first = firsts[i];
    if (first === null || !failedPlainly(first)) continue;
    attempts[i].push(await attempt(suite, 2));
  }

  let infra = null;
  const entries = suites.map((suite, i) => {
    if (attempts[i] === null) {
      return { name: suite.name, status: 'not run', reason: notRunReason(plan), selectedBy: null, attempts: [] };
    }
    const { status, reason } = statusOf(suite, attempts[i]);
    if (infra === null) infra = attempts[i].map((a) => a.infra).find((c) => c) || null;
    return { name: suite.name, status, reason, selectedBy: selected.get(suite.name).selectedBy, attempts: attempts[i] };
  });

  return { suites: entries, infra };
}

// The outcome of a run that did not start, `cause` its infrastructure cause:
// every selected suite is `not tested` with that cause.
function notTestedOutcome(plan, cause) {
  const selected = new Map((plan.selected || []).map((s) => [s.name, s]));
  const suites = plan.declaration.suites.map((suite) =>
    selected.has(suite.name)
      ? { name: suite.name, status: 'not tested', reason: cause, selectedBy: selected.get(suite.name).selectedBy, attempts: [] }
      : { name: suite.name, status: 'not run', reason: notRunReason(plan), selectedBy: null, attempts: [] },
  );
  return { suites, infra: cause };
}

module.exports = { runSuites, notTestedOutcome, attemptReason, isPassed, TIME_LIMIT_REASON, PASSED_SECOND };

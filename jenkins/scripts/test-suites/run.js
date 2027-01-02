'use strict';

// The first round of a declared run (REQ-07, REQ-09): every selected suite's
// first attempt starts at the same time, each with its own services and
// network. The second attempt of a failed suite follows in a later track.

const { runAttempt } = require('./attempt');

// A suite's own limit, word for word (REQ-09).
const TIME_LIMIT_REASON = (minutes) => `time limit of ${minutes} minutes exceeded`;

// The reason of a suite that does not run. No requirement text reached this
// track for it; see the pull request.
function notRunReason(plan) {
  if (plan.scope === 'none' && plan.cause) return plan.cause;
  return 'no changed path selects it';
}

function failureReason(suite, attempt) {
  if (attempt.timedOut) return TIME_LIMIT_REASON(suite.timeoutMinutes);
  return `exit code ${attempt.exitCode}`;
}

function statusOf(suite, attempt) {
  if (attempt.infra) return { status: 'not tested', reason: attempt.infra };
  if (attempt.exitCode === 0) return { status: 'passed', reason: null };
  return { status: 'failed', reason: failureReason(suite, attempt) };
}

// The outcome: {suites, infra}. `suites` has one entry per suite of the
// declaration, in its order: {name, status, reason, selectedBy, attempts}.
// `infra` is the first infrastructure cause in the declaration's order, or
// null. `host` is the host's engine, for the checks of later tracks.
async function runSuites({ engine, host, plan, labels, cwd = process.cwd(), clock } = {}) {
  void host;
  const selected = new Map((plan.selected || []).map((s) => [s.name, s]));
  const suites = plan.declaration.suites;

  const attempts = await Promise.all(
    suites.map((suite) =>
      selected.has(suite.name)
        ? runAttempt({ engine, suite, commit: plan.commit, number: 1, labels, cwd, clock })
        : Promise.resolve(null),
    ),
  );

  let infra = null;
  const entries = suites.map((suite, i) => {
    const attempt = attempts[i];
    if (attempt === null) {
      return { name: suite.name, status: 'not run', reason: notRunReason(plan), selectedBy: null, attempts: [] };
    }
    const { status, reason } = statusOf(suite, attempt);
    if (attempt.infra && infra === null) infra = attempt.infra;
    return { name: suite.name, status, reason, selectedBy: selected.get(suite.name).selectedBy, attempts: [attempt] };
  });

  return { suites: entries, infra };
}

module.exports = { runSuites, TIME_LIMIT_REASON };

'use strict';

// Session Recovery REQ-07 and REQ-08: the texts of a new attempt after a
// failed session. Pure functions only; the caller posts them (T4) or puts
// them in a prompt (prompt.js withFailedSessionSection).

// REQ-07's table, from the cause that recoveryCause gives (REQ-01).
const CAUSE_PHRASES = Object.freeze({
  timeout: 'it reached the time limit of one session',
  process: 'its process ended with an error or was killed',
});

function causePhrase(cause) {
  if (typeof cause !== 'string' || !Object.prototype.hasOwnProperty.call(CAUSE_PHRASES, cause)) {
    throw new Error(`causePhrase: unknown cause ${JSON.stringify(cause)}`);
  }
  return CAUSE_PHRASES[cause];
}

// REQ-08's new-attempt comment. Reason and diagnostic are shown as today's
// failed comment shows them (gateway.js): a missing reason reads
// '(no reason provided)', and a missing diagnostic leaves its line out.
function newAttemptComment({ cause, reason, diagnostic } = {}) {
  const lines = [
    `The session failed: ${causePhrase(cause)}. ScrumMaster dispatches this item once more, as a new session in the same working tree. This is its one new attempt.`,
    `Reason: ${reason || '(no reason provided)'}`,
  ];
  if (diagnostic) lines.push(`Diagnostic: ${diagnostic}`);
  return lines.join('\n');
}

// REQ-08: the last line of the failed comment when ownPath is 'recovery'.
const SECOND_ATTEMPT_LINE = 'This was the second attempt; no further attempt follows.';

// REQ-08: the sentence asking a person after a new attempt that ended silently.
const SILENT_AFTER_RECOVERY_SENTENCE =
  'A person must decide: the session before the last one failed, and the new attempt ended without reporting anything.';

module.exports = { causePhrase, newAttemptComment, SECOND_ATTEMPT_LINE, SILENT_AFTER_RECOVERY_SENTENCE };

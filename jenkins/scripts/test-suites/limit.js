'use strict';

// The stage's limit of a declared run (REQ-09) and the expiry label of its
// objects (REQ-07).

const MARGIN_MINUTES = 10;
const EXPIRY_MARGIN_MINUTES = 10;

// In whole minutes: the longest `timeoutMinutes` of the suites that run, plus
// the sum of their `timeoutMinutes`, plus 10. That is the first round, a
// second attempt of every suite one after another, and 10 minutes for
// services, copies and removal.
function stageLimitMinutes(suites) {
  const limits = suites.map((s) => s.timeoutMinutes);
  const longest = limits.length === 0 ? 0 : Math.max(...limits);
  const sum = limits.reduce((a, b) => a + b, 0);
  return longest + sum + MARGIN_MINUTES;
}

// Whole seconds since 1970: the start, plus the stage's limit, plus 10 minutes.
function expiresAt(startMs, limitMinutes) {
  return Math.floor(startMs / 1000) + (limitMinutes + EXPIRY_MARGIN_MINUTES) * 60;
}

module.exports = { stageLimitMinutes, expiresAt };

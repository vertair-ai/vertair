'use strict';

// Session Recovery REQ-07's table and REQ-08's texts, character for character.

const test = require('node:test');
const assert = require('node:assert/strict');

const { causePhrase, newAttemptComment, SECOND_ATTEMPT_LINE, SILENT_AFTER_RECOVERY_SENTENCE } = require('./recoveryTexts');

const TIMEOUT_PHRASE = 'it reached the time limit of one session';
const PROCESS_PHRASE = 'its process ended with an error or was killed';
const FIRST_LINE = (phrase) =>
  `The session failed: ${phrase}. ScrumMaster dispatches this item once more, as a new session in the same working tree. This is its one new attempt.`;

test('Session Recovery REQ-07: causePhrase gives the phrase of the table for each cause', () => {
  assert.equal(causePhrase('timeout'), TIMEOUT_PHRASE);
  assert.equal(causePhrase('process'), PROCESS_PHRASE);
});

test('Session Recovery REQ-08: the two fixed lines are the texts of the specification', () => {
  assert.equal(SECOND_ATTEMPT_LINE, 'This was the second attempt; no further attempt follows.');
  assert.equal(SILENT_AFTER_RECOVERY_SENTENCE,
    'A person must decide: the session before the last one failed, and the new attempt ended without reporting anything.');
});

test('Session Recovery REQ-08: a process failure gives the second phrase, its reason and its diagnostic', () => {
  const comment = newAttemptComment({ cause: 'process', reason: 'exit_code_1', diagnostic: 'npm ERR! boom' });
  assert.equal(comment, `${FIRST_LINE(PROCESS_PHRASE)}\nReason: exit_code_1\nDiagnostic: npm ERR! boom`);
});

test('Session Recovery REQ-08: a timeout gives the first phrase', () => {
  const comment = newAttemptComment({ cause: 'timeout', reason: 'timeout', diagnostic: 'no output for 30m' });
  assert.equal(comment, `${FIRST_LINE(TIMEOUT_PHRASE)}\nReason: timeout\nDiagnostic: no output for 30m`);
});

test('Session Recovery REQ-08: an absent reason or diagnostic is shown as today\'s failed comment shows it', () => {
  assert.equal(newAttemptComment({ cause: 'timeout', reason: 'timeout' }), `${FIRST_LINE(TIMEOUT_PHRASE)}\nReason: timeout`);
  assert.equal(newAttemptComment({ cause: 'process', reason: 'exit_code_1', diagnostic: '' }), `${FIRST_LINE(PROCESS_PHRASE)}\nReason: exit_code_1`);
  assert.equal(newAttemptComment({ cause: 'process' }), `${FIRST_LINE(PROCESS_PHRASE)}\nReason: (no reason provided)`);
});

test('Session Recovery REQ-07: causePhrase throws for any other cause', () => {
  for (const cause of [null, undefined, '', 'Timeout', 'exit_code_1', 'timeout ', 'toString', '__proto__', 1, {}]) {
    assert.throws(() => causePhrase(cause), /unknown cause/, String(cause));
  }
  assert.throws(() => newAttemptComment({ cause: 'exit_code_1', reason: 'exit_code_1' }), /unknown cause/);
});

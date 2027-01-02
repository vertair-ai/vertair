'use strict';

// The whole path of a work item, REQ-11: "For a row of the dispatcher, Core's
// scenario sends the same command that the dispatcher sends. A test in the
// dispatcher MUST show that the named act sends that command."
//
// Core's table of every move is services/core/workitems/moves.py. Core's own
// scenarios prove that a command makes the move; the map below names, for each
// row that the dispatcher asks for, the act or acts of its sentence and the
// present test that shows the act sends the status. Where a row's sentence
// names more than one act (`work-stuck`, `agent-asks`), each act has its own
// entry.
//
// A `name` is the test's name as its source writes it: a name built from a
// template keeps its `${...}` placeholders. A `case` is the key of the
// parametrised case, in the same file, that shows the act.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const MOVES_PY = path.join(__dirname, '..', '..', 'core', 'workitems', 'moves.py');

// The rows of the specification's table "Rows of Vertair itself, for the
// moves that the dispatcher asks for", and `decision-sent-back`, a row of
// Core that the dispatcher also asks for.
const DISPATCHER_ROWS = [
  'work-started',
  'work-started-again',
  'agent-asks',
  'blocker-ended',
  'work-stuck',
  'corrections-go-on',
  'usage-limit',
  'work-failed',
  'work-stopped',
  'draft-finished',
  'decision-closed',
  'correction-prepared',
  'check-prepared',
  'check-finished',
  'check-not-needed',
  'check-tried-again',
  'check-too-late',
  'decision-sent-back',
];

const MAP = {
  'work-started': {
    'an item arrives at ready and is dispatched': [
      { file: 'admission.test.js', name: 'REQ-01: an arrival at ready of an item already in flight is dispatched and moves it to in-progress' },
      { file: 'dispatchConsumer.test.js', name: 'a Jira-mode refinement dispatch publishes transitionStatus to in-progress too' },
    ],
  },
  'work-started-again': {
    'a retry or a cleared block gives the item to its agent again': [
      { file: 'admission.test.js', name: 'REQ-01: ${name} of a failed item moves it to in-progress once, and it stays in flight throughout' },
    ],
    'an item in review goes back to its agent for rework': [
      { file: 'dispatchConsumer.test.js', name: 'in-review -> in-progress redispatches with the retry prompt (rework)' },
    ],
  },
  'agent-asks': {
    'the agent asks a question': [
      { file: 'gateway.test.js', name: 'input-required transitions to needs-clarification and appends a comment' },
      { file: 'pmAgents.gateway.test.js', name: 'REQ-19: a PM Agent status change names <agentId>:<sessionId>' },
    ],
    'the agent needs a login': [
      { file: 'commentBeforeStatus.test.js', name: 'REQ-06: ${name} publishes its comment before its status', case: 'handleInterrupted (auth-required)' },
    ],
    'Vertair refused the request of the agent': [
      { file: 'pmAgents.gateway.test.js', name: 'REQ-25: each PM operation from an agent that is not a PM Agent creates nothing, and the comment lists every supported operation' },
      { file: 'pmAgents.gateway.test.js', name: 'Decision and Approval Types REQ-06: create_approval missing a field is reported on the task, which is flagged, and creates nothing' },
      { file: 'pmAgents.gateway.test.js', name: 'PM operations missing what their handler needs are reported on the task, which is flagged, and create nothing' },
    ],
  },
  'blocker-ended': {
    'an item that this one waits for failed or was cancelled': [
      { file: 'admission.test.js', name: 'REQ-09: a dependent at ${waiting} goes to a person once when its blocker is ${status}' },
      { file: 'admission.test.js', name: 'REQ-09: the gate sends an arrival at ready with a ${status} blocker to a person' },
      { file: 'commentBeforeStatus.test.js', name: 'REQ-06: admission\'s clarify publishes its comment before its status' },
    ],
  },
  'work-stuck': {
    'the agent ended twice without a result': [
      { file: 'reprompt.test.js', name: 'REQ-05: two silent sessions in a row leave the item at needs-clarification with one comment and two dispatches' },
    ],
    'the agent could not solve a merge conflict': [
      { file: 'commentBeforeStatus.test.js', name: 'REQ-06: conflictRecovery\'s stopRecovery publishes its comment before its status' },
    ],
    'the corrections after a failed check did not help': [
      { file: 'rework.test.js', name: 'REQ-07: a verifier that always fails gets two rounds, each with the newest report, and then the item is parked with three reports' },
    ],
  },
  'corrections-go-on': {
    'Vertair goes on with the corrections of a parked item': [
      { file: 'rework.test.js', name: 'REQ-08: a person\'s push to a parked item is verified, and a pass takes the marker away and moves the item back' },
    ],
  },
  'usage-limit': {
    'a usage limit was reached': [
      { file: 'limits.test.js', name: 'QAD REQ-04 (${mode}): a limit report for an in-progress item gives one move to ready, one comment naming the reset, and one hold; the same report again adds nothing' },
      { file: 'admission.test.js', name: 'Quota-Aware Dispatch REQ-04: a limit stop gives one hold with the stopped path, one comment and one move to ready; a repeat adds nothing' },
    ],
  },
  'work-failed': {
    'the agent reports a failure': [
      { file: 'gateway.test.js', name: 'failed/canceled/rejected transition to the mapped terminal status and append a comment' },
    ],
    'the session of the agent failed': [
      { file: 'gateway.test.js', name: 'handleTaskStatus (local mode): failed transitions the work item to failed and appends a comment' },
    ],
  },
  'work-stopped': {
    'the agent reports that the work was cancelled or refused': [
      { file: 'gateway.test.js', name: 'failed/canceled/rejected transition to the mapped terminal status and append a comment' },
    ],
  },
  'draft-finished': {
    'the agent finished a part of a story with no pull request': [
      { file: 'gateway.test.js', name: 'SC REQ-13: a subtask of a story completed with no pull request gets the comment, then one move to done by its agent' },
    ],
    'the agent finished a task with no pull request': [
      { file: 'pmAgents.gateway.test.js', name: 'REQ-24: a PM Agent task with no child that reports completed moves to done, named by <agentId>:<sessionId>' },
    ],
  },
  'decision-closed': {
    'vertair closes the decision when it stores the record of the answer': [
      { file: 'pmAgents.gateway.test.js', name: 'REQ-15: record_decision forwards the decision record\'s fields as one recordDecision command, actor the PM Agent' },
    ],
  },
  'correction-prepared': {
    'a failed story check prepares a task that corrects it': [
      { file: 'storyChecks.test.js', name: 'REQ-06: a `fail` on two of three criteria gives one fix subtask with the two lines, whose first prompt holds the report' },
    ],
  },
  'check-prepared': {
    'a check is made ready for the Quality Engineer': [
      { file: 'verifications.test.js', name: 'REQ-03: a report makes one verification of the head commit, linked to the delivered item, with its criteria, and one dispatch pinned to that commit' },
      { file: 'storyChecks.test.js', name: 'REQ-03: a story whose last subtask is done gets one check with the fields of the specification, and one dispatch' },
      { file: 'releaseChecks.test.js', name: 'REQ-02: the recorded candidate gets one check with the id that Core gave, its properties and its link, created, linked and made ready in that order' },
    ],
  },
  'check-finished': {
    'the Quality Engineer gave a verdict': [
      { file: 'verifications.test.js', name: 'VCR REQ-01: a verdict of `pass` or `fail` moves the verification to `done` at the end of its turn, and the report twice changes nothing' },
      { file: 'releaseChecks.test.js', name: 'REQ-06: `close`: the verdict `${verdict}` ends the check as `done`, with no rework and no second try for a release check' },
    ],
  },
  'check-not-needed': {
    'a newer check replaced this one, or it is not needed any more': [
      { file: 'verifications.test.js', name: 'REQ-05: a new head cancels the open verification with one comment that names it, and gets its own verification' },
      { file: 'verifications.test.js', name: 'REQ-05: a pull request that is closed or merged cancels its verification with the reason, after one read by its own address' },
      { file: 'releaseChecks.test.js', name: 'REQ-07: a release cancelled while the verifier runs has its check `cancelled` by ${how}, with one comment and no verdict' },
      { file: 'storyChecks.test.js', name: 'REQ-03: a child that is reopened during a check and finishes again supersedes the first check and gives one new one' },
    ],
  },
  'check-tried-again': {
    'Vertair tries the check again': [
      { file: 'verifications.test.js', name: 'REQ-05: a head that comes back keeps the verdict of a `done` verification, and sends a `cancelled` one to `ready` again' },
      { file: 'verifications.test.js', name: 'REQ-07: a verifier that fails twice with no verdict is dispatched twice, with the criteria in both prompts, and stays `failed` with two failure comments' },
    ],
  },
  'check-too-late': {
    'no verdict arrived within 60 minutes': [
      { file: 'verifications.test.js', name: 'REQ-07: 60 minutes with neither verdict nor failure make the verification `failed` with one comment and no second try; a late verdict still makes it `done`' },
      { file: 'releaseChecks.test.js', name: 'REQ-06: `endWithoutVerdict`, time limit: with no open pull request, a check with no report becomes `failed` after 60 minutes, with one comment on it and one on the release, no second try and no parking' },
      { file: 'storyChecks.test.js', name: 'REQ-09: a check with neither a verdict nor a failure for 60 minutes gives the same comment with that reason' },
    ],
  },
  'decision-sent-back': {
    'the recording agent sends the decision back with sendBack': [
      { file: 'pmAgents.gateway.test.js', name: 'Decision Status REQ-04: update_open_decision with sendBack comments, then moves a decision at ready or in-progress to needs-clarification, expecting the status it read' },
    ],
  },
};

// A source file's text with the escapes of its quotes taken away, so that a
// name with an apostrophe or a backtick reads as the name does.
const sources = new Map();
function sourceOf(file) {
  if (!sources.has(file)) sources.set(file, fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\\(['`])/g, '$1'));
  return sources.get(file);
}

const entries = () => Object.entries(MAP).flatMap(([row, acts]) =>
  Object.entries(acts).flatMap(([act, tests]) => tests.map(entry => ({ row, act, ...entry }))));

test('each test that the map names is a test of the named file, with the named case', () => {
  for (const { row, act, file, name, case: key } of entries()) {
    const source = sourceOf(file);
    assert.ok([`'`, '`'].some(q => source.includes(`test(${q}${name}${q}`)),
      `${row} (${act}): ${file} holds no test named "${name}"`);
    if (key !== undefined) assert.ok(source.includes(`'${key}'`), `${row} (${act}): ${file} holds no case "${key}"`);
  }
});

test('the map holds every row of the dispatcher, and decision-sent-back, each with an act and a test', () => {
  assert.equal(DISPATCHER_ROWS.length, 18);
  assert.deepEqual(Object.keys(MAP).sort(), [...DISPATCHER_ROWS].sort());
  for (const [row, acts] of Object.entries(MAP)) {
    assert.ok(Object.keys(acts).length > 0, `${row} names no act`);
    for (const [act, tests] of Object.entries(acts)) assert.ok(tests.length > 0, `${row} (${act}) names no test`);
  }
});

test('a row whose sentence names more than one act has an entry for each act', () => {
  assert.deepEqual(Object.keys(MAP['work-stuck']), [
    'the agent ended twice without a result',
    'the agent could not solve a merge conflict',
    'the corrections after a failed check did not help',
  ]);
  assert.deepEqual(Object.keys(MAP['agent-asks']), [
    'the agent asks a question',
    'the agent needs a login',
    'Vertair refused the request of the agent',
  ]);
});

test('each row of the map is a row of the table in Core', t => {
  if (!fs.existsSync(MOVES_PY)) {
    t.skip('services/core/workitems/moves.py is not in this checkout');
    return;
  }
  const table = fs.readFileSync(MOVES_PY, 'utf8');
  const ids = new Set([...table.matchAll(/Move\(\s*'([a-z-]+)'/g)].map(match => match[1]));
  for (const row of DISPATCHER_ROWS) assert.ok(ids.has(row), `${row} is not a row of moves.py`);
});

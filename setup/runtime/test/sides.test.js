// The side a step runs (Agent Runtime REQ-06): a handler side runs its own
// module's handler, a handler that throws fails its turn only, a
// non-standard agent runs one harness turn, and an agent no installed module
// offers fails its turn. Run by the conformance driver against the fake Core.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startFakeCore } from './fake-core.js';
import fs from 'node:fs';
import { dispatchPrompt, eventLines, removeScratch, taskEnvelope } from './support.js';
import { drive, stubHome } from '../conformance/support.js';

let core;
before(async () => { core = await startFakeCore(); });
after(async () => { await core.close(); removeScratch(); });

async function dispatch(agent, body = 'STUB sleep 10\nwork', tools = ['read-file']) {
  const project = `sides-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome();
  const { reports } = await drive(home, core, { token, project, dispatches: [{ envelope: taskEnvelope(project, taskId, dispatchPrompt(body, { agent, tools })) }] });
  return { home, reports, steps: core.thread(taskId).steps };
}

test('REQ-06: a handler side runs harness_turn from its own module\'s handlers: one harness turn launched by the binding\'s launch', async () => {
  const { home, steps, reports } = await dispatch('backend-agent');
  const [start] = home.starts();
  assert.equal(home.starts().length, 1);
  assert.equal(start.structured, false);
  // Quota-Aware Dispatch REQ-01: the binding's output entry selects the format.
  const { flags } = JSON.parse(fs.readFileSync(new URL('../../binding/tables.json', import.meta.url), 'utf8')).output;
  assert.deepEqual(start.argv.slice(0, 4 + flags.length), ['--print', '--dangerously-skip-permissions', ...flags, '--model', 'model-one']);
  assert.deepEqual([steps[0].detail.side, steps[0].detail.handler, steps[0].outcome], ['handler', 'harness_turn', 'completed']);
  assert.equal(reports[0].status, 'completed');
});

test('REQ-06: a handler that throws fails its turn only, with one failed report', async () => {
  const { home, steps, reports } = await dispatch('throwing-agent');
  assert.equal(home.starts().length, 0);
  assert.deepEqual([steps[0].outcome, steps[0].detail.reason, steps[0].detail.diagnostic], ['failed', 'handler_error', 'the handler threw']);
  assert.deepEqual(reports.map(r => [r.status, r.reason]), [['failed', 'handler_error']]);
});

test('REQ-14: a non-standard agent runs its dispatch as one harness turn', async () => {
  const { home, steps } = await dispatch('ns-agent');
  assert.equal(home.starts().length, 1);
  assert.deepEqual([steps[0].detail.side, steps[0].outcome], ['harness', 'completed']);
});

test('REQ-06: an agent no installed module offers fails its turn, naming the agent', async () => {
  const { home, steps } = await dispatch('ghost-agent');
  assert.equal(home.starts().length, 0);
  assert.equal(steps[0].detail.reason, 'unknown_agent');
  assert.match(steps[0].detail.diagnostic, /"ghost-agent"/);
});

// ---------------------------------------------------------------------------
// Quota-Aware Dispatch REQ-01: every turn's output is structured, and only its
// readable text is recorded. A coding turn prints what `STUB events` gives;
// a decision turn prints what its script entry's `events` holds.
// ---------------------------------------------------------------------------

const init = { type: 'system', subtype: 'init', claude_code_version: '9.9.9' };
const said = (text, extra = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
const closing = (result, isError = false, extra = {}) => ({ type: 'result', subtype: 'success', is_error: isError, result, ...extra });
// No event, nor a field name of the format, is in a text a record carries:
// an agent's message, a diagnostic or a note.
const EVENT = /\{"|"type"|"subtype"|"is_error"|structured_output/;
function noEvent(...records) {
  const texts = [];
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (['text', 'diagnostic', 'note'].includes(key) && typeof inner === 'string') texts.push(inner);
        else walk(inner);
      }
    }
  };
  walk(records);
  for (const text of texts) assert.doesNotMatch(text, EVENT);
}

test('Quota-Aware Dispatch REQ-01: a completed turn whose events are more than 64 KiB in all records exactly the final text, and no event', async () => {
  // The driver passes the dispatch as one argument, so the events stay
  // within its limit.
  const filler = 'x'.repeat(7 * 1024);
  const events = [init, ...Array.from({ length: 10 }, (_, n) => said(`part ${n} ${filler}`)), closing('the final text')];
  assert.ok(events.map(e => JSON.stringify(e)).join('\n').length > 64 * 1024);
  const { steps, reports } = await dispatch('backend-agent', `STUB events ${eventLines(events)}\nwork`);
  assert.equal(steps[0].outcome, 'completed');
  assert.deepEqual(steps[0].messages, [{ role: 'agent', text: 'the final text' }]);
  assert.equal(steps[0].detail.note, undefined, 'a final text was read');
  noEvent(steps);
  assert.equal(reports[0].status, 'completed');
});

for (const [where, events, expected] of [
  ['in a structured error event', [init, said('Something went wrong in plain words.', { error: 'unknown' }), closing('Something went wrong in plain words.', true)], 'Something went wrong in plain words.'],
  ['as plain text on standard output alone', ['Something went wrong in plain words.'], 'Something went wrong in plain words.'],
]) {
  test(`Quota-Aware Dispatch REQ-01: STUB exit 1 reports failed with exit_code_1 and the message the stand-in printed ${where}`, async () => {
    const { steps, reports } = await dispatch('backend-agent', `STUB events ${eventLines(events)}\nSTUB exit 1\nwork`);
    assert.deepEqual(reports.map(r => [r.status, r.reason, r.diagnostic]), [['failed', 'exit_code_1', expected]]);
    assert.deepEqual([steps[0].outcome, steps[0].detail.reason, steps[0].detail.diagnostic], ['failed', 'exit_code_1', expected]);
    assert.deepEqual(steps[0].messages, [{ role: 'agent', text: '' }], 'an error is not the agent\'s text');
    noEvent(steps);
  });
}

test('Quota-Aware Dispatch REQ-01: the readable error comes before the lines that are not events, and the closing event\'s subtype decides nothing', async () => {
  const events = ['a plain line before the harness wrote events', init, closing('The readable error.', true)];
  const { steps } = await dispatch('backend-agent', `STUB events ${eventLines(events)}\nSTUB exit 1\nwork`);
  assert.equal(steps[0].detail.diagnostic, 'The readable error.');
  assert.equal(steps[0].messages[0].text, '');
});

test('Quota-Aware Dispatch REQ-01: a turn that exits 0 with no readable event is completed, with an empty text and the note', async () => {
  const { steps, reports } = await dispatch('backend-agent', `STUB events ${eventLines(['only plain words, and no event'])}\nwork`);
  assert.equal(steps[0].outcome, 'completed');
  assert.deepEqual(steps[0].messages, [{ role: 'agent', text: '' }]);
  assert.match(steps[0].detail.note, /without a final text that could be read/);
  assert.equal(reports[0].status, 'completed');
});

test('Quota-Aware Dispatch REQ-01: a turn that exits 0 with a closing error event is completed with an empty text and the note, not the error', async () => {
  const { steps } = await dispatch('backend-agent', `STUB events ${eventLines([init, closing('A harness error.', true)])}\nwork`);
  assert.equal(steps[0].outcome, 'completed');
  assert.equal(steps[0].messages[0].text, '');
  assert.match(steps[0].detail.note, /without a final text/);
});

async function decision(answers) {
  const project = `sides-${crypto.randomUUID().slice(0, 8)}`;
  const token = core.addProject(project);
  const taskId = crypto.randomUUID();
  core.addThread(taskId, project);
  const home = stubHome(answers);
  const tools = ['add-numbers', 'fail-tool', 'summarize', 'handoff-agent', 'ask-decision', 'set-value'];
  const { reports } = await drive(home, core, { token, project, dispatches: [{ envelope: taskEnvelope(project, taskId, dispatchPrompt('the dispatch', { agent: 'prompt-agent', tools })) }] });
  return { home, reports, steps: core.thread(taskId).steps };
}

for (const [what, events, reason, words] of [
  ['no line that is an event', ['UNREADABLE plain words', '{"type": "result", "structured_output"'], 'structured_output_unreadable', /no line that could be read as an event/],
  ['events with no answer', [init, said('SAID-BY-THE-MODEL'), closing('SAID-BY-THE-MODEL')].map(e => JSON.stringify(e)), 'structured_output_missing', /no closing event that carries an answer/],
]) {
  test(`Quota-Aware Dispatch REQ-01: a decision turn whose output has ${what} fails with ${reason}, and its diagnostic says so in words and holds none of the output`, async () => {
    const { home, reports, steps } = await decision([{ events }]);
    assert.equal(home.starts().filter(s => s.structured).length, 1);
    assert.equal(reports.length, 1);
    assert.deepEqual([reports[0].status, reports[0].reason], ['failed', reason]);
    assert.match(reports[0].diagnostic, words);
    const recorded = JSON.stringify({ reports, steps });
    for (const text of ['UNREADABLE', 'SAID-BY-THE-MODEL']) assert.ok(!recorded.includes(text), `${text} reached a record`);
    noEvent(reports, steps);
  });
}

test('Quota-Aware Dispatch REQ-01: a decision turn reads its answer from the closing event', async () => {
  const { reports, steps } = await decision([{ answer: { text: 'the answer in words' } }]);
  assert.equal(reports[0].status, 'completed');
  assert.ok(JSON.stringify(steps).includes('the answer in words'));
});

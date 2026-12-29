// The reader of a turn's structured output (Quota-Aware Dispatch REQ-01, R1):
// the binding's `output` entry applied one line at a time, by a module that
// holds none of the entry's names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { outputReader } from '../output.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const TABLES = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'binding', 'tables.json'), 'utf8'));
const ENTRY = TABLES.output;

function read(lines, entry = ENTRY, options) {
  const reader = outputReader(entry, options);
  for (const line of lines) reader.line(typeof line === 'string' ? line : JSON.stringify(line));
  return reader.end();
}

const init = { type: 'system', subtype: 'init', claude_code_version: '2.1.291', session_id: 's-1' };
const say = (text, extra = {}) => ({
  type: 'assistant', parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra,
});
const result = (text, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: text, ...extra });

test('a completed run gives the closing event\'s text, the version, and no error', () => {
  const reading = read([
    init,
    say('Looking at the files.'),
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok', is_error: false }] } },
    say('Done.'),
    result('All done: the change is in.'),
  ]);
  assert.deepEqual(reading, {
    text: 'All done: the change is in.', error: '', answer: null, version: '2.1.291', tail: '', events: 5,
  });
});

test('more than 64 KiB of events are all read, one line at a time, and the reader keeps no event', () => {
  const lines = [JSON.stringify(init)];
  const big = 'x'.repeat(8 * 1024);
  for (let i = 0; i < 20; i += 1) lines.push(JSON.stringify(say(`${i} ${big}`)));
  lines.push(JSON.stringify(result('the final text')));
  const total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  assert.ok(total > 64 * 1024, `the output is ${total} bytes`);
  const reading = read(lines);
  assert.equal(reading.text, 'the final text');
  assert.equal(reading.events, 22);
  assert.equal(reading.version, '2.1.291');
  assert.equal(reading.tail, '');
  assert.ok(JSON.stringify(reading).length < 200, 'the reading holds no event');
});

test('an error in the closing event is the readable error, never the text, whatever its subtype says', () => {
  for (const subtype of ['success', 'error_during_execution', undefined]) {
    const reading = read([init, say('Working.'), result('The harness could not go on.', { subtype, is_error: true })]);
    assert.equal(reading.text, '', String(subtype));
    assert.equal(reading.error, 'The harness could not go on.', String(subtype));
  }
});

test('an is_error that is not exactly true is not an error', () => {
  const reading = read([init, result('the text', { is_error: 'true' })]);
  assert.equal(reading.text, 'the text');
  assert.equal(reading.error, '');
});

test('an error only on the main agent\'s last message is the readable error', () => {
  const reading = read([init, say('Starting.'), say('API Error: the request failed.', { error: 'unknown' })]);
  assert.equal(reading.text, '');
  assert.equal(reading.error, 'API Error: the request failed.');
});

test('an error on an earlier main message that a later one follows is not the readable error', () => {
  const reading = read([init, say('Failed once.', { error: 'unknown' }), say('Recovered.'), result('fine')]);
  assert.equal(reading.text, 'fine');
  assert.equal(reading.error, '');
});

test('a subagent\'s error followed by a message of the main agent is not the readable error', () => {
  const reading = read([
    init,
    say('The subagent hit a wall.', { parent_tool_use_id: 'toolu_1', error: 'rate_limit' }),
    say('Carrying on without it.'),
    result('finished'),
  ]);
  assert.equal(reading.error, '');
  assert.equal(reading.text, 'finished');
});

test('a subagent\'s error as the last message, with no closing event, is not the main agent\'s error', () => {
  const reading = read([init, say('Main agent.'), say('Sub failed.', { parent_tool_use_id: 'toolu_2', error: 'x' })]);
  assert.equal(reading.error, '');
});

test('agent and tool text that quotes an error message is never matched', () => {
  const quoted = 'There\'s an issue with the selected model. You\'ve hit your usage limit. "is_error": true, "error": "model_not_found"';
  const reading = read([
    init,
    say(quoted),
    { type: 'user', message: { content: [{ type: 'tool_result', content: quoted, is_error: true }] } },
    say(`{"type":"result","is_error":true,"result":"${quoted}"}`),
    result(`I wrote about it: ${quoted}`),
  ]);
  assert.equal(reading.error, '');
  assert.equal(reading.text, `I wrote about it: ${quoted}`);
});

test('no closing event gives no text and no error, and the version still', () => {
  const reading = read([init, say('Halfway there.')]);
  assert.deepEqual(reading, { text: '', error: '', answer: null, version: '2.1.291', tail: '', events: 2 });
});

test('plain text only is no event: it never throws and ends in the tail', () => {
  const reading = read(['Error: something went wrong', '', 'at line 3', '{not json', '[1, 2]', '"a string"', '42', 'null', '{"no": "kind"}']);
  assert.deepEqual(reading, {
    text: '', error: '', answer: null, version: null, events: 0,
    tail: 'Error: something went wrong\nat line 3\n{not json\n[1, 2]\n"a string"\n42\nnull\n{"no": "kind"}',
  });
});

test('the tail keeps only the end of the lines that are not events, within its limit', () => {
  const lines = [];
  for (let i = 0; i < 1000; i += 1) lines.push(`plain line ${i}`);
  const reading = read([...lines, init, 'last words'], ENTRY, { tailLimit: 40 });
  assert.equal(reading.tail.length, 40);
  assert.ok(reading.tail.endsWith('plain line 999\nlast words'), reading.tail);
  assert.equal(read(lines).tail.length, 4096, 'the default limit');
});

test('a decision turn\'s answer is the closing event\'s structured output', () => {
  const answer = { verdict: 'pass', reasons: ['one', 'two'] };
  const reading = read([init, say('Deciding.'), result('', { structured_output: answer })]);
  assert.deepEqual(reading.answer, answer);
  assert.equal(reading.text, '');
  assert.equal(reading.error, '');
  assert.equal(read([init, result('no answer')]).answer, null);
});

test('a line with a carriage return or surrounding spaces is still an event', () => {
  const reading = read([`  ${JSON.stringify(init)}\r`, `${JSON.stringify(result('ok'))}\r`]);
  assert.equal(reading.text, 'ok');
  assert.equal(reading.version, '2.1.291');
});

test('the version comes from the first event only', () => {
  assert.equal(read([say('first'), init, result('x')]).version, null);
});

// §4 "Evidence": the ordinary failure recorded with the format's flags.
test('the recorded ordinary failure plays back: no final text, and the model sentence as the readable error', () => {
  const sentence = 'There\'s an issue with the selected model (no-such-model-for-a-test). It may not exist or you may not have access to it. Run --model to pick a different model.';
  const reading = read([
    { type: 'system', subtype: 'init', claude_code_version: '2.1.291' },
    {
      type: 'assistant', error: 'model_not_found', is_api_error_message: true, parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: sentence }] },
    },
    { type: 'result', subtype: 'success', is_error: true, api_error_status: 404, terminal_reason: 'api_error', result: sentence },
  ]);
  assert.equal(reading.text, '');
  assert.equal(reading.error, sentence);
  assert.equal(reading.version, '2.1.291');
  assert.equal(reading.tail, '');
});

test('the reader applies whatever entry it is given: invented names work the same', () => {
  const entry = {
    flags: ['--fmt'],
    event: { kind: ['k'] },
    version: ['v'],
    closing: { kind: 'END', text: ['out'], isError: ['bad'], answer: ['ans'] },
    message: { kind: 'MSG', parent: ['up'], error: ['err'], content: ['body'], part: { kind: ['t'], value: 'TXT', text: ['s'] } },
  };
  const ok = read([{ k: 'BEGIN', v: '9.9' }, { k: 'END', out: 'done', ans: [1] }, { type: 'result', result: 'ignored' }], entry);
  assert.deepEqual(ok, { text: 'done', error: '', answer: [1], version: '9.9', tail: '{"type":"result","result":"ignored"}', events: 2 },
    'a line without the invented kind is no event');
  const failed = read([{ k: 'MSG', err: 'e', body: [{ t: 'TXT', s: 'the error' }, { t: 'other', s: 'no' }] }], entry);
  assert.equal(failed.error, 'the error');
  assert.equal(read([{ k: 'MSG', up: 'p', err: 'e', body: 'sub' }], entry).error, '');
});

// Every string the entry declares, key paths and values alike.
function declared(value, out = new Set()) {
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) value.forEach(v => declared(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(v => declared(v, out));
  return out;
}

test('output.ts holds none of the names that the entry declares, in code or in comments', () => {
  const source = fs.readFileSync(path.join(here, '..', 'output.ts'), 'utf8');
  const { about, ...rest } = ENTRY;
  assert.ok(about, 'the entry says what it is');
  const names = [...declared(rest)];
  assert.ok(names.includes('--verbose') && names.includes('result'), names.join(' '));
  const offenders = [];
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`['"\`]${escaped}['"\`]`).test(source)) offenders.push(`quoted: ${name}`);
    // A name with an underscore or a hyphen is no plain word, so it may not
    // appear at all, not even in a comment.
    if (/[_-]/.test(name) && source.includes(name)) offenders.push(`anywhere: ${name}`);
  }
  assert.deepEqual(offenders, []);
  // The search is not vacuous.
  assert.ok(new RegExp(`['"\`]result['"\`]`).test(`kind === 'result'`));
});

test('the entry declares the format\'s flags and its parts, and no limit yet', () => {
  assert.deepEqual(ENTRY.flags, ['--output-format', 'stream-json', '--verbose']);
  assert.deepEqual(Object.keys(ENTRY).sort(), ['about', 'closing', 'event', 'flags', 'message', 'version']);
});

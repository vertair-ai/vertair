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
// Without the entry's `limit`, nothing is a limit stop (Quota-Aware Dispatch REQ-02).
const NO_LIMIT = { stop: false, recognised: false, reset: null };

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
    limit: NO_LIMIT, raw: [JSON.stringify(result('All done: the change is in.'))], tokens: null,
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
  // REQ-02: the raw lines hold the output's last line, at most 4 KiB, for the log.
  const { raw, ...kept } = reading;
  assert.deepEqual(raw, [JSON.stringify(result('the final text'))]);
  assert.ok(JSON.stringify(kept).length < 200, 'the reading holds no event');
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
  assert.deepEqual(reading, {
    text: '', error: '', answer: null, version: '2.1.291', tail: '', events: 2, limit: NO_LIMIT, raw: [JSON.stringify(say('Halfway there.'))],
    tokens: null,
  });
});

test('plain text only is no event: it never throws and ends in the tail', () => {
  const reading = read(['Error: something went wrong', '', 'at line 3', '{not json', '[1, 2]', '"a string"', '42', 'null', '{"no": "kind"}']);
  assert.deepEqual(reading, {
    text: '', error: '', answer: null, version: null, events: 0,
    tail: 'Error: something went wrong\nat line 3\n{not json\n[1, 2]\n"a string"\n42\nnull\n{"no": "kind"}',
    limit: NO_LIMIT, raw: ['{"no": "kind"}'], tokens: null,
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
  assert.deepEqual(ok, { text: 'done', error: '', answer: [1], version: '9.9', tail: '{"type":"result","result":"ignored"}', events: 2,
    limit: NO_LIMIT, raw: ['{"type":"result","result":"ignored"}'], tokens: null },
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
  assert.deepEqual(Object.keys(ENTRY).sort(), ['about', 'closing', 'event', 'flags', 'message', 'tokens', 'version']);
});

// Quota-Aware Dispatch REQ-02, R3: the limit's conditions, read through an
// entry of invented names, so that the rule is proved and not one harness.
const LIMITED = {
  flags: [], event: { kind: ['k'] }, version: ['v'],
  closing: { kind: 'END', text: ['out'], isError: ['bad'], answer: ['ans'] },
  message: { kind: 'MSG', parent: ['up'], error: ['err'], content: ['body'], part: { kind: ['t'], value: 'TXT', text: ['s'] } },
  limit: {
    error: 'quota_hit',
    information: { event: { kind: 'METER', path: ['gauge'] }, message: ['meter'] },
    status: ['state'], rejected: 'denied', allowed: 'fine', kind: ['window'], kinds: ['daily', 'weekly'], reset: ['until'],
  },
};
const BEGIN = { k: 'BEGIN', v: '7.7' };
const SPENT = { state: 'denied', window: 'daily', until: 1767000000 };
const stopMsg = (extra = {}) => ({ k: 'MSG', err: 'quota_hit', body: [{ t: 'TXT', s: 'out of quota' }], ...extra });
const meter = gauge => ({ k: 'METER', gauge });
const limitOf = lines => read(lines, LIMITED).limit;

test('REQ-02: a stop with the information on the main agent\'s last message holds every condition and gives its reset time', () => {
  assert.deepEqual(limitOf([BEGIN, stopMsg({ meter: SPENT })]), { stop: true, recognised: true, reset: 1767000000 });
});

test('REQ-02: a stop with the information in an event of its own holds every condition', () => {
  assert.deepEqual(limitOf([BEGIN, meter(SPENT), stopMsg()]), { stop: true, recognised: true, reset: 1767000000 });
  assert.deepEqual(limitOf([BEGIN, meter({ ...SPENT, state: 'fine' }), meter(SPENT), stopMsg()]).recognised, true, 'the last event counts');
  assert.deepEqual(limitOf([BEGIN, meter(SPENT), meter({ ...SPENT, state: 'fine' }), stopMsg()]).recognised, false, 'an earlier event does not');
});

test('REQ-02: the message\'s own information is used when both exist', () => {
  assert.deepEqual(limitOf([BEGIN, meter(SPENT), stopMsg({ meter: { state: 'fine', window: 'daily', until: 1 } })]),
    { stop: true, recognised: false, reset: 1 });
  assert.deepEqual(limitOf([BEGIN, meter({ state: 'fine' }), stopMsg({ meter: { ...SPENT, until: 5 } })]),
    { stop: true, recognised: true, reset: 5 });
});

test('REQ-02: each of the first three conditions missing in turn', () => {
  assert.deepEqual(limitOf([BEGIN, { k: 'MSG', body: 'no error', meter: SPENT }]), { stop: false, recognised: true, reset: 1767000000 }, 'no error');
  assert.deepEqual(limitOf([BEGIN, stopMsg({ err: 'model_missing', meter: SPENT })]).stop, false, 'another error');
  assert.deepEqual(limitOf([BEGIN, stopMsg()]), { stop: true, recognised: false, reset: null }, 'no information');
  assert.equal(limitOf([BEGIN, stopMsg({ meter: { ...SPENT, state: 'denied_soon' } })]).recognised, false, 'another status');
  assert.equal(limitOf([BEGIN, stopMsg({ meter: { ...SPENT, window: 'hourly' } })]).recognised, false, 'an unlisted kind');
  assert.equal(limitOf([BEGIN, stopMsg({ meter: { state: 'denied', until: 9 } })]).recognised, false, 'no kind');
});

test('REQ-02: an earlier message\'s information does not count, and a later message decides the stop', () => {
  assert.deepEqual(limitOf([BEGIN, { k: 'MSG', body: 'earlier', meter: SPENT }, stopMsg()]), { stop: true, recognised: false, reset: null });
  assert.equal(limitOf([BEGIN, stopMsg({ meter: SPENT }), { k: 'MSG', body: 'went on' }]).stop, false);
});

test('REQ-02: a subagent\'s stop never counts, and the main agent\'s message after it decides', () => {
  assert.deepEqual(limitOf([BEGIN, stopMsg({ up: 'call-1', meter: SPENT })]), { stop: false, recognised: false, reset: null });
  assert.equal(limitOf([BEGIN, stopMsg({ up: 'call-1', meter: SPENT }), { k: 'MSG', body: 'finished' }, { k: 'END', out: 'done' }]).stop, false);
  assert.deepEqual(limitOf([BEGIN, stopMsg({ meter: SPENT }), stopMsg({ up: 'call-1' })]).stop, true, 'a later subagent message leaves the main stop');
});

test('REQ-02: an agent that quotes the stop in its text is no stop: displayed text is never read', () => {
  const quoted = JSON.stringify(stopMsg({ meter: SPENT }));
  const reading = read([BEGIN, { k: 'MSG', body: `I saw ${quoted} and quota_hit denied daily` }, { k: 'END', out: quoted }], LIMITED);
  assert.deepEqual(reading.limit, { stop: false, recognised: false, reset: null });
});

test('REQ-02: the reset time is given as the information holds it, or null', () => {
  for (const until of ['soon', 1.5, 1e300, null]) assert.deepEqual(limitOf([BEGIN, stopMsg({ meter: { ...SPENT, until } })]).reset, until);
  assert.equal(limitOf([BEGIN, stopMsg({ meter: { state: 'denied', window: 'daily' } })]).reset, null);
});

test('REQ-02: an entry without `limit` makes nothing a stop, whatever the output holds', () => {
  const { limit: _limit, ...plain } = LIMITED;
  assert.deepEqual(read([BEGIN, meter(SPENT), stopMsg({ meter: SPENT })], plain).limit, { stop: false, recognised: false, reset: null });
});

test('REQ-02: the raw lines are each line with a message error and each information not allowed, cut to 4 KiB, or else the last line', () => {
  const lines = [BEGIN, meter({ state: 'fine' }), meter({ state: 'warn' }), { k: 'MSG', body: 'ok' }, stopMsg({ up: 'c' }), stopMsg({ meter: { state: 'fine' } }), { k: 'END', out: 'x' }]
    .map(line => JSON.stringify(line));
  assert.deepEqual(read(lines, LIMITED).raw, [lines[2], lines[4], lines[5]]);
  assert.deepEqual(read([BEGIN, { k: 'MSG', body: 'ok' }, 'plain last words'], LIMITED).raw, ['plain last words']);
  assert.deepEqual(read([], LIMITED).raw, []);
  const long = JSON.stringify(stopMsg({ body: 'é'.repeat(5000) }));
  const [cut] = read([long], LIMITED).raw;
  assert.ok(Buffer.byteLength(cut) <= 4096 && Buffer.byteLength(cut) >= 4094, `${Buffer.byteLength(cut)} bytes`);
  assert.ok(long.startsWith(cut), 'the start of the line, never a broken character');
});

// Build Cost Telemetry REQ-01, R1: the four counts, read through an entry of
// invented names from the last closing event's totals for each model, summed
// over the models.
const COUNTED = {
  flags: [], event: { kind: ['k'] }, version: ['v'],
  closing: { kind: 'END', text: ['out'], isError: ['bad'], answer: ['ans'] },
  message: { kind: 'MSG', parent: ['up'], error: ['err'], content: ['body'], part: { kind: ['t'], value: 'TXT', text: ['s'] } },
  tokens: { models: ['spend', 'per'], input: ['in'], output: ['out'], cacheWrite: ['c', 'w'], cacheRead: ['c', 'r'] },
};
const use = (i, o, w, r) => ({ in: i, out: o, c: { w, r }, other: 'not read' });
const closed = (per, extra = {}) => ({ k: 'END', out: 'done', spend: { per }, ...extra });
const countsOf = lines => read(lines, COUNTED).tokens;

test('BCT REQ-01: the counts are the last closing event\'s totals, summed over its models', () => {
  assert.deepEqual(countsOf([{ k: 'BEGIN', v: '1' }, closed({ a: use(10, 20, 30, 40) })]), { input: 10, output: 20, cacheWrite: 30, cacheRead: 40 });
  assert.deepEqual(countsOf([closed({ a: use(10, 20, 30, 40), b: use(1, 2, 3, 4) })]), { input: 11, output: 22, cacheWrite: 33, cacheRead: 44 });
  assert.deepEqual(countsOf([closed({ a: use(10, 20, 30, 40) }), closed({ a: use(15, 25, 35, 45) })]),
    { input: 15, output: 25, cacheWrite: 35, cacheRead: 45 }, 'running totals: only the last closing event counts');
  assert.deepEqual(countsOf([closed({ a: use(10, 20, 30, 40) }), closed({ a: use(1, 2, 3, 4) }, { bad: true })]),
    { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 }, 'an error flag does not change which event counts');
  assert.deepEqual(countsOf([closed({ a: use(0, 5, 0, 0) })]), { input: 0, output: 5, cacheWrite: 0, cacheRead: 0 }, 'one count above zero is known');
});

test('BCT REQ-01: counts on any event but the closing one are never read', () => {
  const counted = { k: 'MSG', body: 'working', spend: { per: { a: use(9, 9, 9, 9) } } };
  assert.equal(countsOf([counted, { k: 'OTHER', spend: { per: { a: use(9, 9, 9, 9) } } }]), null, 'no closing event');
  assert.deepEqual(countsOf([counted, closed({ a: use(1, 1, 1, 1) }), counted]), { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 });
});

test('BCT REQ-01: missing or unusable totals, a bad number, or four zeros give unknown counts and change nothing else', () => {
  const unknown = [
    ['no totals', { k: 'END', out: 'done' }],
    ['totals not an object', { k: 'END', out: 'done', spend: { per: 'many' } }],
    ['totals a list', { k: 'END', out: 'done', spend: { per: [use(1, 1, 1, 1)] } }],
    ['totals null', { k: 'END', out: 'done', spend: { per: null } }],
    ['no model', closed({})],
    ['a model that is no object', closed({ a: 7 })],
    ['a missing number', closed({ a: use(1, 1, 1, 1), b: { in: 1, out: 1, c: { w: 1 } } })],
    ['a negative number', closed({ a: use(1, -1, 1, 1) })],
    ['a number that is not whole', closed({ a: use(1, 1.5, 1, 1) })],
    ['a string', closed({ a: use('1', 1, 1, 1) })],
    ['null', closed({ a: use(1, 1, null, 1) })],
    ['infinity', closed({ a: use(1, 1, 1, Infinity) })],
    ['four zeros', closed({ a: use(0, 0, 0, 0), b: use(0, 0, 0, 0) })],
  ];
  const plain = read([{ k: 'BEGIN', v: '1' }, { k: 'END', out: 'done' }], COUNTED);
  for (const [what, closing] of unknown) {
    const reading = read([{ k: 'BEGIN', v: '1' }, closing], COUNTED);
    assert.equal(reading.tokens, null, what);
    const { tokens: _t, ...rest } = reading;
    const { tokens: _p, raw: _r, ...expected } = plain;
    const { raw: _rr, ...got } = rest;
    assert.deepEqual(got, expected, `nothing else changes (${what})`);
  }
  assert.equal(countsOf([closed({ a: use(1, 1, 1, 1) }), { k: 'END', out: 'done' }]), null, 'a later closing event without totals makes them unknown');
});

test('BCT REQ-01: an entry without `tokens` gives unknown counts', () => {
  const { tokens: _tokens, ...plain } = COUNTED;
  assert.equal(read([closed({ a: use(1, 2, 3, 4) })], plain).tokens, null);
});

test('BCT REQ-01: the binding\'s own entry reads the counts the harness prints', () => {
  const at = (value, keys) => keys.reduceRight((inner, key) => ({ [key]: inner }), value);
  const merge = (...parts) => parts.reduce((all, part) => {
    for (const [key, value] of Object.entries(part)) {
      all[key] = all[key] && typeof value === 'object' ? merge(all[key], value) : value;
    }
    return all;
  }, {});
  const t = ENTRY.tokens;
  const model = (i, o, w, r) => merge(at(i, t.input), at(o, t.output), at(w, t.cacheWrite), at(r, t.cacheRead));
  const reading = read([init, result('done', at({ one: model(1, 2, 3, 4), two: model(10, 20, 30, 40) }, t.models))]);
  assert.deepEqual(reading.tokens, { input: 11, output: 22, cacheWrite: 33, cacheRead: 44 });
});

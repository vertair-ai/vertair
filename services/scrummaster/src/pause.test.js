'use strict';

// Quota-Aware Dispatch REQ-05 (the pause record) and REQ-07 (its two rows of
// the project's activity), driven through pause.js with a controlled clock.
// Redis is a Map that outlives a new load of the module, and Core is a
// stand-in that records every command and keeps one row per source message
// id, as Core's record_activity does.
const test = require('node:test');
const assert = require('node:assert/strict');

const redis = require('./redis');
const canonicalWorkItems = require('./canonicalWorkItems');

const START = Date.parse('2026-12-29T08:00:00.000Z');
const MINUTE = 60 * 1000;
const iso = ms => new Date(ms).toISOString();
const PAUSE_MODULE = require.resolve('./pause');

function world(t) {
  t.mock.reset();
  const w = { redis: new Map(), commands: [], rows: new Map(), failPublish: 0 };
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    if (w.failPublish > 0) { w.failPublish -= 1; throw new Error('Redis went away'); }
    w.commands.push({ project, ...payload });
    if (!w.rows.has(payload.sourceMessageId)) w.rows.set(payload.sourceMessageId, { project, ...payload });
    return { deduped: false };
  });
  t.mock.method(redis, 'getClient', () => ({
    async get(key) { return w.redis.has(key) ? w.redis.get(key) : null; },
    async set(key, value) { w.redis.set(key, value); return 'OK'; },
    async del(key) { return w.redis.delete(key) ? 1 : 0; },
  }));
  w.load = () => {
    delete require.cache[PAUSE_MODULE];
    w.pause = require('./pause');
    return w.pause;
  };
  w.load();
  w.rowsOf = kind => [...w.rows.values()].filter(row => row.kind === kind);
  return w;
}

const report = (reportId, minutes) => ({ reportId, resetAt: iso(START + minutes * MINUTE) });

test('the record lives under the project key, in the normalized name', t => {
  const w = world(t);
  assert.equal(w.pause.pauseKey(' Acme '), 'vertair:dispatch:pause:acme');
});

test('a report with a reset ahead starts a pause and publishes dispatch-paused', async t => {
  const w = world(t);
  const result = await w.pause.reportLimit('acme', report('report-1', 30), START);
  const expected = { id: 'pause:report-1', startedAt: iso(START), resetAt: iso(START + 30 * MINUTE) };
  assert.deepEqual(result, { pause: expected, started: true, moved: false });
  assert.deepEqual(await w.pause.readPause('acme'), expected);
  assert.deepEqual(JSON.parse(w.redis.get('vertair:dispatch:pause:acme')), expected);
  assert.deepEqual(w.commands, [{
    project: 'acme',
    command: 'recordActivity',
    actor: 'system',
    kind: 'dispatch-paused',
    occurredAt: iso(START),
    detail: { startedAt: iso(START), resetAt: iso(START + 30 * MINUTE) },
    sourceMessageId: 'pause:report-1:dispatch-paused',
  }]);
});

test('readPause answers null with no pause', async t => {
  const w = world(t);
  assert.equal(await w.pause.readPause('acme'), null);
});

test('a later reset moves the pause, keeping its id and start, and publishes nothing', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  const result = await w.pause.reportLimit('acme', report('report-2', 60), START + 5 * MINUTE);
  const expected = { id: 'pause:report-1', startedAt: iso(START), resetAt: iso(START + 60 * MINUTE) };
  assert.deepEqual(result, { pause: expected, started: false, moved: true });
  assert.deepEqual(await w.pause.readPause('acme'), expected);
  assert.equal(w.commands.length, 1);
});

for (const [name, minutes] of [['an equal', 30], ['an earlier', 20]]) {
  test(`${name} reset changes nothing and publishes nothing`, async t => {
    const w = world(t);
    await w.pause.reportLimit('acme', report('report-1', 30), START);
    const before = w.redis.get('vertair:dispatch:pause:acme');
    const result = await w.pause.reportLimit('acme', report('report-2', minutes), START + MINUTE);
    assert.equal(result.started, false);
    assert.equal(result.moved, false);
    assert.equal(w.redis.get('vertair:dispatch:pause:acme'), before);
    assert.equal(w.commands.length, 1);
  });
}

const permutations = list => (list.length <= 1 ? [list]
  : list.flatMap((item, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [item, ...rest])));

test('three reports in each of the six orders leave one pause at the latest reset', async t => {
  const reports = [report('report-a', 20), report('report-b', 45), report('report-c', 30)];
  const orders = permutations(reports);
  assert.equal(orders.length, 6);
  for (const order of orders) {
    const w = world(t);
    for (const one of order) await w.pause.reportLimit('acme', one, START);
    const pause = await w.pause.readPause('acme');
    assert.deepEqual(pause, { id: `pause:${order[0].reportId}`, startedAt: iso(START), resetAt: iso(START + 45 * MINUTE) });
    assert.deepEqual([...w.redis.keys()], ['vertair:dispatch:pause:acme']);
    assert.equal(w.rowsOf('dispatch-paused').length, 1);
  }
});

test('a report whose reset has passed, or is now, starts no pause', async t => {
  const w = world(t);
  for (const minutes of [-5, 0]) {
    const result = await w.pause.reportLimit('acme', report('report-old', minutes), START);
    assert.deepEqual(result, { pause: null, started: false, moved: false });
  }
  assert.equal(await w.pause.readPause('acme'), null);
  assert.deepEqual(w.commands, []);
});

test('a passed reset leaves a present pause as it is', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  const before = w.redis.get('vertair:dispatch:pause:acme');
  await w.pause.reportLimit('acme', report('report-2', 10), START + 15 * MINUTE);
  assert.equal(w.redis.get('vertair:dispatch:pause:acme'), before);
  assert.equal(w.commands.length, 1);
});

test('an unreadable reset or report id raises and changes nothing', async t => {
  const w = world(t);
  await assert.rejects(w.pause.reportLimit('acme', { reportId: 'r', resetAt: 'soon' }, START), /resetAt is not a time/);
  await assert.rejects(w.pause.reportLimit('acme', { reportId: 'r' }, START), /resetAt is not a time/);
  await assert.rejects(w.pause.reportLimit('acme', { reportId: '', resetAt: iso(START + MINUTE) }, START), /reportId/);
  assert.equal(w.redis.size, 0);
  assert.deepEqual(w.commands, []);
});

test('a reset with an offset is stored in UTC', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', { reportId: 'r', resetAt: '2026-12-29T10:30:00+02:00' }, START);
  assert.equal((await w.pause.readPause('acme')).resetAt, '2026-12-29T08:30:00.000Z');
});

test('two projects pause on their own reports, and one ending leaves the other', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-p', 30), START);
  assert.equal(await w.pause.readPause('beta-co'), null);
  await w.pause.reportLimit('beta-co', report('report-q', 90), START);
  assert.equal((await w.pause.readPause('acme')).resetAt, iso(START + 30 * MINUTE));
  assert.equal((await w.pause.readPause('beta-co')).id, 'pause:report-q');
  await w.pause.endPause('acme', START + 30 * MINUTE);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.equal((await w.pause.readPause('beta-co')).resetAt, iso(START + 90 * MINUTE));
  assert.deepEqual(w.commands.map(c => [c.project, c.kind]),
    [['acme', 'dispatch-paused'], ['beta-co', 'dispatch-paused'], ['acme', 'dispatch-resumed']]);
});

test('a repeated report publishes its row again with the same id, and changes nothing else', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  const before = w.redis.get('vertair:dispatch:pause:acme');
  const result = await w.pause.reportLimit('acme', report('report-1', 30), START + MINUTE);
  assert.deepEqual(result, { pause: JSON.parse(before), started: false, moved: false });
  assert.equal(w.redis.get('vertair:dispatch:pause:acme'), before);
  assert.equal(w.commands.length, 2);
  assert.deepEqual(w.commands[1], w.commands[0]);
  assert.equal(w.rowsOf('dispatch-paused').length, 1);
});

test('a publish that fails at the start keeps the record, and the report handled again publishes the row', async t => {
  const w = world(t);
  w.failPublish = 1;
  await assert.rejects(w.pause.reportLimit('acme', report('report-1', 30), START), /Redis went away/);
  const stored = await w.pause.readPause('acme');
  assert.deepEqual(stored, { id: 'pause:report-1', startedAt: iso(START), resetAt: iso(START + 30 * MINUTE) });
  assert.deepEqual(w.commands, []);

  w.load();
  await w.pause.reportLimit('acme', report('report-1', 30), START + 2 * MINUTE);
  assert.deepEqual(await w.pause.readPause('acme'), stored);
  assert.deepEqual(w.commands.map(c => [c.kind, c.sourceMessageId, c.detail]),
    [['dispatch-paused', 'pause:report-1:dispatch-paused', { startedAt: iso(START), resetAt: iso(START + 30 * MINUTE) }]]);
});

test('a publish that fails at the end keeps the record, and the next end publishes and deletes it', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  w.failPublish = 1;
  await assert.rejects(w.pause.endPause('acme', START + 30 * MINUTE), /Redis went away/);
  assert.equal((await w.pause.readPause('acme')).id, 'pause:report-1');
  assert.equal(w.rowsOf('dispatch-resumed').length, 0);

  const ended = await w.pause.endPause('acme', START + 31 * MINUTE);
  assert.equal(ended.id, 'pause:report-1');
  assert.equal(await w.pause.readPause('acme'), null);
  assert.deepEqual(w.rowsOf('dispatch-resumed').map(row => [row.sourceMessageId, row.occurredAt, row.detail]), [[
    'pause:report-1:dispatch-resumed', iso(START + 31 * MINUTE),
    { startedAt: iso(START), resetAt: iso(START + 30 * MINUTE), endedAt: iso(START + 31 * MINUTE) },
  ]]);
});

test('endPause with no pause does nothing', async t => {
  const w = world(t);
  assert.equal(await w.pause.endPause('acme', START), null);
  assert.deepEqual(w.commands, []);
  assert.equal(w.redis.size, 0);
});

test('endPause publishes dispatch-resumed before it deletes the record', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  let presentAtPublish;
  const original = canonicalWorkItems.publishCommand;
  t.mock.method(canonicalWorkItems, 'publishCommand', async (project, payload) => {
    presentAtPublish = w.redis.has('vertair:dispatch:pause:acme');
    return original(project, payload);
  });
  await w.pause.endPause('acme', START + 30 * MINUTE);
  assert.equal(presentAtPublish, true);
  assert.equal(w.redis.has('vertair:dispatch:pause:acme'), false);
});

test('a pause that moves twice across a new load of the module sends one row of each kind, the second with the final reset', async t => {
  const w = world(t);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  w.load();
  await w.pause.reportLimit('acme', report('report-2', 60), START + 10 * MINUTE);
  await w.pause.reportLimit('acme', report('report-3', 90), START + 20 * MINUTE);
  w.load();
  await w.pause.endPause('acme', START + 90 * MINUTE);

  assert.deepEqual(w.commands.map(c => ({ kind: c.kind, occurredAt: c.occurredAt, detail: c.detail, sourceMessageId: c.sourceMessageId })), [
    {
      kind: 'dispatch-paused', occurredAt: iso(START),
      detail: { startedAt: iso(START), resetAt: iso(START + 30 * MINUTE) },
      sourceMessageId: 'pause:report-1:dispatch-paused',
    },
    {
      kind: 'dispatch-resumed', occurredAt: iso(START + 90 * MINUTE),
      detail: { startedAt: iso(START), resetAt: iso(START + 90 * MINUTE), endedAt: iso(START + 90 * MINUTE) },
      sourceMessageId: 'pause:report-1:dispatch-resumed',
    },
  ]);
  assert.equal(await w.pause.readPause('acme'), null);
});

test('pause.js never enters the admission queue', () => {
  const source = require('node:fs').readFileSync(PAUSE_MODULE, 'utf8');
  assert.doesNotMatch(source, /inProjectQueue\s*\(/);
  assert.doesNotMatch(source, /require\(['"]\.\/admission['"]\)/);
});

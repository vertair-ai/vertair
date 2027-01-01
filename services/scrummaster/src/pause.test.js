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

// ---------------------------------------------------------------------------
// The timers (REQ-06), with a controlled clock and controlled timers
// ---------------------------------------------------------------------------

const registry = require('./registry');

// A clock, a set of timers that fire only when the clock moves past them, a
// queue that runs one section at a time and records whether a section is
// running, and an offer that records its calls and whether it came inside a
// section.
function timed(t, projects = ['acme']) {
  const w = world(t);
  t.mock.method(registry, 'getProjectNames', () => projects);
  w.clock = START;
  w.pending = new Map();
  let next = 0;
  w.unrefs = 0;
  w.setTimer = (fn, ms) => {
    const id = { n: next += 1, due: w.clock + ms, ms, fn, unref() { w.unrefs += 1; } };
    w.pending.set(id.n, id);
    return id;
  };
  w.clearTimer = id => { if (id) w.pending.delete(id.n); };
  w.inSection = false;
  w.sections = 0;
  let queue = Promise.resolve();
  w.inQueue = (project, fn) => {
    const result = queue.then(async () => {
      w.inSection = true; w.sections += 1;
      try { return await fn(); } finally { w.inSection = false; }
    });
    queue = result.catch(() => {});
    return result;
  };
  w.offers = [];
  w.offer = async project => { w.offers.push({ project, inSection: w.inSection }); };
  w.start = () => w.pause.startPauseTimers({
    inQueue: w.inQueue, offer: w.offer, now: () => w.clock, setTimer: w.setTimer, clearTimer: w.clearTimer,
  });
  // Moves the clock to `ms` and fires each timer due by then, letting each
  // one's section and offer finish.
  w.advance = async ms => {
    w.clock = ms;
    for (;;) {
      const due = [...w.pending.values()].filter(id => id.due <= w.clock).sort((a, b) => a.due - b.due)[0];
      if (!due) break;
      w.pending.delete(due.n);
      due.fn();
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
    }
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  };
  t.after(() => w.pause.stopPauseTimers());
  return w;
}

test('before startPauseTimers no function sets a timer', async t => {
  const w = timed(t);
  let set = 0;
  t.mock.method(globalThis, 'setTimeout', () => { set += 1; return { unref() {} }; });
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  await w.pause.reportLimit('acme', report('report-2', 60), START);
  await w.pause.endPause('acme', START + 60 * MINUTE);
  t.mock.restoreAll();
  assert.equal(set, 0);
});

test('startPauseTimers needs inQueue and offer', async t => {
  const w = timed(t);
  await assert.rejects(w.pause.startPauseTimers({ inQueue: w.inQueue }), /inQueue and offer/);
});

test('a start sets one unref\'d timer for the reset, and a move sets it again in its place', async t => {
  const w = timed(t);
  await w.start();
  assert.equal(w.pending.size, 0);
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 30 * MINUTE]);
  await w.pause.reportLimit('acme', report('report-2', 60), START + MINUTE);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 60 * MINUTE]);
  await w.pause.reportLimit('acme', report('report-3', 45), START + 2 * MINUTE);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 60 * MINUTE]);
  assert.equal(w.unrefs, 2);
  assert.equal(w.sections, 0, 'setting a timer enters no queue');
});

test('at the reset one section ends the pause, row then record, and the offer comes once after it', async t => {
  const w = timed(t);
  await w.start();
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  await w.advance(START + 30 * MINUTE);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.deepEqual(w.rowsOf('dispatch-resumed').map(row => row.occurredAt), [iso(START + 30 * MINUTE)]);
  assert.equal(w.sections, 1);
  assert.deepEqual(w.offers, [{ project: 'acme', inSection: false }]);
  assert.equal(w.pending.size, 0);
});

test('a timer that fires while the reset is ahead is set again and ends nothing', async t => {
  const w = timed(t);
  await w.start();
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  // The record moves later behind the timer's back, as a report from another
  // process of the same Redis would.
  w.redis.set('vertair:dispatch:pause:acme', JSON.stringify({ ...(await w.pause.readPause('acme')), resetAt: iso(START + 50 * MINUTE) }));
  await w.advance(START + 30 * MINUTE);
  assert.equal((await w.pause.readPause('acme')).resetAt, iso(START + 50 * MINUTE));
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 50 * MINUTE]);
  assert.deepEqual(w.offers, []);
  assert.equal(w.rowsOf('dispatch-resumed').length, 0);
  await w.advance(START + 50 * MINUTE);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.equal(w.offers.length, 1);
});

test('a timer that fires with no record does nothing', async t => {
  const w = timed(t);
  await w.start();
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  w.redis.clear();
  await w.advance(START + 30 * MINUTE);
  assert.deepEqual(w.offers, []);
  assert.deepEqual(w.commands.map(c => c.kind), ['dispatch-paused']);
  assert.equal(w.pending.size, 0);
});

test('endPause clears the project\'s timer', async t => {
  const w = timed(t);
  await w.start();
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  await w.pause.endPause('acme', START + MINUTE);
  assert.equal(w.pending.size, 0);
});

test('a failed section is logged, never thrown, and tried again a minute later, adding no second row', async t => {
  const w = timed(t);
  t.mock.method(console, 'error', () => {});
  await w.start();
  await w.pause.reportLimit('acme', report('report-1', 30), START);
  // The first end publishes its row but fails before it deletes the record.
  const client = redis.getClient();
  let failDelete = 1;
  t.mock.method(redis, 'getClient', () => ({
    ...client,
    async del(key) { if (failDelete > 0) { failDelete -= 1; throw new Error('Redis went away'); } return client.del(key); },
  }));
  await w.advance(START + 30 * MINUTE);
  assert.equal((await w.pause.readPause('acme')).id, 'pause:report-1');
  assert.deepEqual(w.offers, []);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 31 * MINUTE]);
  assert.equal(console.error.mock.callCount(), 1);

  w.failPublish = 1;
  await w.advance(START + 31 * MINUTE);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 32 * MINUTE]);
  await w.advance(START + 32 * MINUTE);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.equal(w.rowsOf('dispatch-resumed').length, 1);
  assert.equal(w.offers.length, 1);
});

test('a long wait is cut to the largest delay setTimeout keeps, and the early fire sets it again', async t => {
  const w = timed(t);
  await w.start();
  const far = 40 * 24 * 60 * MINUTE;
  await w.pause.reportLimit('acme', { reportId: 'r', resetAt: iso(START + far) }, START);
  assert.deepEqual([...w.pending.values()].map(id => id.ms), [2147483647]);
  await w.advance(START + 2147483647);
  assert.ok(await w.pause.readPause('acme'));
  assert.deepEqual([...w.pending.values()].map(id => id.ms), [far - 2147483647]);
  await w.advance(START + far);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.equal(w.offers.length, 1);
});

test('startPauseTimers sets a timer for each project with a record, and ends a passed pause with no offer', async t => {
  const w = timed(t, ['acme', 'beta-co', 'gamma']);
  await w.pause.reportLimit('acme', report('report-p', 30), START);
  await w.pause.reportLimit('beta-co', report('report-q', 90), START);
  w.clock = START + 60 * MINUTE;
  await w.start();
  assert.equal(await w.pause.readPause('acme'), null);
  assert.equal(w.rowsOf('dispatch-resumed').length, 1);
  assert.deepEqual(w.offers, []);
  assert.deepEqual([...w.pending.values()].map(id => id.due), [START + 90 * MINUTE]);
  await w.advance(START + 90 * MINUTE);
  assert.deepEqual(w.offers.map(o => o.project), ['beta-co']);
});

test('a start-up end that fails is logged, stops neither another project nor the start, and its repeat offers', async t => {
  const w = timed(t, ['acme', 'beta-co']);
  t.mock.method(console, 'error', () => {});
  await w.pause.reportLimit('acme', report('report-p', 30), START);
  await w.pause.reportLimit('beta-co', report('report-q', 30), START);
  w.clock = START + 60 * MINUTE;
  w.failPublish = 1;
  await w.start();
  assert.ok(await w.pause.readPause('acme'));
  assert.equal(await w.pause.readPause('beta-co'), null);
  assert.deepEqual(w.offers, []);
  await w.advance(START + 61 * MINUTE);
  assert.equal(await w.pause.readPause('acme'), null);
  assert.deepEqual(w.offers.map(o => o.project), ['acme']);
});

test('stopPauseTimers clears every timer, and a running section then sets none and offers nothing', async t => {
  const w = timed(t, ['acme', 'beta-co']);
  await w.start();
  await w.pause.reportLimit('acme', report('report-p', 30), START);
  await w.pause.reportLimit('beta-co', report('report-q', 30), START);
  // acme's section waits on a slow read while the stop comes.
  const client = redis.getClient();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(redis, 'getClient', () => ({ ...client, async get(key) { if (key.endsWith(':acme')) await gate; return client.get(key); } }));
  w.clock = START + 30 * MINUTE;
  const acme = [...w.pending.values()].find(id => id.due === START + 30 * MINUTE);
  w.pending.delete(acme.n);
  acme.fn();
  w.pause.stopPauseTimers();
  assert.equal(w.pending.size, 0);
  release();
  await w.advance(START + 30 * MINUTE);
  assert.deepEqual(w.offers, []);
  assert.equal(w.pending.size, 0);
  await w.pause.reportLimit('acme', report('report-2', 90), START + 30 * MINUTE);
  assert.equal(w.pending.size, 0, 'after the stop a report sets no timer');
});

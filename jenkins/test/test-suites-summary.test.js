'use strict';

// The summary that ends the Test stage (REQ-13), with REQ-09's lines of a
// suite that ran twice. Every expected text is this file's own copy of the
// requirement's words.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildSummary, formatDuration } = require('../scripts/test-suites/summary');

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const COMPARED = 'fedcba9876543210fedcba9876543210fedcba98';
const BUILD_URL = 'https://jenkins.example/job/vertair-source/job/PR-9/2/';

function decl(names) {
  return { suites: names.map((name) => ({ name, timeoutMinutes: 10 })) };
}

function plan(names, extra = {}) {
  return { commit: COMMIT, comparedCommit: null, scope: 'every', cause: 'the declaration changed', declaration: decl(names), ...extra };
}

const results = (failing) => ({ passed: 1, failed: failing.length, skipped: 0, failing, unreadable: 0 });
const attempt = (number, extra = {}) => ({ number, exitCode: 0, durationSeconds: 30, results: results([]), timedOut: false, infra: null, log: `x-${number}.log`, ...extra });

const passed = (name, selectedBy = null) => ({ name, status: 'passed', reason: null, selectedBy, attempts: [attempt(1, { durationSeconds: 192 })] });
const second = (name, failing) => ({
  name,
  status: 'passed on the second attempt',
  reason: 'exit code 1',
  selectedBy: null,
  attempts: [attempt(1, { exitCode: 1, results: results(failing) }), attempt(2, { durationSeconds: 42 })],
});
const failed = (name, failing, extra = {}) => ({
  name,
  status: 'failed',
  reason: 'exit code 1',
  selectedBy: null,
  attempts: [attempt(1, { exitCode: 1, results: results(failing), log: `${name}-1.log` }), attempt(2, { exitCode: 1, results: results(failing), log: `${name}-2.log`, ...extra })],
});
const notTested = (name, cause) => ({ name, status: 'not tested', reason: cause, selectedBy: null, attempts: [] });
const notRun = (name) => ({ name, status: 'not run', reason: 'no changed path selects it', selectedBy: null, attempts: [] });

const summary = (p, suites, opts = {}) =>
  buildSummary({ plan: p, outcome: { suites, infra: opts.infra || null }, result: opts.result, buildUrl: BUILD_URL, readLog: opts.readLog || (() => '') });
const lines = (text) => text.split('\n');

test('(a) each <result> form gives its first line', () => {
  const cases = [
    [[passed('a'), passed('b')], {}, 'Declared suites: passed.'],
    [[passed('a'), second('b', ['t'])], {}, 'Declared suites: passed, 1 on the second attempt.'],
    [[failed('a', ['t']), passed('b'), notRun('c')], {}, 'Declared suites: 1 of 2 suites failed.'],
    [[notTested('a', 'the test engine did not answer at test-engine:2376'), notTested('b', 'the test engine did not answer at test-engine:2376')], {}, 'Declared suites: infrastructure failure, nothing was tested.'],
    [[notTested('a', 'the checkout could not be copied into the test engine'), passed('b')], {}, 'Declared suites: infrastructure failure.'],
    [[], { result: 'invalid' }, 'Declared suites: the declaration is invalid. No suite ran.'],
    [[notRun('a')], { result: 'skipped' }, 'Declared suites: skipped.'],
  ];
  for (const [suites, opts, first] of cases) {
    assert.equal(lines(summary(plan(suites.map((s) => s.name)), suites, opts))[0], first);
  }
});

test('(a) each <scope> form gives its second line', () => {
  const changed = plan(['a'], { scope: 'changed', cause: null, comparedCommit: COMPARED });
  assert.equal(lines(summary(changed, [passed('a', 'src/a.js')]))[1], 'Commit 0123456789ab, scope: the suites whose paths match the change since fedcba987654.');
  const every = plan(['a'], { cause: 'the declaration changed' });
  assert.equal(lines(summary(every, [passed('a')]))[1], 'Commit 0123456789ab, scope: every suite, because the declaration changed.');
});

test('the suite lines, in REQ-13\'s order, with the log lines and the Evidence line', () => {
  const suites = [passed('web', 'src/web/app.js'), failed('api', ['broken login']), notRun('docs'), second('cli', ['flaky']), notTested('db', 'the checkout could not be copied into the test engine')];
  const log = Array.from({ length: 20 }, (_, i) => `log line ${i + 1}`).join('\n') + '\n';
  const text = summary(plan(suites.map((s) => s.name), { scope: 'changed', comparedCommit: COMPARED }), suites, { readLog: (name) => (name === 'api-2.log' ? log : '') });
  assert.deepEqual(lines(text), [
    'Declared suites: 1 of 4 suites failed.',
    'Commit 0123456789ab, scope: the suites whose paths match the change since fedcba987654.',
    'api: failed. Attempt 1: exit code 1. Attempt 2: exit code 1. Failing tests: broken login.',
    'db: not tested, the checkout could not be copied into the test engine.',
    ...Array.from({ length: 15 }, (_, i) => `log line ${i + 6}`),
    'cli: passed on the second attempt (0m 42s). Attempt 1: exit code 1. Tests that failed first: flaky.',
    'web: passed (3m 12s), selected by src/web/app.js.',
    'docs: not run, no changed path selects it.',
    'Evidence: https://jenkins.example/job/vertair-source/job/PR-9/2/artifact/test-evidence/evidence.json',
  ]);
  assert.equal(formatDuration(192), '3m 12s');
});

test('(b) REQ-09\'s two lines, word for word, for a pass on the second attempt and a suite that failed twice', () => {
  const suites = [second('api', ['flaky login', 'slow search']), failed('web', ['broken login'], { timedOut: true, exitCode: 137 })];
  const text = summary(plan(['api', 'web']), suites);
  assert.ok(lines(text).includes('api: passed on the second attempt (0m 42s). Attempt 1: exit code 1. Tests that failed first: flaky login, slow search.'), text);
  assert.ok(lines(text).includes('web: failed. Attempt 1: exit code 1. Attempt 2: time limit of 10 minutes exceeded. Failing tests: broken login.'), text);
});

test('a list of failing names gives at most 10, then "and <n> more"; a suite with no result file says so', () => {
  const many = Array.from({ length: 14 }, (_, i) => `t${i + 1}`);
  const text = summary(plan(['a', 'b']), [failed('a', many), failed('b', [], { results: null })]);
  assert.ok(lines(text).includes('a: failed. Attempt 1: exit code 1. Attempt 2: exit code 1. Failing tests: t1, t2, t3, t4, t5, t6, t7, t8, t9, t10 and 4 more.'), text);
  assert.ok(lines(text).includes('b: failed. Attempt 1: exit code 1. Attempt 2: exit code 1. Failing tests: no result file.'), text);
});

test('a long summary first turns the passed and not-run lines into their counts, then drops the log lines', () => {
  const names = Array.from({ length: 60 }, (_, i) => `suite-with-a-long-name-${i}`);
  const suites = [failed('api', ['broken']), ...names.map((n, i) => (i % 2 ? passed(n, `src/${n}/index.js`) : notRun(n)))];
  const text = summary(plan(['api', ...names]), suites, { readLog: () => 'a line of the log\n' });
  assert.ok(text.length <= 3500);
  assert.ok(lines(text).includes('30 suites passed.'), text);
  assert.ok(lines(text).includes('30 suites did not run.'), text);
  assert.ok(lines(text).includes('a line of the log'), 'the log lines stay while the rest fits');
});

test('(c) a summary for 50 suites with 40 failing tests each fits in 3,500 characters and keeps every failed suite\'s line', () => {
  const names = Array.from({ length: 50 }, (_, i) => `suite-${String(i + 1).padStart(2, '0')}`);
  const failing = Array.from({ length: 40 }, (_, i) => `a failing test number ${i + 1}`);
  const log = Array.from({ length: 30 }, (_, i) => `line ${i} of a long log of the suite`).join('\n');
  const text = summary(plan(names), names.map((n) => failed(n, failing)), { readLog: () => log });
  assert.ok(text.length <= 3500, `${text.length} characters`);
  const all = lines(text);
  assert.equal(all[0], 'Declared suites: 50 of 50 suites failed.');
  assert.equal(all[1], 'Commit 0123456789ab, scope: every suite, because the declaration changed.');
  for (const n of names) assert.ok(all.some((l) => l.startsWith(`${n}: failed.`)), `${n}'s line`);
  assert.equal(all[all.length - 1], 'Evidence: https://jenkins.example/job/vertair-source/job/PR-9/2/artifact/test-evidence/evidence.json');
});

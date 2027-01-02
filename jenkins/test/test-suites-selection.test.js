'use strict';

// T2a: REQ-03. The changed paths select the suites whose patterns match them;
// a shared path, the declaration, the build file or an unclaimed path selects
// every suite.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFixtureRepo } = require('./support/fixture-repo');
const { parseDeclaration } = require('../scripts/test-suites/declaration');
const { changedPaths, selectSuites } = require('../scripts/test-suites/selection');

const DECLARATION = {
  shared: ['lib/shared/'],
  noSuite: ['docs/'],
  suites: [
    { name: 'api', image: 'node:22', command: 'npm test', paths: ['services/api/'] },
    { name: 'web', image: 'node:22', command: 'npm test', paths: ['services/web/'] },
  ],
};

const declaration = parseDeclaration(JSON.stringify(DECLARATION)).declaration;

function names(result) {
  return result.selected.map((s) => s.name);
}

// A repository whose first commit holds the declaration and one file in
// every folder. `change(repo)` makes the second commit; the answer is the
// selection between the two.
function selectAfter(change) {
  const repo = createFixtureRepo();
  try {
    repo.write({
      'vertair-test-suites.json': DECLARATION,
      Jenkinsfile: 'pipeline {}\n',
      'services/api/a.js': 'a\n',
      'services/web/w.js': 'w\n',
      'lib/shared/s.js': 's\n',
      'docs/readme.md': 'd\n',
      'other/x.txt': 'x\n',
    });
    const before = repo.commit('base');
    change(repo);
    const after = repo.commit('change');
    const paths = changedPaths(before, after, { cwd: repo.dir });
    return { paths, result: selectSuites(declaration, paths) };
  } finally {
    repo.cleanup();
  }
}

test('a change to a path of the first suite selects only the first, selected by that path', () => {
  const { result } = selectAfter((r) => r.write({ 'services/api/a.js': 'a2\n' }));
  assert.equal(result.scope, 'changed');
  assert.equal(result.cause, null);
  assert.deepEqual(result.selected, [{ name: 'api', selectedBy: 'services/api/a.js' }]);
  assert.deepEqual(result.paths, [{ path: 'services/api/a.js', suites: ['api'] }]);
});

for (const [what, change, cause] of [
  ['the shared path', (r) => r.write({ 'lib/shared/s.js': 's2\n' }), 'lib/shared/s.js is shared'],
  ['the declaration', (r) => r.write({ 'vertair-test-suites.json': { ...DECLARATION, noSuite: [] } }), 'the declaration changed'],
  ['Jenkinsfile', (r) => r.write({ Jenkinsfile: 'pipeline { }\n' }), 'the build file changed'],
  ['an unclaimed path', (r) => r.write({ 'other/x.txt': 'x2\n' }), 'no suite claims other/x.txt'],
]) {
  test(`a change to ${what} selects both suites, with its cause`, () => {
    const { result } = selectAfter(change);
    assert.equal(result.scope, 'every');
    assert.equal(result.cause, cause);
    assert.equal(result.othersCount, 0);
    assert.deepEqual(result.selected, [
      { name: 'api', selectedBy: null },
      { name: 'web', selectedBy: null },
    ]);
  });
}

test('a noSuite path alone selects none', () => {
  const { result } = selectAfter((r) => r.write({ 'docs/readme.md': 'd2\n' }));
  assert.equal(result.scope, 'none');
  assert.equal(result.cause, 'every changed path needs no suite');
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.paths, [{ path: 'docs/readme.md', suites: [] }]);
});

test('a path that matches a suite and noSuite selects the suite', () => {
  const d = parseDeclaration(JSON.stringify({ ...DECLARATION, noSuite: ['**/*.md'] })).declaration;
  const result = selectSuites(d, ['services/web/notes.md']);
  assert.deepEqual(result.selected, [{ name: 'web', selectedBy: 'services/web/notes.md' }]);
});

test('the declaration and the build file select every suite even when noSuite names them', () => {
  const d = parseDeclaration(JSON.stringify({ ...DECLARATION, noSuite: ['vertair-test-suites.json', 'Jenkinsfile'] }))
    .declaration;
  assert.equal(selectSuites(d, ['vertair-test-suites.json']).cause, 'the declaration changed');
  assert.equal(selectSuites(d, ['Jenkinsfile']).cause, 'the build file changed');
});

test('a rename from the first suite folder to the second selects both', () => {
  const { paths, result } = selectAfter((r) => r.move('services/api/a.js', 'services/web/a.js'));
  assert.deepEqual([...paths].sort(), ['services/api/a.js', 'services/web/a.js']);
  assert.equal(result.scope, 'changed');
  assert.deepEqual(result.selected, [
    { name: 'api', selectedBy: 'services/api/a.js' },
    { name: 'web', selectedBy: 'services/web/a.js' },
  ]);
});

test('a deleted file of the second suite selects the second', () => {
  const { paths, result } = selectAfter((r) => r.remove('services/web/w.js'));
  assert.deepEqual(paths, ['services/web/w.js']);
  assert.deepEqual(result.selected, [{ name: 'web', selectedBy: 'services/web/w.js' }]);
});

test('a path with a space, a newline or a non-ASCII letter is read whole', () => {
  const odd = 'services/api/a b\nc é.js';
  const { paths, result } = selectAfter((r) => r.write({ [odd]: 'z\n' }));
  assert.deepEqual(paths, [odd]);
  assert.deepEqual(names(result), ['api']);
});

test('every suite runs with the first causing path, in the diff order, and the count of the others', () => {
  const { paths, result } = selectAfter((r) =>
    r.write({
      'services/api/a.js': 'a2\n',
      'lib/shared/s.js': 's2\n',
      'other/x.txt': 'x2\n',
      'docs/readme.md': 'd2\n',
      Jenkinsfile: 'pipeline { }\n',
    }),
  );
  // git orders the paths by name.
  assert.deepEqual(paths, ['Jenkinsfile', 'docs/readme.md', 'lib/shared/s.js', 'other/x.txt', 'services/api/a.js']);
  assert.equal(result.scope, 'every');
  assert.equal(result.cause, 'the build file changed');
  assert.equal(result.othersCount, 2);
  assert.deepEqual(names(result), ['api', 'web']);
  assert.deepEqual(result.paths, [
    { path: 'Jenkinsfile', suites: ['api', 'web'] },
    { path: 'docs/readme.md', suites: [] },
    { path: 'lib/shared/s.js', suites: ['api', 'web'] },
    { path: 'other/x.txt', suites: ['api', 'web'] },
    { path: 'services/api/a.js', suites: ['api'] },
  ]);
});

test('no path changed when the two commits have the same tree', () => {
  const { paths, result } = selectAfter(() => {});
  assert.deepEqual(paths, []);
  assert.equal(result.scope, 'none');
  assert.equal(result.cause, 'no path changed');
  assert.equal(result.othersCount, 0);
  assert.deepEqual(result.selected, []);
});

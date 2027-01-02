'use strict';

// T1: the path patterns of vertair-test-suites.json (REQ-01) and the pattern
// row of REQ-02's table.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { patternError, matchPattern } = require('../scripts/test-suites/patterns');

test('any other character matches itself, case-sensitively, against the whole path', () => {
  assert.equal(matchPattern('README.md', 'README.md'), true);
  assert.equal(matchPattern('README.md', 'readme.md'), false);
  assert.equal(matchPattern('docs/a.md', 'docs/a.md/b'), false);
  assert.equal(matchPattern('docs', 'docs/a.md'), false);
});

test('* matches any characters within one segment, none included, and never /', () => {
  assert.equal(matchPattern('docs/*.md', 'docs/guide.md'), true);
  assert.equal(matchPattern('docs/*.md', 'docs/.md'), true);
  assert.equal(matchPattern('docs/*.md', 'docs/sub/guide.md'), false);
  assert.equal(matchPattern('a*b*c', 'axxbyyc'), true);
  assert.equal(matchPattern('a*b*c', 'axxcyyb'), false);
  assert.equal(matchPattern('*', 'a/b'), false);
});

test('** as a whole segment matches zero, one and three segments', () => {
  assert.equal(matchPattern('src/**/x.js', 'src/x.js'), true);
  assert.equal(matchPattern('src/**/x.js', 'src/a/x.js'), true);
  assert.equal(matchPattern('src/**/x.js', 'src/a/b/c/x.js'), true);
  assert.equal(matchPattern('src/**/x.js', 'lib/a/x.js'), false);
  assert.equal(matchPattern('**', 'any/path/at/all'), true);
});

test('a pattern that ends with / matches every path below that folder', () => {
  assert.equal(matchPattern('services/core/', 'services/core/src/index.js'), true);
  assert.equal(matchPattern('services/core/', 'services/core/a'), true);
  // `services/core/` is `services/core/**`, whose `**` also matches zero segments.
  for (const p of ['services/core', 'services/core/a', 'services/core/a/b', 'services/cor', 'x/services/core/a']) {
    assert.equal(matchPattern('services/core/', p), matchPattern('services/core/**', p), p);
  }
  assert.equal(matchPattern('services/core/', 'services/cor'), false);
  assert.equal(matchPattern('services/core/', 'services/core-x/a'), false);
  assert.equal(matchPattern('services/core/', 'services/Core/a'), false);
});

test('an invalid pattern matches nothing', () => {
  assert.equal(matchPattern('a/?', 'a/b'), false);
});

test('each forbidden form gives its rule text', () => {
  const cases = [
    ['', 'it is empty'],
    ['/abs', 'it starts with /'],
    ['a\\b', 'it contains \\'],
    ['!a', 'it contains !'],
    ['a[b', 'it contains ['],
    ['a]b', 'it contains ]'],
    ['a{b', 'it contains {'],
    ['a}b', 'it contains }'],
    ['a?b', 'it contains ?'],
    ['a//b', 'it has an empty segment'],
    ['a/./b', 'it has a . or .. segment'],
    ['a/../b', 'it has a . or .. segment'],
    ['a/**b', '** must be a whole segment'],
    ['a/b**/c', '** must be a whole segment'],
  ];
  for (const [pattern, rule] of cases) {
    assert.equal(patternError(pattern), rule, JSON.stringify(pattern));
  }
  assert.equal(patternError('a?[b'), 'it contains ?', 'the first forbidden character');
  for (const valid of ['a', 'a/b/', '**', 'src/**/x.js', '*.md', '.github/x']) {
    assert.equal(patternError(valid), null, valid);
  }
});

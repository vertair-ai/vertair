'use strict';

// REQ-03: the changed paths, and the suites they select.

const { execFileSync } = require('node:child_process');
const { matchPattern } = require('./patterns');
const { DECLARATION_FILE } = require('./paths');

const BUILD_FILE = 'Jenkinsfile';

// `git diff --name-only --no-renames -z <compared> <tested>`, split on the
// zero byte so that every path is read whole, in the diff's order. Without
// rename detection a renamed file gives its old and its new path, and a
// deleted file its old path.
function changedPaths(compared, tested, { cwd } = {}) {
  const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', compared, tested, '--'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).toString('utf8');
  return out.split('\0').filter((p) => p !== '');
}

// The cause of a path that makes every suite run (rules 1, 2 and 5), or null.
function everyCause(declaration, path) {
  if (path === DECLARATION_FILE) return 'the declaration changed';
  if (path === BUILD_FILE) return 'the build file changed';
  if (declaration.shared.some((p) => matchPattern(p, path))) return `${path} is shared`;
  return null;
}

// Applies REQ-03's five rules to each path in order. Returns
// {scope, cause, othersCount, paths, selected} as plan.json holds them.
function selectSuites(declaration, paths) {
  const all = declaration.suites.map((s) => s.name);
  const causes = [];
  const entries = paths.map((path) => {
    const cause = everyCause(declaration, path);
    if (cause) {
      causes.push(cause);
      return { path, suites: [...all] };
    }
    const suites = declaration.suites.filter((s) => s.paths.some((p) => matchPattern(p, path))).map((s) => s.name);
    if (suites.length) return { path, suites };
    if (declaration.noSuite.some((p) => matchPattern(p, path))) return { path, suites: [] };
    causes.push(`no suite claims ${path}`);
    return { path, suites: [...all] };
  });

  if (causes.length) {
    return {
      scope: 'every',
      cause: causes[0],
      othersCount: causes.length - 1,
      paths: entries,
      selected: all.map((name) => ({ name, selectedBy: null })),
    };
  }
  const selected = [];
  for (const name of all) {
    const by = entries.find((e) => e.suites.includes(name));
    if (by) selected.push({ name, selectedBy: by.path });
  }
  if (selected.length) {
    return { scope: 'changed', cause: null, othersCount: 0, paths: entries, selected };
  }
  return {
    scope: 'none',
    cause: paths.length ? 'every changed path needs no suite' : 'no path changed',
    othersCount: 0,
    paths: entries,
    selected: [],
  };
}

module.exports = { changedPaths, selectSuites, BUILD_FILE };

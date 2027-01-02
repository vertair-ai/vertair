'use strict';

// The plan of a build: which suites run and why (REQ-02 to REQ-05). `plan`
// writes it to .vertair-test-run/plan.json, and the later commands read it.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { RUN_DIR } = require('./paths');
const { readDeclarationAt } = require('./declaration');
const { changedPaths, selectSuites } = require('./selection');
const { comparedCommit } = require('./compare');

const PLAN_FILE = 'plan.json';

function rev(ref, cwd) {
  return execFileSync('git', ['rev-parse', '--verify', ref], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();
}

function every(declaration, cause, paths = []) {
  return {
    scope: 'every',
    cause,
    othersCount: 0,
    paths,
    selected: declaration.suites.map((s) => ({ name: s.name, selectedBy: null })),
  };
}

// {declared: false}, {declared: true, valid: false, errors}, or the plan.
// `lastPassed` and `git` go to comparedCommit, for the tests.
function buildPlan({ project, env = {}, cwd, lastPassed, git } = {}) {
  const commit = rev('HEAD', cwd);
  const tree = rev('HEAD^{tree}', cwd);
  const own = readDeclarationAt(commit, { cwd });
  if (own.present && !own.ok) return { declared: true, valid: false, errors: own.errors };

  const compared = comparedCommit({ tested: commit, env, project, cwd, lastPassed, git });

  let declaration;
  let selection;
  if (own.present) {
    declaration = own.declaration;
    if (compared.commit === null) {
      selection = every(declaration, compared.cause);
    } else {
      selection = selectSuites(declaration, changedPaths(compared.commit, commit, { cwd }));
    }
  } else {
    if (compared.commit === null) return { declared: false };
    const old = readDeclarationAt(compared.commit, { cwd });
    if (!old.present) return { declared: false };
    // The specification leaves this case open: the tested commit has no
    // declaration and the compared commit's is invalid. It counts as invalid.
    if (!old.ok) return { declared: true, valid: false, errors: old.errors };
    declaration = old.declaration;
    const paths = selectSuites(declaration, changedPaths(compared.commit, commit, { cwd })).paths;
    selection = every(declaration, 'the declaration was removed', paths);
  }

  return {
    commit,
    tree,
    comparedCommit: compared.commit,
    scope: selection.scope,
    cause: selection.cause,
    othersCount: selection.othersCount,
    paths: selection.paths,
    selected: selection.selected,
    full: selection.selected.length === declaration.suites.length,
    declaration,
  };
}

function planFile(cwd) {
  return path.join(cwd || process.cwd(), RUN_DIR, PLAN_FILE);
}

function writePlan(plan, cwd) {
  const file = planFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
}

// The plan, or null when there is none.
function readPlan(cwd) {
  let text;
  try {
    text = fs.readFileSync(planFile(cwd), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(text);
}

module.exports = { buildPlan, writePlan, readPlan, PLAN_FILE };

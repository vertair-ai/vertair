'use strict';

// REQ-04: the commit a build compares with. None of these cases fails: when
// there is nothing to compare with, `commit` is null and `cause` says why, and
// every suite runs. The function fetches at most once, because `scope` runs
// inside Resolve's limit of 60 seconds.

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TESTED_TREE = path.join(__dirname, '..', 'tested-tree.sh');
const FETCH_TIMEOUT_MS = 30000;

// Runs git and answers {code, stdout}; it never throws.
function runGit(args, { cwd, timeout } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { code: r.status === null ? 128 : r.status, stdout: r.stdout || '' };
}

// The commit of the branch's last passed build, from tested-tree.sh, or null.
function defaultLastPassed(project, env) {
  return (branch) => {
    if (!project || !branch) return null;
    const r = spawnSync('bash', [TESTED_TREE, 'last-passed', project, branch], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const commit = (r.stdout || '').trim();
    return r.status === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) ? commit : null;
  };
}

function hasCommit(git, cwd, ref) {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd }).code === 0;
}

function unreadable(commit) {
  return { commit: null, cause: `the compared commit ${commit} cannot be read` };
}

// {commit, cause}: the compared commit of REQ-04, or null with its cause.
// `git` may replace the runner of git commands, for the tests.
function comparedCommit({ tested, env = {}, project, cwd, lastPassed, git = runGit } = {}) {
  const fetch = (args) => git(['fetch', '--quiet', '--no-tags', 'origin', ...args], { cwd, timeout: FETCH_TIMEOUT_MS });

  if (env.CHANGE_ID) {
    const target = env.CHANGE_TARGET;
    if (target === 'prod') return { commit: null, cause: 'this is a release commit' };
    const ref = `origin/${target}`;
    if (!hasCommit(git, cwd, ref)) fetch([`+refs/heads/${target}:refs/remotes/origin/${target}`]);
    const r = git(['merge-base', tested, ref], { cwd });
    const commit = r.stdout.trim();
    if (r.code !== 0 || !commit) return unreadable(`merge-base ${ref}`);
    return { commit, cause: null };
  }

  const branch = env.BRANCH_NAME;
  const last = (lastPassed || defaultLastPassed(project, env))(branch);
  if (!last) return { commit: null, cause: `no earlier build of ${branch} passed` };
  if (hasCommit(git, cwd, last)) return { commit: last, cause: null };
  fetch([last]);
  if (hasCommit(git, cwd, last)) return { commit: last, cause: null };
  return unreadable(last);
}

module.exports = { comparedCommit, runGit };

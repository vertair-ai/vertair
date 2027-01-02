'use strict';

// A git repository with a bare `origin`, in a temporary folder, for the tests
// of the declared test suites. Nothing here reaches the network.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_TERMINAL_PROMPT: '0',
};
// The suite also runs inside a build. The build's own settings say which commit
// it compares with, so no test may inherit them.
for (const name of ['CHANGE_ID', 'CHANGE_TARGET', 'CHANGE_BRANCH', 'BRANCH_NAME', 'BUILD_TAG', 'BUILD_URL', 'JENKINS_HOME']) delete GIT_ENV[name];

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString('utf8')
    .trim();
}

// {root, origin, dir, git(...args), write(files), remove(...paths),
//  commit(message), push(branch), cleanup()}. `dir` is the working clone, on
// branch `dev`; `write` takes {path: text}, or {path: object} for JSON.
function createFixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-fixture-'));
  const origin = path.join(root, 'origin.git');
  const dir = path.join(root, 'work');
  runGit(['init', '--quiet', '--bare', '--initial-branch=dev', origin], root);
  runGit(['config', 'uploadpack.allowAnySHA1InWant', 'true'], origin);
  runGit(['init', '--quiet', '--initial-branch=dev', dir], root);
  runGit(['remote', 'add', 'origin', origin], dir);
  // The runner's folders are left in the workspace, never committed.
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.vertair-test-run/\ntest-evidence/\n');

  const repo = {
    root,
    origin,
    dir,
    git: (...args) => runGit(args, dir),
    write(files) {
      for (const [file, content] of Object.entries(files)) {
        const full = path.join(dir, file);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
      }
    },
    remove(...files) {
      runGit(['rm', '--quiet', '--', ...files], dir);
    },
    move(from, to) {
      fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      runGit(['mv', from, to], dir);
    },
    // Commits every change and returns the commit id.
    commit(message = 'change') {
      runGit(['add', '--all'], dir);
      runGit(['commit', '--quiet', '--allow-empty', '-m', message], dir);
      return runGit(['rev-parse', 'HEAD'], dir);
    },
    push(branch = 'dev') {
      runGit(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], dir);
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return repo;
}

module.exports = { createFixtureRepo, GIT_ENV };

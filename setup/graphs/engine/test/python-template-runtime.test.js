'use strict';

// The User Guide offers Dockerfile-python.template in Step 1 and starts the
// agent runtime with pm2 and tini in Step 4 (BF-102). These checks read the
// template and confirm the image it builds has what that start needs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DOCKER_TEMPLATES_DIR = path.join(__dirname, '..', '..', '..', '..', 'Docker Templates');

function readTemplate(name) {
  return fs.readFileSync(path.join(DOCKER_TEMPLATES_DIR, name), 'utf8');
}

// Joins backslash-continued lines, so a RUN that spans lines reads as one.
function logicalLines(content) {
  return content.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
}

// The package names each `npm install -g` installs, up to the end of its command.
function globalNpmInstalls(content) {
  const installs = [];
  for (const line of logicalLines(content)) {
    if (/^\s*#/.test(line)) continue;
    for (const match of line.matchAll(/npm\s+install\s+-g\s+([^&|;]*)/g)) {
      installs.push(match[1].trim().split(/\s+/).filter((word) => !word.startsWith('-')));
    }
  }
  return installs;
}

// The package names each `apt-get install` installs, up to the end of its command.
function aptGetInstalls(content) {
  const installs = [];
  for (const line of logicalLines(content)) {
    if (/^\s*#/.test(line)) continue;
    for (const match of line.matchAll(/apt-get\s+install\s+([^&|;]*)/g)) {
      installs.push(match[1].trim().split(/\s+/).filter((word) => !word.startsWith('-')));
    }
  }
  return installs;
}

const PYTHON_TEMPLATE = 'Dockerfile-python.template';

test('Dockerfile-python.template: pm2 and redis are installed by one global npm install', () => {
  const installs = globalNpmInstalls(readTemplate(PYTHON_TEMPLATE));
  assert.ok(
    installs.some((packages) => packages.includes('pm2') && packages.includes('redis')),
    `no npm install -g installs both pm2 and redis: ${JSON.stringify(installs)}`,
  );
});

test('Dockerfile-python.template: tini is in an apt-get install list', () => {
  const installs = aptGetInstalls(readTemplate(PYTHON_TEMPLATE));
  assert.ok(
    installs.some((packages) => packages.includes('tini')),
    `no apt-get install installs tini: ${JSON.stringify(installs)}`,
  );
});

test('Dockerfile-python.template: NODE_PATH is /usr/lib/node_modules, where NodeSource puts global packages', () => {
  const values = [...readTemplate(PYTHON_TEMPLATE).matchAll(/^\s*ENV\s+NODE_PATH[=\s]+(\S+)\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(values, ['/usr/lib/node_modules']);
});

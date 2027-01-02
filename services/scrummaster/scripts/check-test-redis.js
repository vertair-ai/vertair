#!/usr/bin/env node
'use strict';

// Fail fast, saying what is missing, when the Redis this package's
// Redis-backed test files need is not listening.
//
// Without this a bare `npm test` looks like it is working and then simply
// sits there: the Redis client retries a refused connection rather than
// failing, so the first such file hangs until the whole run is killed, with
// nothing on screen explaining why.
//
// A TCP connect and nothing more. It deliberately starts nothing: which
// containers run, and when, is the caller's decision, and a test command that
// quietly brings infrastructure up on its own is a worse surprise than one
// that stops and names what it needs.

const net = require('node:net');

const CONNECT_TIMEOUT_MS = 1500;

// The default for a developer's own run: the test compose file's Redis
// (services/core/docker-compose.test.yml).
const DEFAULT_TEST_REDIS = 'localhost:16399';

// TEST_REDIS, `<host>:<port>`, is the setting a suite declares to say where
// its Redis is. When it is unset, the older per-variable overrides still
// apply, and then the default.
function parseTestRedis(value) {
  const match = /^([^\s:]+):(\d+)$/.exec(value);
  const port = match ? Number(match[2]) : NaN;
  if (!match || port < 1 || port > 65535) {
    throw new Error(`TEST_REDIS must be <host>:<port>, such as localhost:16399; it is "${value}"`);
  }
  return { host: match[1], port: String(port) };
}

// The address the host/port test files dial, as { host, port } with the port
// a string (the form REDIS_PORT takes in a child's environment).
function testRedisAddress(env = process.env) {
  if (env.TEST_REDIS) return parseTestRedis(env.TEST_REDIS);
  const fallback = parseTestRedis(DEFAULT_TEST_REDIS);
  return {
    host: env.REDIS_TEST_HOST || fallback.host,
    port: env.REDIS_TEST_PORT || fallback.port,
  };
}

// The address the URL test files dial (test/streams.test.js,
// test/idempotency.test.js), which also honour REDIS_TEST_URL when TEST_REDIS
// is unset.
function testRedisUrl(env = process.env) {
  if (env.TEST_REDIS) {
    const { host, port } = parseTestRedis(env.TEST_REDIS);
    return `redis://${host}:${port}`;
  }
  return env.REDIS_TEST_URL || `redis://${DEFAULT_TEST_REDIS}`;
}

// Every address the test files will dial, so that whatever a caller has set,
// this checks the addresses the tests will actually use.
function targets(env = process.env) {
  const found = new Map();

  const url = testRedisUrl(env);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`REDIS_TEST_URL is not a URL: ${url}`);
  }
  const urlPort = Number(parsed.port) || 6379;
  found.set(`${parsed.hostname}:${urlPort}`, { host: parsed.hostname, port: urlPort });

  const { host, port } = testRedisAddress(env);
  found.set(`${host}:${Number(port)}`, { host, port: Number(port) });

  return [...found.values()];
}

function canConnect({ host, port }) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const done = result => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function main() {
  let addresses;
  try {
    addresses = targets();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const unreachable = [];
  for (const target of addresses) {
    if (!(await canConnect(target))) unreachable.push(`${target.host}:${target.port}`);
  }
  if (unreachable.length === 0) return;

  console.error(
    `\nSeveral of this package's test files talk to a real Redis, and nothing is listening on ` +
    `${unreachable.join(', ')}.\n\n` +
    `Start the one the tests expect, from the repository root:\n\n` +
    `  docker compose -f services/core/docker-compose.test.yml up --wait\n\n` +
    `and stop it again when you are done:\n\n` +
    `  docker compose -f services/core/docker-compose.test.yml down -v\n\n` +
    `To run a test file that needs no Redis without this check, add --ignore-scripts.\n`
  );
  process.exit(1);
}

module.exports = { DEFAULT_TEST_REDIS, testRedisAddress, testRedisUrl, targets };

if (require.main === module) main();

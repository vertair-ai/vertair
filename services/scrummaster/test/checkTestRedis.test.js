'use strict';

// The guard `npm test` runs before anything else (scripts/check-test-redis.js).
// Exercised as the test run itself invokes it — spawned as a process, with its
// real exit status and its real output — because the whole point of it is what
// a caller sees when the prerequisite is missing.

const path = require('node:path');
const { execFile } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-test-redis.js');
const { testRedisAddress, testRedisUrl, targets } = require(SCRIPT);

function run(env) {
  return new Promise(resolve => {
    execFile(process.execPath, [SCRIPT], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('the check passes when the Redis the tests need is listening', async () => {
  const result = await run({
    TEST_REDIS: '',
    REDIS_TEST_URL: '',
    REDIS_TEST_HOST: testRedisAddress().host,
    REDIS_TEST_PORT: testRedisAddress().port,
  });
  assert.equal(result.code, 0, `the check must pass against the running test Redis, got: ${result.stderr}`);
});

test('the check fails fast and names what to start when nothing is listening', async () => {
  // A port nothing in this repository binds.
  const result = await run({ TEST_REDIS: '', REDIS_TEST_URL: '', REDIS_TEST_HOST: 'localhost', REDIS_TEST_PORT: '16498' });

  assert.equal(result.code, 1, 'a missing prerequisite must fail the run, not let it hang');
  assert.match(result.stderr, /localhost:16498/, 'it must say which address it could not reach');
  assert.match(
    result.stderr,
    /docker compose -f services\/core\/docker-compose\.test\.yml up --wait/,
    'and name the one thing that provides it'
  );
});

// --- TEST_REDIS: the address a suite declares. These need no Redis. ---

// The addresses, copied here rather than read from the module.
const EXPECTED_DEFAULT = { host: 'localhost', port: '16399' };

test('with TEST_REDIS unset, the address is localhost:16399', () => {
  assert.deepEqual(testRedisAddress({}), EXPECTED_DEFAULT);
  assert.equal(testRedisUrl({}), 'redis://localhost:16399');
  assert.deepEqual(targets({}), [{ host: 'localhost', port: 16399 }]);
});

test('with TEST_REDIS=redis:6379, the address is redis:6379', () => {
  const env = { TEST_REDIS: 'redis:6379' };
  assert.deepEqual(testRedisAddress(env), { host: 'redis', port: '6379' });
  assert.equal(testRedisUrl(env), 'redis://redis:6379');
  assert.deepEqual(targets(env), [{ host: 'redis', port: 6379 }]);
});

test('TEST_REDIS takes precedence over the older overrides', () => {
  const env = {
    TEST_REDIS: 'redis:6379',
    REDIS_TEST_URL: 'redis://elsewhere:1',
    REDIS_TEST_HOST: 'elsewhere',
    REDIS_TEST_PORT: '2',
  };
  assert.deepEqual(testRedisAddress(env), { host: 'redis', port: '6379' });
  assert.equal(testRedisUrl(env), 'redis://redis:6379');
});

test('with TEST_REDIS unset, the older overrides still apply', () => {
  const env = { REDIS_TEST_URL: 'redis://u:7', REDIS_TEST_HOST: 'h', REDIS_TEST_PORT: '8' };
  assert.deepEqual(testRedisAddress(env), { host: 'h', port: '8' });
  assert.equal(testRedisUrl(env), 'redis://u:7');
});

for (const value of ['x', 'redis', 'redis:', ':6379', 'redis:port', 'redis:0', 'redis:70000', 'a:b:1']) {
  test(`a TEST_REDIS of "${value}" is refused, naming the setting`, () => {
    assert.throws(() => testRedisAddress({ TEST_REDIS: value }), /TEST_REDIS/);
    assert.throws(() => testRedisUrl({ TEST_REDIS: value }), /TEST_REDIS/);
  });
}

test('with TEST_REDIS=x, the check stops with a message that names the setting', async () => {
  const result = await run({ TEST_REDIS: 'x' });
  assert.equal(result.code, 1, 'an address that is not <host>:<port> must stop the check');
  assert.match(result.stderr, /TEST_REDIS/, 'it must name the setting');
  assert.match(result.stderr, /<host>:<port>/, 'and say the form it takes');
});

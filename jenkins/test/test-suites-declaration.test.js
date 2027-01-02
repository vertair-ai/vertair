'use strict';

// T1: the declaration vertair-test-suites.json (REQ-01) and the lines of an
// invalid one (REQ-02). The texts REQ-02 gives word for word are copied here,
// not taken from the module.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  parseDeclaration,
  invalidLines,
  readDeclarationAt,
} = require('../scripts/test-suites/declaration');

const FIRST = 'Declared suites: the declaration is invalid. No suite ran.';

function minimalSuite(extra = {}) {
  return { name: 'api', image: 'node:22', command: 'npm test', paths: ['services/api/'], ...extra };
}

function minimalService(extra = {}) {
  return { name: 'db', image: 'postgres:16', port: 5432, addressSetting: 'DB_ADDRESS', ready: 'pg_isready', ...extra };
}

function lines(doc) {
  const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
  const result = parseDeclaration(text);
  assert.equal(result.ok, false, 'the declaration is invalid');
  return invalidLines(result.errors);
}

test('a declaration that uses every field is read with its values', () => {
  const doc = {
    shared: ['package.json', 'lib/**/*.js'],
    noSuite: ['docs/', '*.md'],
    suites: [
      {
        name: 'core',
        image: 'node:22-alpine',
        command: 'cd services/core && npm ci && npm test',
        paths: ['services/core/'],
        timeoutMinutes: 45,
        memoryMiB: 2048,
        diskMiB: 4096,
        services: [
          {
            name: 'postgres',
            image: 'postgres:16',
            port: 5432,
            addressSetting: 'TEST_POSTGRES',
            ready: 'pg_isready -U test',
            readyTimeoutSeconds: 60,
            memoryMiB: 256,
            environment: { POSTGRES_PASSWORD: 'test', pg_user: 'test' },
          },
        ],
      },
    ],
  };
  const result = parseDeclaration(JSON.stringify(doc));
  assert.equal(result.ok, true);
  assert.deepEqual(result.declaration, doc);
});

test('a declaration with only the required fields gets every default of the table', () => {
  const doc = { suites: [minimalSuite({ services: [minimalService()] })] };
  const result = parseDeclaration(JSON.stringify(doc));
  assert.equal(result.ok, true);
  assert.deepEqual(result.declaration, {
    shared: [],
    noSuite: [],
    suites: [
      {
        name: 'api',
        image: 'node:22',
        command: 'npm test',
        paths: ['services/api/'],
        timeoutMinutes: 30,
        memoryMiB: 1024,
        diskMiB: 2048,
        services: [
          {
            name: 'db',
            image: 'postgres:16',
            port: 5432,
            addressSetting: 'DB_ADDRESS',
            ready: 'pg_isready',
            readyTimeoutSeconds: 120,
            memoryMiB: 512,
            environment: {},
          },
        ],
      },
    ],
  });
  const bare = parseDeclaration(JSON.stringify({ suites: [minimalSuite()] }));
  assert.deepEqual(bare.declaration.suites[0].services, []);
});

test('each row of REQ-02 gives its line, word for word, after the first line', () => {
  let readerMessage;
  try {
    JSON.parse('{"suites": [');
  } catch (err) {
    readerMessage = err.message;
  }
  const rows = [
    ['{"suites": [', `vertair-test-suites.json: (root): the file is not valid JSON (${readerMessage}).`],
    ['[]', 'vertair-test-suites.json: (root): must be an object.'],
    [{ suites: [minimalSuite()], extra: 1 }, 'vertair-test-suites.json: extra: is not a known field.'],
    [{ suites: [minimalSuite()], constructor: 1 }, 'vertair-test-suites.json: constructor: is not a known field.'],
    [{ shared: [] }, 'vertair-test-suites.json: suites: is required.'],
    [{ suites: [minimalSuite({ image: 5 })] }, 'vertair-test-suites.json: suites[0].image: must be a string.'],
    [{ suites: [minimalSuite({ timeoutMinutes: 1.5 })] }, 'vertair-test-suites.json: suites[0].timeoutMinutes: must be a whole number.'],
    [{ suites: 'all' }, 'vertair-test-suites.json: suites: must be a list.'],
    [{ suites: [minimalSuite({ services: [minimalService({ environment: [] })] })] },
      'vertair-test-suites.json: suites[0].services[0].environment: must be an object.'],
    [{ suites: [minimalSuite({ services: [minimalService({ port: 70000 })] })] },
      'vertair-test-suites.json: suites[0].services[0].port: must be between 1 and 65535.'],
    [{ suites: [] }, 'vertair-test-suites.json: suites: must hold 1 to 50 entries.'],
    [{ suites: [minimalSuite({ command: '' })] }, 'vertair-test-suites.json: suites[0].command: must be 1 to 2000 characters.'],
    [{ suites: [minimalSuite({ name: '-api' })] },
      'vertair-test-suites.json: suites[0].name: must be lowercase letters, digits and hyphens, starting with a letter or a digit.'],
    [{ suites: [minimalSuite({ services: [minimalService({ addressSetting: '1DB' })] })] },
      'vertair-test-suites.json: suites[0].services[0].addressSetting: must be uppercase letters, digits and _, not starting with a digit.'],
    [{ suites: [minimalSuite({ services: [minimalService({ addressSetting: 'VERTAIR_DB' })] })] },
      'vertair-test-suites.json: suites[0].services[0].addressSetting: must not start with VERTAIR_.'],
    [{ suites: [minimalSuite({ image: 'node 22' })] },
      'vertair-test-suites.json: suites[0].image: must be an image reference with no spaces.'],
    [{ suites: [minimalSuite(), minimalSuite({ paths: ['web/'] })] },
      'vertair-test-suites.json: suites[1].name: repeats "api" of suites[0].name.'],
    [{ suites: [minimalSuite({ paths: ['src/**x'] })] },
      'vertair-test-suites.json: suites[0].paths[0]: "src/**x" is not a valid path pattern: ** must be a whole segment.'],
  ];
  for (const [doc, expected] of rows) {
    const got = lines(doc);
    assert.equal(got[0], FIRST);
    assert.deepEqual(got.slice(1), [expected], JSON.stringify(doc));
  }
});

test('the names of environment may hold lowercase letters, and a wrong form gives the setting reason', () => {
  const ok = parseDeclaration(JSON.stringify({
    suites: [minimalSuite({ services: [minimalService({ environment: { pg_user: 'x', VERTAIR_X: 'y', EMPTY: '' } })] })],
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(lines({ suites: [minimalSuite({ services: [minimalService({ environment: { '1x': 'y' } })] })] }).slice(1), [
    'vertair-test-suites.json: suites[0].services[0].environment.1x: must be uppercase letters, digits and _, not starting with a digit.',
  ]);
});

test('present fields come in the file order, and missing required fields after them', () => {
  const got = lines({
    suites: [{ paths: ['/x'], name: 'Bad', services: [{ port: 'x', name: 'db' }] }],
    shared: 'x',
  });
  assert.deepEqual(got.slice(1), [
    'vertair-test-suites.json: suites[0].paths[0]: "/x" is not a valid path pattern: it starts with /.',
    'vertair-test-suites.json: suites[0].name: must be lowercase letters, digits and hyphens, starting with a letter or a digit.',
    'vertair-test-suites.json: suites[0].services[0].port: must be a whole number.',
    'vertair-test-suites.json: suites[0].services[0].image: is required.',
    'vertair-test-suites.json: suites[0].services[0].addressSetting: is required.',
    'vertair-test-suites.json: suites[0].services[0].ready: is required.',
    'vertair-test-suites.json: suites[0].image: is required.',
    'vertair-test-suites.json: suites[0].command: is required.',
    'vertair-test-suites.json: shared: must be a list.',
  ]);
});

test('a repeated setting in one suite names the earlier field', () => {
  const doc = { suites: [minimalSuite({ services: [minimalService(), minimalService({ name: 'cache' })] })] };
  assert.deepEqual(lines(doc).slice(1), [
    'vertair-test-suites.json: suites[0].services[1].addressSetting: repeats "DB_ADDRESS" of suites[0].services[0].addressSetting.',
  ]);
});

test('25 invalid fields give 20 field lines and the count line for 5 more', () => {
  const suites = [];
  for (let i = 0; i < 25; i += 1) suites.push(minimalSuite({ name: `s${i}`, timeoutMinutes: 0 }));
  const got = lines({ suites });
  assert.equal(got.length, 22);
  assert.equal(got[0], FIRST);
  assert.equal(got[1], 'vertair-test-suites.json: suites[0].timeoutMinutes: must be between 1 and 240.');
  assert.equal(got[20], 'vertair-test-suites.json: suites[19].timeoutMinutes: must be between 1 and 240.');
  assert.equal(got[21], '… and 5 more invalid fields.');
});

test('readDeclarationAt tells an absent file from an unreadable commit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-declaration-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'empty');
    const empty = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'vertair-test-suites.json'), JSON.stringify({ suites: [minimalSuite()] }));
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'declare');
    const declared = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'vertair-test-suites.json'), '{"suites": 1}');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'break');
    const broken = git('rev-parse', 'HEAD');

    assert.deepEqual(readDeclarationAt(empty, { cwd: dir }), { present: false });
    const ok = readDeclarationAt(declared, { cwd: dir });
    assert.equal(ok.present, true);
    assert.equal(ok.ok, true);
    assert.equal(ok.declaration.suites[0].timeoutMinutes, 30);
    assert.deepEqual(readDeclarationAt(broken, { cwd: dir }), {
      present: true,
      ok: false,
      errors: [{ field: 'suites', reason: 'must be a list' }],
    });
    assert.throws(() => readDeclarationAt('0'.repeat(40), { cwd: dir }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

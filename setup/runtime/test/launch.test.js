// The runtime's launch (Agent Runtime REQ-06, REQ-08): the subscriber's
// dispatch parser and session launch, moved into the runtime, with the
// block's two new fields. The subscriber is removed (REQ-14), so what it
// launched is recorded here: every block v10.0's subscriber accepted launches
// the same session here, and every block it refused is refused with the same
// message. Then what points a session at its own skills (Concurrent Sessions
// REQ-04).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BINDING_TABLES, extractPrompt, launchWithSkills, readOutputEntry, readToolTable, removeHomeSkills, sessionCommand, sessionLaunch, structuredLaunch,
} from '../launch.ts';
import { verifierPrefix } from '../verifier-user.ts';

const TABLE = readToolTable();
const OUTPUT = JSON.parse(fs.readFileSync(BINDING_TABLES, 'utf8')).output;
const TOOLS = Object.keys(TABLE);

function block(extra = [], { tools = TOOLS, skills = ['a2a-submit'] } = {}) {
  return ['## DISPATCH', 'Agent id: backend-agent', 'Model: model-one', `Tools: ${tools.join(', ')}`,
    `Skills: ${skills.join(', ')}`, ...extra, '', 'the prompt'].join('\n');
}

// The harness tools the binding's table gives the named rows, in the table's
// order: what a launch removes from the harness for the rows not granted.
const harnessTools = rows => TOOLS.filter(row => rows.includes(row)).flatMap(row => TABLE[row]);

// What setup/subscriber.js's sessionLaunch answered for each block, recorded
// from the subscriber at v10.0's release (Source 9f9f5c7, unchanged through
// the runtime's first form at 823fe9c) against this table, before v10.1
// removed it.
function subscriberLaunched(tools, skills, maxSteps) {
  const removed = harnessTools(TOOLS.filter(row => !tools.includes(row)));
  return {
    prompt: 'the prompt',
    args: ['--print', '--dangerously-skip-permissions', '--model', 'model-one',
      ...(removed.length ? [`--disallowedTools=${removed.join(',')}`] : []),
      ...(maxSteps ? ['--max-turns', String(maxSteps)] : []), '-'],
    env: { VERTAIR_AGENT_ID: 'backend-agent' },
    agentId: 'backend-agent', model: 'model-one', tools, skills, maxSteps,
  };
}
const SUBSCRIBER = [
  [block(), { ok: subscriberLaunched(TOOLS, ['a2a-submit'], null) }],
  [block([], { tools: TOOLS.slice(0, 1) }), { ok: subscriberLaunched(TOOLS.slice(0, 1), ['a2a-submit'], null) }],
  [block(['Max steps: 12']), { ok: subscriberLaunched(TOOLS, ['a2a-submit'], 12) }],
  [block([], { skills: [] }), { ok: subscriberLaunched(TOOLS, [], null) }],
  ['no block at all', { error: 'the prompt does not open with a ## DISPATCH block, so its session has no definition to run' }],
  [block(['Model: model-two']), { error: 'malformed ## DISPATCH line: "Model: model-two"' }],
  [block(['Max steps: 0']), { error: 'malformed ## DISPATCH value for "Max steps": "0"' }],
  [block(['Unknown: x']), { error: 'malformed ## DISPATCH line: "Unknown: x"' }],
  [['## DISPATCH', 'Agent id: backend-agent', 'Model: model-one', 'Tools: ', 'Skills: '].join('\n'),
    { error: '## DISPATCH block is not followed by a prompt' }],
];

function runtimeLaunch(prompt) {
  try { return { ok: sessionLaunch(prompt, TABLE) }; } catch (err) { return { error: err.message }; }
}

test('REQ-06: every block the subscriber read launches the same session here, and every block it refused is refused with the same message', () => {
  // The recorded single-row grant removes every other row's harness tools.
  assert.ok(harnessTools(TOOLS.slice(1)).length > 0, 'the table maps more than one row to harness tools');
  for (const [prompt, theirs] of SUBSCRIBER) {
    const ours = runtimeLaunch(prompt);
    if (theirs.error) {
      assert.deepEqual(ours, theirs, prompt);
      continue;
    }
    const { maxSessionTurns, pin, output, ...shared } = ours.ok;
    // Quota-Aware Dispatch REQ-01: the one difference is the binding's
    // output entry, whose flags select the format, after the subscriber's
    // first two arguments.
    const args = [...theirs.ok.args.slice(0, 2), ...OUTPUT.flags, ...theirs.ok.args.slice(2)];
    assert.deepEqual(shared, { ...theirs.ok, args }, prompt);
    assert.deepEqual(output, OUTPUT);
    assert.equal(maxSessionTurns, null);
    assert.equal(pin, null);
  }
});

// Quota-Aware Dispatch REQ-01: every turn is launched in the format the
// binding's output entry selects, and the runtime writes no flag of its own.
const INVENTED = { ...OUTPUT, flags: ['--invented-format', 'lines'] };

test('Quota-Aware Dispatch REQ-01: a session launch carries the output entry and its flags, read from the binding by default', () => {
  assert.deepEqual(readOutputEntry(), OUTPUT);
  const read = sessionLaunch(block(), TABLE);
  assert.deepEqual(read.output, OUTPUT);
  const given = sessionLaunch(block(), TABLE, INVENTED);
  assert.deepEqual(given.output, INVENTED);
  assert.deepEqual(given.args.slice(2, 4), INVENTED.flags);
  for (const flag of OUTPUT.flags) assert.ok(!given.args.includes(flag), `${flag} comes only from the entry`);
  assert.equal(given.args.at(-1), '-');
});

test('Quota-Aware Dispatch REQ-01: the decision turn keeps its base\'s entry, reads the binding\'s when the base has none, and has no format of its own', () => {
  const schema = { type: 'object' };
  const kept = structuredLaunch(sessionLaunch(block(), TABLE, INVENTED), schema);
  assert.deepEqual(kept.output, INVENTED);
  const at = kept.args.indexOf(INVENTED.flags[0]);
  assert.notEqual(at, -1, kept.args.join(' '));
  assert.deepEqual(kept.args.slice(at, at + INVENTED.flags.length), INVENTED.flags);
  for (const flag of OUTPUT.flags) assert.ok(!kept.args.includes(flag), `${flag} comes only from the entry`);
  assert.ok(!kept.args.includes('json'), 'the one-object format is gone');
  assert.equal(kept.args.at(-1), '-');

  // A launch built without an entry, as a decision builds its own.
  const { output: _none, ...bare } = sessionLaunch(block(), TABLE);
  const read = structuredLaunch(bare, schema);
  assert.deepEqual(read.output, OUTPUT);
  const from = read.args.indexOf(OUTPUT.flags[0]);
  assert.deepEqual(read.args.slice(from, from + OUTPUT.flags.length), OUTPUT.flags);
});

test('Quota-Aware Dispatch REQ-01: no flag of the format is written in the runtime\'s launch', () => {
  const source = fs.readFileSync(new URL('../launch.ts', import.meta.url), 'utf8');
  for (const flag of OUTPUT.flags) assert.ok(!source.includes(`'${flag}'`), flag);
});

test('REQ-08: Max session turns and Pin are read from the block and become no harness argument', () => {
  const plain = sessionLaunch(block(), TABLE);
  const launch = sessionLaunch(block(['Max session turns: 3', 'Pin: 0123abcd']), TABLE);
  assert.equal(launch.maxSessionTurns, 3);
  assert.equal(launch.pin, '0123abcd');
  assert.deepEqual(launch.args, plain.args);
  assert.equal(launch.prompt, 'the prompt');
});

test('REQ-08: a block that carries Max session turns twice, or Pin twice, is refused', () => {
  assert.throws(() => sessionLaunch(block(['Max session turns: 1', 'Max session turns: 2']), TABLE),
    /malformed ## DISPATCH line: "Max session turns: 2"/);
  assert.throws(() => sessionLaunch(block(['Pin: abc', 'Pin: def']), TABLE), /malformed ## DISPATCH line: "Pin: def"/);
});

test('REQ-08: Max session turns is a positive count', () => {
  for (const value of ['0', '-1', 'two', '1.5', '']) {
    assert.throws(() => sessionLaunch(block([`Max session turns: ${value}`]), TABLE), /malformed ## DISPATCH/, value);
  }
});

test('REQ-06: the session command runs the harness directly, or through the PM Agents launcher as the agent\'s user', () => {
  const launch = sessionLaunch(block(), TABLE);
  const direct = sessionCommand(launch, '');
  assert.deepEqual(direct.args, launch.args);
  const viaLauncher = sessionCommand(launch, '/usr/local/bin/session');
  assert.equal(viaLauncher.file, 'sudo');
  assert.deepEqual(viaLauncher.args, ['-n', '-u', 'backend-agent', '--', '/usr/local/bin/session', direct.file, ...launch.args]);
});

test('Pull Request Verification REQ-11: a verifier\'s command names its own user, home and search path before the harness, and nothing else', () => {
  const launch = sessionLaunch(block(), TABLE);
  const { file, args } = sessionCommand(launch, '', verifierPrefix('/tmp/turn.home', '/snapshot/bin:/usr/bin'));
  assert.equal(file, 'sudo');
  assert.deepEqual(args, ['-n', '-u', 'verifier', '--', 'env', 'HOME=/tmp/turn.home', 'PATH=/snapshot/bin:/usr/bin', sessionCommand(launch, '').file, ...launch.args]);
});

test('extractPrompt joins a message\'s text parts, and answers null without one', () => {
  assert.equal(extractPrompt({ parts: [{ kind: 'text', text: 'a' }, { kind: 'data', data: {} }, { kind: 'text', text: 'b' }] }), 'a\n\nb');
  assert.equal(extractPrompt({ parts: [{ kind: 'data', data: {} }] }), null);
});

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Concurrent Sessions REQ-04: a launch is given its own dispatch\'s skills, in a folder inside the dispatch directory, before the prompt', t => {
  const dispatchDir = scratch(t);
  const commonsDir = path.join(dispatchDir, 'commons');
  fs.mkdirSync(path.join(commonsDir, 'skills', 'one'), { recursive: true });
  fs.writeFileSync(path.join(commonsDir, 'skills', 'one', 'SKILL.md'), 'the skill');
  const launch = sessionLaunch(block(), TABLE);
  const given = launchWithSkills(launch, { dispatchDir, commonsDir });
  const folder = path.join(dispatchDir, 'session-skills');
  assert.deepEqual(given, { ...launch, args: [...launch.args.slice(0, -1), `--add-dir=${folder}`, '-'] });
  assert.deepEqual(fs.readdirSync(path.join(folder, '.claude', 'skills')), ['one']);
  assert.equal(fs.readFileSync(path.join(folder, '.claude', 'skills', 'one', 'SKILL.md'), 'utf8'), 'the skill');
});

test('Concurrent Sessions REQ-04: removing the skills an earlier version left in a home leaves the transcripts, the credential and the settings', t => {
  const home = scratch(t);
  const kept = ['projects/a/transcript.jsonl', '.credentials.json', 'settings.json'];
  for (const file of [...kept, 'skills/old/SKILL.md']) {
    fs.mkdirSync(path.dirname(path.join(home, '.claude', file)), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', file), '');
  }
  removeHomeSkills(home);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills')), false);
  for (const file of kept) assert.ok(fs.existsSync(path.join(home, '.claude', file)), file);
  removeHomeSkills(home);
});

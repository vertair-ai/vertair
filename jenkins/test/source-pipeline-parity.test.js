'use strict';

/**
 * The root Jenkinsfile is Vertair Source's own pipeline. It is
 * setup/Jenkinsfile.template with two stated differences: it never moves `beta`
 * or `prod`, and it deploys nothing. This suite reads both files and compares
 * the parts that must stay the same, so that a later change to the template
 * cannot pass the root file by.
 *
 * Stages and shell steps are taken out of each file the way
 * merged-branches.test.js and infrastructure-failure.test.js take them out of
 * the template: a stage runs from its `stage('<name>')` line to the next one,
 * and a shell step is the ''' script around a marker. Groovy un-escapes `\\`.
 * Comments are left out of every comparison, because the root file adapts the
 * template's comments where they speak of a promotion or a deploy.
 *
 * Where the two files differ on purpose, the difference is applied to the
 * template's text first, and each one is named in one line (DIFFERENCES).
 *
 * What cannot be proved without Jenkins: that Jenkins runs the root file as
 * written. The Vertair Manager reads the logs of real builds for that.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const TEMPLATE = fs.readFileSync(path.join(ROOT, 'setup', 'Jenkinsfile.template'), 'utf8');
const SOURCE = fs.readFileSync(path.join(ROOT, 'Jenkinsfile'), 'utf8');
const FILES = { template: TEMPLATE, root: SOURCE };

// The differences on purpose, each in one line, as [what, template text, root text].
const DIFFERENCES = {
  range: ['Source reports from refs/vertair/reported, not from the last Beta deploy',
    '"$DEPLOYED_BASE..$PROMOTE_SHA"', '"origin/reported..$PROMOTE_SHA"'],
};

// Lines that are only a Groovy `//` comment or a shell `#` comment, and the
// blank lines they leave, are not compared.
function withoutComments(text) {
  return text
    .split('\n')
    .filter(line => !/^\s*(\/\/|#)/.test(line))
    .filter(line => line.trim() !== '')
    .join('\n');
}

// The text of one stage, up to the next one (or, for the last, up to `post`).
function stageText(name, source) {
  const at = source.indexOf(`stage('${name}')`);
  assert.notEqual(at, -1, `stage ${name} exists`);
  const next = source.indexOf("\n    stage('", at);
  return source.slice(at, next === -1 ? source.indexOf('\n  post {', at) : next);
}

// The ''' script around a marker.
function scriptContaining(marker, source) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `the file must contain ${marker}`);
  const open = source.lastIndexOf("'''", at);
  const end = source.indexOf("'''", at);
  assert.ok(open !== -1 && end !== -1 && open < at && at < end, `${marker} must sit inside a ''' script`);
  return source.slice(open + 3, end).replace(/\\\\/g, '\\');
}

// The failure handler's shell step: the last ''' script of the file.
function handlerScript(source) {
  const start = source.lastIndexOf("sh '''") + "sh '''".length;
  return source.slice(start, source.indexOf("'''", start)).replace(/\\\\/g, '\\');
}

function sameText(template, root, what) {
  assert.equal(withoutComments(root), withoutComments(template), `the root Jenkinsfile and the template differ in ${what}`);
}

for (const name of ['Delete merged branches', 'Report a late push']) {
  test(`the stage ${name} reads the same in both files`, () => {
    sameText(stageText(name, TEMPLATE), stageText(name, SOURCE), `the stage ${name}`);
  });

  test(`the stage ${name} stands between Resolve and Install and sets no CURRENT_STAGE`, () => {
    for (const [file, source] of Object.entries(FILES)) {
      const at = source.indexOf(`stage('${name}')`);
      assert.notEqual(at, -1, `${file}: stage ${name} exists`);
      assert.ok(source.indexOf("stage('Resolve')") < at && at < source.indexOf("stage('Install')"),
        `${file}: ${name} is after Resolve and before Install`);
      assert.doesNotMatch(withoutComments(stageText(name, source)), /CURRENT_STAGE/, `${file}: ${name} sets no CURRENT_STAGE`);
    }
  });
}

test('the lookup of merged pull requests reads the same once the range is made equal', () => {
  const [what, fromTemplate, inRoot] = DIFFERENCES.range;
  const template = scriptContaining('for sha in $(git rev-list', TEMPLATE);
  const root = scriptContaining('for sha in $(git rev-list', SOURCE);
  assert.ok(template.includes(fromTemplate), `the template's lookup still uses ${fromTemplate}`);
  assert.ok(root.includes(inRoot), `the root lookup uses ${inRoot} (${what})`);
  sameText(template.replace(fromTemplate, inRoot), root, `the lookup of merged pull requests (after: ${what})`);
  sameText(scriptContaining('.merged-branches | tr', TEMPLATE), scriptContaining('.merged-branches | tr', SOURCE),
    'the step that sets PROMOTE_BRANCHES from .merged-branches');
});

test('a pull request build sets PROMOTE_BRANCHES from CHANGE_BRANCH, as the template does', () => {
  const line = /^\s*env\.PROMOTE_BRANCHES = env\.CHANGE_URL && env\.CHANGE_BRANCH \? .*$/m;
  const template = TEMPLATE.match(line);
  assert.ok(template, 'the template sets PROMOTE_BRANCHES for a pull request build');
  assert.equal((SOURCE.match(line) || [])[0], template[0],
    'the root file sets PROMOTE_BRANCHES for a pull request build in the same way');
});

test('the shell step that publishes beta_deployed reads the same in both files', () => {
  sameText(scriptContaining('type:"beta_deployed"', TEMPLATE), scriptContaining('type:"beta_deployed"', SOURCE),
    'the shell step that publishes beta_deployed');
});

test('the shell step that publishes pipeline_retry reads the same in both files', () => {
  const template = handlerScript(TEMPLATE);
  assert.match(template, /type:"pipeline_retry"/, "the template's last shell step publishes pipeline_retry");
  sameText(template, handlerScript(SOURCE), 'the shell step that publishes pipeline_retry');
});

test('the failure handler decides a failure of the build machine in the same way, and hands its shell the same values', () => {
  const decisions = [
    /def failedBranches = .*\n/,
    /def platformFailure = [\s\S]*?\)\)\n/,
    /"PLATFORM_FAILURE=\$\{.*\}",\n/,
    /"BUILD_STARTED_AT=\$\{.*\}",\n/,
  ];
  for (const pattern of decisions) {
    const template = pattern.exec(TEMPLATE);
    assert.ok(template, `the template still contains ${pattern}`);
    assert.equal((pattern.exec(SOURCE) || [])[0], template[0],
      `the root file's failure handler contains ${template[0].trim()}`);
  }
  const withEnvOf = source => {
    const start = source.indexOf('withEnv([', source.indexOf('\n  post {'));
    return source.slice(start, source.indexOf('])', start));
  };
  sameText(withEnvOf(TEMPLATE), withEnvOf(SOURCE), 'the values the failure handler hands to its shell');
});

test('PLATFORM_STAGE_DONE is set in the same two stages, as their last step', () => {
  const stagesSetting = source => [...source.matchAll(/env\.PLATFORM_STAGE_DONE = '([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(stagesSetting(TEMPLATE), ['Resolve', 'Queue merge to dev'],
    'the template sets PLATFORM_STAGE_DONE in Resolve and Queue merge to dev');
  assert.deepEqual(stagesSetting(SOURCE), stagesSetting(TEMPLATE), 'the root file sets PLATFORM_STAGE_DONE in the same stages');
  for (const [file, source] of Object.entries(FILES)) {
    for (const stage of stagesSetting(source)) {
      assert.match(stageText(stage, source),
        new RegExp(`script \\{ env\\.PLATFORM_STAGE_DONE = '${stage}' \\}\\n(        \\}\\n)?      \\}\\n    \\}`),
        `${file}: ${stage} records its end as its last step`);
    }
  }
});

// The two stated differences. The template does both, so each pattern is first
// shown to find what it looks for, then shown to find nothing in the root file.
const PUSH_TO_BETA_OR_PROD = /git push[^\n]*(refs\/heads\/(beta|prod)\b|:(beta|prod)\b|\s(beta|prod)\s*$)/m;
const DEPLOY_COMMAND = /\bssh\b|\bdeploy\.sh\b|beta-deploy@|\bdeploy "\$PROJECT_NAME"/;

test('difference: the root file pushes nothing to beta or prod', () => {
  assert.match(withoutComments(TEMPLATE), PUSH_TO_BETA_OR_PROD, 'the template pushes to beta, so the pattern finds a push');
  assert.doesNotMatch(withoutComments(SOURCE), PUSH_TO_BETA_OR_PROD, 'the root file must never move beta or prod');
});

test('difference: the root file runs no deploy command', () => {
  assert.match(withoutComments(TEMPLATE), DEPLOY_COMMAND, 'the template deploys, so the pattern finds a deploy command');
  assert.doesNotMatch(withoutComments(SOURCE), DEPLOY_COMMAND, 'the root file must deploy nothing');
});

// Assure §7.13, REQ-15: the join block. Each of its parts stands between
// `// BEGIN declared suites` and `// END declared suites` (`#` inside a shell
// step), and each reads the same in both files, in the same place.
function declaredSuitesParts(source) {
  const found = [];
  const re = /^[ \t]*(?:\/\/|#) BEGIN declared suites\n([\s\S]*?)^[ \t]*(?:\/\/|#) END declared suites$/gm;
  for (let m; (m = re.exec(source));) {
    const before = source.slice(0, m.index);
    const stages = [...before.matchAll(/^ {4}stage\('([^']+)'\)/gm)];
    const inPost = before.lastIndexOf('\n  post {') > before.lastIndexOf("\n    stage('");
    found.push({ where: inPost ? 'the pipeline post' : `stage ${stages[stages.length - 1][1]}`, text: m[1] });
  }
  return found;
}

test('REQ-15: each part of the join block reads the same in both files', () => {
  const template = declaredSuitesParts(TEMPLATE);
  const root = declaredSuitesParts(SOURCE);
  // The five parts of REQ-15: Resolve's check (with the reset before it), the
  // Test body and the Test stage's post, the pipeline's post, the failure step
  // (its mark and its log end), and Record the tested tree.
  assert.deepEqual(template.map(p => p.where), [
    'stage Resolve', 'stage Resolve', 'stage Test', 'stage Test', 'stage Record the tested tree',
    'the pipeline post', 'the pipeline post', 'the pipeline post',
  ], 'the template carries every part of the block, in its place');
  assert.deepEqual(root.map(p => p.where), template.map(p => p.where), 'the root file carries the same parts in the same places');
  template.forEach((part, i) => {
    assert.ok(part.text.trim() !== '', `part ${i + 1} is not empty`);
    assert.equal(root[i].text, part.text, `part ${i + 1} (${part.where}) of the join block differs`);
  });
  const joined = template.map(p => p.text).join('\n');
  for (const piece of ['test-suites.js reset', 'test-suites.js scope', 'test-suites.js skipped', 'test-suites.js plan',
    'test-suites.js lock', 'test-suites.js limit', 'test-suites.js run', 'test-suites.js clean', 'test-suites.js unlock',
    "archiveArtifacts artifacts: 'test-evidence/**', allowEmptyArchive: true", 'tested-tree.sh passed',
    'passed-suites.txt', 'test-evidence/infrastructure', 'test-evidence/summary.txt']) {
    assert.ok(joined.includes(piece), `the join block holds ${piece}`);
  }
});

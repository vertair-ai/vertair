'use strict';

// The summary that ends the Test stage (REQ-13): at most 3,500 characters,
// printed as the stage's last lines and written to test-evidence/summary.txt,
// so that the end of the log that reaches the owner names the failed suites
// and their failing tests. In this order:
//
//   Declared suites: <result>.
//   Commit <12 characters>, scope: <scope>.
//   <one line per suite that failed or was not tested>
//   <up to 15 last lines of the failed suite's last log, for each failed suite>
//   <one line per suite that passed on the second attempt>
//   <one line per suite that passed, or: <n> suites passed.>
//   <one line per suite that did not run, or: <n> suites did not run.>
//   Evidence: <build address>artifact/test-evidence/evidence.json

const fs = require('node:fs');
const path = require('node:path');
const { EVIDENCE_DIR } = require('./paths');
const { attemptReason } = require('./run');

const LIMIT = 3500;
const LOG_LINES = 15;
const MAX_NAMES = 10;
const SHORT_NAMES = 3;

// A duration in one form: `<m>m <s>s`, such as `3m 12s` or `0m 45s`.
function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

const short = (commit) => String(commit || '').slice(0, 12);

// A list of failing names: at most `max`, then `and <n> more`. A suite with no
// result file says `no result file`.
function names(results, max = MAX_NAMES) {
  if (!results) return 'no result file';
  const all = results.failing || [];
  if (all.length === 0) return 'none';
  const shown = all.slice(0, max).join(', ');
  return all.length > max ? `${shown} and ${all.length - max} more` : shown;
}

// `<text>.`, with no second period when the text already ends with one (the
// space line of REQ-11 does).
const period = (text) => (String(text).endsWith('.') ? String(text) : `${text}.`);

// The reason of one attempt, as S/run.js gives it.
const reasonOf = (suite, attempt) => attemptReason(suite, attempt) || 'passed';

function resultText({ outcome, result }) {
  if (result === 'invalid') return 'the declaration is invalid. No suite ran';
  if (result === 'skipped') return 'skipped';
  const suites = outcome.suites.filter((s) => s.status !== 'not run');
  const failed = suites.filter((s) => s.status === 'failed').length;
  const notTested = suites.filter((s) => s.status === 'not tested').length;
  const second = suites.filter((s) => s.status === 'passed on the second attempt').length;
  if (failed > 0) return `${failed} of ${suites.length} suites failed`;
  if (notTested > 0 || outcome.infra) {
    return notTested === suites.length ? 'infrastructure failure, nothing was tested' : 'infrastructure failure';
  }
  if (second > 0) return `passed, ${second} on the second attempt`;
  return 'passed';
}

function scopeText(plan) {
  if (plan.scope === 'every') return `every suite, because ${plan.cause}`;
  if (plan.scope === 'changed' || plan.comparedCommit) return `the suites whose paths match the change since ${short(plan.comparedCommit)}`;
  // No requirement gives a scope for a plan of no suite with no compared commit.
  return `no suite, because ${plan.cause}`;
}

// The parts of the summary, each a list of lines, before any shortening.
function parts({ plan, outcome, result, buildUrl, readLog, maxNames }) {
  const declared = new Map(((plan.declaration && plan.declaration.suites) || []).map((s) => [s.name, s]));
  const suiteOf = (entry) => declared.get(entry.name) || {};
  const head = [`Declared suites: ${resultText({ outcome, result })}.`, `Commit ${short(plan.commit)}, scope: ${scopeText(plan)}.`];

  const problems = [];
  const logs = [];
  const seconds = [];
  const passed = [];
  const notRun = [];
  for (const entry of outcome.suites) {
    const suite = suiteOf(entry);
    const attempts = entry.attempts || [];
    if (entry.status === 'failed') {
      const said = attempts.map((a) => `Attempt ${a.number}: ${reasonOf(suite, a)}.`).join(' ');
      const last = attempts[attempts.length - 1];
      problems.push(`${entry.name}: failed. ${said} Failing tests: ${names(last && last.results, maxNames)}.`);
      if (last && last.log) logs.push(...lastLines(readLog(last.log), LOG_LINES));
    } else if (entry.status === 'not tested') {
      problems.push(`${entry.name}: not tested, ${period(entry.reason)}`);
    } else if (entry.status === 'passed on the second attempt') {
      const [first, second] = attempts;
      seconds.push(
        `${entry.name}: passed on the second attempt (${formatDuration(second && second.durationSeconds)}). ` +
          `Attempt 1: ${reasonOf(suite, first)}. Tests that failed first: ${names(first && first.results, maxNames)}.`,
      );
    } else if (entry.status === 'passed') {
      const duration = formatDuration(attempts[0] && attempts[0].durationSeconds);
      // A suite that runs because every suite runs has no selecting path.
      passed.push(entry.selectedBy ? `${entry.name}: passed (${duration}), selected by ${entry.selectedBy}.` : `${entry.name}: passed (${duration}).`);
    } else if (entry.status === 'not run') {
      notRun.push(`${entry.name}: not run, ${period(entry.reason)}`);
    }
  }
  const evidence = `Evidence: ${address(buildUrl)}artifact/test-evidence/evidence.json`;
  return { head, problems, logs, seconds, passed, notRun, evidence };
}

function address(buildUrl) {
  if (!buildUrl) return '';
  return buildUrl.endsWith('/') ? buildUrl : `${buildUrl}/`;
}

function lastLines(text, n) {
  if (!text) return [];
  const lines = String(text).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n);
}

function join(p, { counts }) {
  const passed = counts ? (p.passed.length ? [`${p.passed.length} suites passed.`] : []) : p.passed;
  const notRun = counts ? (p.notRun.length ? [`${p.notRun.length} suites did not run.`] : []) : p.notRun;
  return [...p.head, ...p.problems, ...p.logs, ...p.seconds, ...passed, ...notRun, p.evidence].join('\n');
}

// Cuts each line of a list to `budget` characters, ending a cut line with `…`.
const cut = (lines, budget) => lines.map((l) => (l.length > budget ? `${l.slice(0, Math.max(1, budget - 1))}…` : l));

// REQ-13's summary, at most 3,500 characters. `cwd` is where test-evidence/
// holds the suites' logs. When it is too long, it is shortened in REQ-13's
// order until it fits: the passed and not-run lines become their counts, the
// log lines are dropped, then the failing names beyond the first three. The
// first two lines and every failed suite's line always stay; when the rest
// still does not fit, each failed, not-tested and second-attempt line is cut
// to an equal share of the room that is left (no requirement gives this step).
function buildSummary({ plan, outcome, result, buildUrl, cwd = process.cwd(), readLog } = {}) {
  const read =
    readLog ||
    ((name) => {
      try {
        return fs.readFileSync(path.join(cwd, EVIDENCE_DIR, name), 'utf8');
      } catch {
        return '';
      }
    });
  const base = { plan, outcome: outcome || { suites: [], infra: null }, result, buildUrl, readLog: read };

  let p = parts({ ...base, maxNames: MAX_NAMES });
  let text = join(p, { counts: false });
  if (text.length <= LIMIT) return text;
  text = join(p, { counts: true });
  if (text.length <= LIMIT) return text;
  p = { ...p, logs: [] };
  text = join(p, { counts: true });
  if (text.length <= LIMIT) return text;
  p = { ...parts({ ...base, maxNames: SHORT_NAMES }), logs: [] };
  text = join(p, { counts: true });
  if (text.length <= LIMIT) return text;

  const fixed = join({ ...p, problems: [], seconds: [] }, { counts: true }).length;
  const lines = p.problems.length + p.seconds.length;
  const budget = Math.floor((LIMIT - fixed - lines) / Math.max(1, lines));
  p = { ...p, problems: cut(p.problems, budget), seconds: cut(p.seconds, budget) };
  return join(p, { counts: true }).slice(0, LIMIT);
}

module.exports = { buildSummary, formatDuration, SUMMARY_LIMIT: LIMIT };

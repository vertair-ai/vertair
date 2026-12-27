// The rules the PM Agents' instruction files must state: the Drafting Agent
// names a Feature Specification's governing PRD (Governing PRD Link REQ-08)
// and edits a draft a person sent back (New PRD REQ-07), and the Adjudicating
// Agent records a relayed answer and an outside session's decision (Decision
// Card REQ-11) and finds the requester when no version item is above (New PRD
// REQ-07). A test reads the section the agent follows for that step, so a rule
// in the wrong place fails.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'instructions');

// The text from one marker to the next, with its line breaks read as spaces.
function part(file, from, to) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8');
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `${file} has "${from}"`);
  const end = text.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `${file} has "${to}" after "${from}"`);
  return text.slice(start, end).replace(/\s+/g, ' ');
}

const DRAFTING = 'pm-drafting-agent.md';
const ADJUDICATING = 'pm-adjudicating-agent.md';

test('drafting: with no PRD to be found, no file is created and the task reports input-required (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '2. **Resolve the type and template.**', '3. **Create the file**');
  assert.match(step, /`Feature Specification`, find the PRD that governs it, from the work item or the governing documents/);
  assert.match(step, /If neither shows which PRD governs it, stop: create no file\. Post a `comment` saying so, then report `input-required`/);
  assert.match(step, /Link that PRD in the file's `Governing PRD` row/);
});

test('drafting: a Feature Specification\'s merge carries governingPrds and its registration governingPrd (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '5. **Register**', '6. **Link the step item.**');
  assert.match(step, /the document you link in the file's `Governing PRD` row/);
  assert.match(step, /The merge also carries `"governingPrds": \{"<path in repo>": "<the PRD's path in repo, or its artifact id>"\}`/);
  assert.match(step, /the registration below also carries `"governingPrd": "<the PRD's artifact id>"`/);
});

test('drafting: a file another caller\'s merge added gets its type and PRD in one metadata call (Governing PRD Link REQ-08)', () => {
  const step = part(DRAFTING, '5. **Register**', '6. **Link the step item.**');
  assert.match(step, /another caller's merge has already added the file, its record has no type/);
  assert.match(step, /one metadata call on that record: `POST http:\/\/core:9100\/artifacts\/<id>\/metadata`/);
  assert.match(step, /`"governingPrd": "<the PRD's artifact id>"` in the same call/);
});

test('adjudicating: a relayed answer is named in the record\'s sources and its author still decided (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2a. An option other than', '### 2b.');
  assert.match(step, /shown with `relayed by <username>`, add `Answered in chat; relayed by <username>`; `decidedBy` stays the comment's `author`/);
});

test('adjudicating: an outside session\'s decision is recorded and closed with no replacement task (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2a. An option other than', '### 2b.');
  const [write, close, outside] = ['send one `record-decision`', '--close true', '`Put by outside session:` line, create no replacement task'].map(s => step.indexOf(s));
  assert.ok(write !== -1 && write < close && close < outside, 'the record is written and the decision closed first, as for its own');
  assert.match(step.slice(outside), /Report `completed`/);
});

test('adjudicating: an outside session\'s decision answered Need more info stays open, with no record and no new decision (Decision Card REQ-11)', () => {
  const step = part(ADJUDICATING, '### 2b.', '1. Re-read your sources.');
  assert.match(step, /or naming no option, is `Need more info`: no record is written/);
  assert.match(step, /`Put by outside session:` line, create no new open decision either/);
  assert.match(step, /`update-open-decision` with no `--close`, whose `--text` says that the answer was `Need more info` and that whoever asked will put the decision again/);
  assert.match(step, /The decision stays open\. Report `completed`, and skip the steps below/);
});

test('adjudicating: an own answer is never read as an option (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 1. Find the answer', '### 2a.');
  assert.match(step, /A comment that starts with `Own answer: ` is an \*\*own answer\*\*/);
  assert.match(step, /An own answer names no option, even when its text starts with a number/);
  assert.match(step, /and it is not `Need more info`, so 2a and 2b do not apply to it\. Record it by \[2c\]/);
});

test('adjudicating: an own answer is recorded as an added option, chosen, and closed (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 2c. An own answer: write the record', '## Handing Over the Replacement');
  assert.match(step, /one more option added after every row of the menu\. Its `number` is the next one after the menu's last row, its `whatHappens` is the own answer's text verbatim, its `example` is left out, and its `cost` is `Not stated: the owner's own answer`/);
  assert.match(step, /`chosen`: the added option's number\. `menuPick` stays the number in the menu's `My pick` line/);
  assert.match(step, /`reason`: `no reason given`/);
  assert.match(step, /read it back and close the open decision as in 2a/);
  assert.match(step, /its description quotes the own answer verbatim after the replacement text/);
  assert.match(step, /You MUST NOT change the own answer's text, in the record or in that quotation, and MUST NOT match it to a similar option/);
});

// The rows of the Drafting Agent's dispatch table, by the name in their first cell.
function dispatchRows() {
  const text = fs.readFileSync(path.join(dir, DRAFTING), 'utf8');
  const lines = text.slice(text.indexOf('| Your task | How you recognise it | Follow |')).split('\n');
  const rows = lines.slice(2, lines.findIndex(line => !line.startsWith('|')));
  return Object.fromEntries(rows.map(row => row.split(' | ').slice(0, 2).map(cell => cell.replace(/^\| /, ''))));
}

test('drafting: a sent-back draft that names a document is edited, one that names none is created (New PRD REQ-07)', () => {
  const rows = dispatchRows();
  assert.match(rows['Edit a document'], /or the newest comment that starts with `Sent back by` names an existing document$/);
  assert.match(rows['Create a document'], /either the document does not exist yet or the task was sent back and the newest comment that starts with `Sent back by` names no document$/);
  const step = part(DRAFTING, '### A sent-back drafting task', '## Applying a Replacement');
  assert.match(step, /\*\*It names an existing document\.\*\* Edit that document, in place, as the comment asks/);
  assert.match(step, /You MUST NOT create a second document/);
  assert.match(step, /\*\*It names no document\.\*\* Go on with \[Creating a document\]\(#creating-a-document\), and use the comment as the answer to your question/);
  assert.match(step, /Earlier comments that start with `Sent back by` still hold where the newest one does not change them/);
});

test('drafting: a sent-back task\'s prompt has its description under TICKET CONTEXT and a BLOCKED sentence that does not apply (New PRD REQ-07)', () => {
  const step = part(DRAFTING, '### A sent-back drafting task', '## Applying a Replacement');
  assert.match(step, /The description of your task stands under `## TICKET CONTEXT`, after `Description:`\. There is no `## TASK DESCRIPTION`/);
  assert.match(step, /may say that you left a BLOCKED marker, or that none was found: that sentence does not apply to you/);
  assert.match(part(DRAFTING, '## What You Are Dispatched On', '| Your task |'), /sent back has its description under `## TICKET CONTEXT` instead \(\[A sent-back drafting task\]\(#a-sent-back-drafting-task\)\)/);
});

test('drafting: each task of a requested PRD matches exactly one row of the dispatch table (New PRD REQ-07)', () => {
  const rows = dispatchRows();
  assert.equal(Object.keys(rows).length, 13, 'the table has its thirteen rows');
  // The drafting task has a parent, the step item, and the name
  // `Draft Major-version PRD: <title>`: no row for a parentless task or for a
  // display-name prefix takes it.
  const name = 'Draft Major-version PRD: Work in the UI';
  let prefixes = 0;
  for (const [row, recognise] of Object.entries(rows)) {
    if (/^No parent/.test(recognise)) continue;
    const prefix = recognise.match(/^The display name starts with `([^`]+)`$/);
    if (prefix) prefixes += 1;
    if (prefix) assert.ok(!name.startsWith(prefix[1]), `${row} does not take the drafting task`);
  }
  assert.equal(prefixes, 5, 'the five audit rows are read');
  assert.match(rows['Open a version'], /says this is an `"Open version"` task$/);
  assert.match(rows['Open a feature'], /says this is an `"Open feature"` task$/);
  // Its first dispatch, and a send-back that names no document, are Create;
  // a send-back that names an existing document is Edit, and Create's first
  // condition then fails because that document exists.
  assert.match(rows['Create a document'], /names no document$/);
  assert.match(rows['Edit a document'], /names an existing document$/);
  // A replacement task under it starts with `Question key:`, and Edit leaves
  // that task to Apply a replacement.
  assert.match(rows['Apply a replacement'], /^The description's first line is `Question key: <uuid>`/);
  assert.match(rows['Edit a document'], /^The description's first line is not `Question key: <uuid>`, and /);
});

test('adjudicating: without a version item, the requester is the first actor of the topmost step item (New PRD REQ-07)', () => {
  const step = part(ADJUDICATING, '## Who Answers', '## Adjudicating a Question');
  const [version, fallback, unassignable] = ['the work item whose `type` is `version`', 'When there is no version item above it', 'That actor is not an assignable user'].map(s => step.indexOf(s));
  assert.ok(version !== -1 && version < fallback && fallback < unassignable, 'the version item first, then the step item, then the rule for an actor who cannot be assigned');
  assert.match(step, /take the `actor` of the first `history` row of the topmost step item instead: the highest item on that walk whose `type` starts with `urn:vertair:ontology:`/);
  assert.match(step, /That actor is the requester/);
  assert.match(step, /create no open decision, and report `input-required`/);
});

// The rules the PM Agents' instruction files must state: the Drafting Agent
// names a Feature Specification's governing PRD (Governing PRD Link REQ-08)
// and edits a draft a person sent back (New PRD REQ-07), and the Adjudicating
// Agent records a relayed answer and an outside session's decision (Decision
// Card REQ-11), finds the requester when no version item is above (New PRD
// REQ-07), and marks and sends back an answer that settles nothing (Decision
// Status REQ-02, REQ-04). The Drafting Agent also merges features (Reshape Features REQ-04,
// REQ-13). A test reads the section the agent follows for that step, so
// a rule in the wrong place fails. BF-136: the Adjudicating Agent checks the
// printed text of a decision or a record and gives that file with its hash.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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
  const [write, close, outside] = ['send one `record-decision`', 'Core closes the open decision when it stores the record', '`Put by outside session:` line, create no replacement task'].map(s => step.indexOf(s));
  assert.ok(write !== -1 && write < close && close < outside, 'the record is written and the decision closed first, as for its own');
  assert.match(step.slice(outside), /Report `completed`/);
  assert.doesNotMatch(ADJUDICATING, /--close/, 'no agent closes a decision (Decision Status REQ-05)');
});

test('adjudicating: an open decision names the options that settle nothing (Decision Status REQ-02)', () => {
  const step = part(ADJUDICATING, '### 6. Create the open decision and its record task', '## The Decision Block');
  assert.match(step, /`--settles-nothing`: the numbers of the options that settle nothing, with commas between them\. Name the `Need more info` row, and every other option after which the same question is still open, such as "Approve nothing yet"/);
});

test('adjudicating: a decision already at needs-clarification gets no record, whatever its answer names (Decision Status REQ-04)', () => {
  const step = part(ADJUDICATING, '### 1. Find the answer', '### 2a.');
  assert.match(step, /shows the open decision at `needs-clarification`, .* Follow \[2b\]\(#2b-need-more-info-or-no-option-send-back-and-put-again\) whatever option the answer names, and write no record/);
});

test('adjudicating: an answer that settles nothing sends the decision back first, an outside session\'s too (Decision Status REQ-04)', () => {
  const step = part(ADJUDICATING, '### 2b.', '1. Re-read your sources.');
  assert.match(step, /or naming no option, is `Need more info`: no record is written/);
  const [back, outside] = ['Before anything else, and for every decision, send the decision back to the asker: `update-open-decision --send-back true`', 'create no new open decision'].map(s => step.indexOf(s));
  assert.ok(back !== -1 && back < outside, 'the decision is sent back before the two cases part');
  assert.match(step, /whose `--text` says what the answer was/);
  assert.match(step, /Do this also for a decision with a `Put by outside session:` line, and also when you need another fact/);
  assert.match(step, /whoever asked puts it again\. Report `completed`, and skip the steps below/);
});

test('adjudicating: an agent\'s question is put again and Core cancels the earlier decision (Decision Status REQ-04)', () => {
  const step = part(ADJUDICATING, '1. Re-read your sources.', '### 2c.');
  assert.match(step, /then the line `Re-presents: <earlier open decision id>`/);
  assert.match(step, /Core cancels the earlier decision/);
  assert.doesNotMatch(step, /stays open for a person to close/);
  assert.doesNotMatch(step, /`update-open-decision/);
});

test('adjudicating: a question inside an own answer becomes a new decision after the record (Decision Status REQ-04)', () => {
  const step = part(ADJUDICATING, '**An own answer that also holds a question.**', 'You MUST NOT change the own answer');
  assert.match(step, /Record the answer first, as above, which closes the open decision/);
  assert.match(step, /`Put by outside session:` line, whoever asked puts it\. Create nothing for it/);
  assert.match(step, /put a new open decision for the question, .* without a `Re-presents:` line/);
  assert.match(step, /It needs a new question key/);
  assert.match(step, /with `<open decision id>:question` as its argument, so a redispatch gets the same key/);
  const kinds = part(ADJUDICATING, '## Creating Nothing Twice', '## Reading Back');
  assert.match(kinds, /From a record task whose own answer held a question: its first line is the new question key of \[2c\]\([^)]*\), and it has no `Re-presents:` line/);
});

test('adjudicating: an own answer is never read as an option (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 1. Find the answer', '### 2a.');
  assert.match(step, /A comment that starts with `Own answer: ` is an \*\*own answer\*\*/);
  assert.match(step, /An own answer names no option, even when its text starts with a number/);
  assert.match(step, /and it is not `Need more info`, so 2a and 2b do not apply to it\. Record it by \[2c\]/);
});

test('adjudicating: an own answer is recorded as an added option, chosen (Decision Card REQ-14)', () => {
  const step = part(ADJUDICATING, '### 2c. An own answer: write the record', '## Handing Over the Replacement');
  assert.match(step, /one more option added after every row of the menu\. Its `number` is the next one after the menu's last row, its `whatHappens` is the own answer's text verbatim, its `example` is left out, and its `cost` is `Not stated: the owner's own answer`/);
  assert.match(step, /`chosen`: the added option's number\. `menuPick` stays the number in the menu's `My pick` line/);
  assert.match(step, /`reason`: `no reason given`/);
  assert.match(step, /read it back and comment on the open decision as in 2a/);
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
  assert.equal(Object.keys(rows).length, 14, 'the table has its fourteen rows');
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

// The first lines of the descriptions Core writes: a reshape drafting task
// (Reshape Features REQ-03), a PRD request's drafting task, and a version's.
const RESHAPE = request => `Produced type: Feature Specification\nRequest: ${request}\nFolder: vertair-source/prds/work-in-the-ui/features\nGoverning PRD: 5b0c | vertair-source/prds/work-in-the-ui/PRD.md\n- Feature: billing | vertair-source/prds/work-in-the-ui/features/billing.md\n- Feature: export | no document\n\nThe person gave no further text.`;
const PRD_REQUEST = 'Produced type: Major-version PRD\nTitle: Work in the UI\nFolder: vertair-source/prds/work-in-the-ui\n\nA brief.';
const VERSION_TASK = 'Produced type: Major-version PRD\nFolder: vertair-source/prds/v12';

test('drafting: the merge row comes directly before Create a document and is recognised by the second description line (Reshape Features REQ-13)', () => {
  const rows = dispatchRows();
  const names = Object.keys(rows);
  assert.equal(names.indexOf('Merge features') + 1, names.indexOf('Create a document'), 'the new row stands directly before Create a document');
  const recognise = rows['Merge features'];
  assert.match(recognise, /^A step entry under `## LIFECYCLE ENTRY`, and the description's second line starts with `Request: `\./);
  assert.match(recognise, /A sent-back task has its description under `## TICKET CONTEXT`, and matches there too$/);
  const line = fs.readFileSync(path.join(dir, DRAFTING), 'utf8').split('\n').find(l => l.startsWith('| Merge features |'));
  assert.match(line, /\| \[Merging features\]\(#merging-features\) \|$/);
});

test('drafting: a merge task takes the new row first; a PRD request and a version\'s drafting task do not (Reshape Features REQ-13)', () => {
  const rows = dispatchRows();
  const names = Object.keys(rows);
  const second = text => text.split('\n')[1];
  const isReshape = text => second(text).startsWith('Request: ');
  // Each row before the new one needs no parent, a display-name prefix, an
  // "Open ..." lifecycle entry or a first line `Question key:`. A reshape
  // drafting task has the step item as parent, the name
  // `Draft Feature Specification: <title>`, a step entry, and a first line
  // `Produced type:`, so none of them takes it.
  const name = 'Draft Feature Specification: Merge Billing + Export';
  for (const row of names.slice(0, names.indexOf('Merge features'))) {
    const recognise = rows[row];
    const prefix = recognise.match(/^The display name starts with `([^`]+)`$/);
    const taken = /^No parent/.test(recognise) ? false
      : prefix ? name.startsWith(prefix[1])
      : /says this is an `"Open (version|feature)"` task$/.test(recognise) ? false
      : /^The description's first line is `Question key: <uuid>`/.test(recognise) ? RESHAPE('merge').startsWith('Question key: ')
      : assert.fail(`${row} is read`);
    assert.equal(taken, false, `${row} does not take a reshape drafting task`);
  }
  assert.ok(isReshape(RESHAPE('merge')), 'a merge task matches the new row');
  // A PRD request's and a version's drafting task fail the new row's second
  // line, so they reach Create a document as before.
  assert.ok(!isReshape(PRD_REQUEST), 'a PRD request does not match the new row');
  assert.ok(!isReshape(VERSION_TASK), 'a version\'s drafting task does not match the new row');
  assert.match(rows['Create a document'], /^A step entry under `## LIFECYCLE ENTRY`, and either the document does not exist yet/);
});

test('drafting: the merge section gives its six steps in order (Reshape Features REQ-04, REQ-13)', () => {
  const step = part(DRAFTING, '## Merging Features', '## Editing a Document');
  const order = ['1. **Read** the PRD, every old specification and the person\'s text', '2. **Write the files.**', '3. **Fill the header rows**', '4. **List where each old requirement went.**', '5. **Merge, link, and set no status.**', '6. **Ask, and stop,**'].map(s => step.indexOf(s));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || order[i - 1] < at)), 'the six steps stand in the order of REQ-13');
  assert.match(step, /Request: merge Folder: vertair-source\/prds\/work-in-the-ui\/features Governing PRD: <PRD id> \| vertair-source\/prds\/work-in-the-ui\/PRD\.md - Feature: <key> \| vertair-source\/prds\/work-in-the-ui\/features\/billing\.md - Feature: <key> \| no document/);
  assert.match(step, /Write exactly one file\. Give it a file name that ends in `\.md` and that no file in that folder has/);
  assert.match(step, /You MUST NOT change an old specification or the PRD/);
  assert.match(step, /`Governing PRD` included/);
  assert.match(step, /Claim every identifier `GOAL-<n>`, `SUCCESS-<n>` and `AC-<n>` that an old specification claims in its `Supports` header row or its line `Claims PRD acceptance criteria`/);
  assert.match(step, /section with the heading `Where the old requirements went`, with exactly one table/);
  assert.match(step, /\| Old specification \| Requirement \| Where it went \| Reason and PRD passage \| \| --- \| --- \| --- \| --- \| \| \[Billing\]\(billing\.md\) \| REQ-01 \| REQ-01, REQ-02 \| \| \| \[Billing\]\(billing\.md\) \| REQ-02 \| Left out \| The export replaces it\. PRD: "Each invoice is printed\." \|/);
  assert.match(step, /Leave a requirement out only when the person's text or a contradiction asks for it/);
  assert.match(step, /no `documentTypes` and no `governingPrds`/);
  assert.match(step, /You MUST NOT give a new document a type, a governing PRD in Core or a status: make no metadata call on it, and skip \[Setting a status\]\(#setting-a-status\)/);
  assert.match(step, /Send `add-artifact-link` with `--work-item` the step item \(your task's parent\) and `--artifact` each new document's id/);
  assert.match(step, /when the PRD would lose a requirement: ask your question as \[Raising a question\]\(#raising-a-question\) says, and stop/);
  assert.match(step, /You MUST write no story, brief or decision for the request/);
});

test('drafting: a sent-back merge follows the section again, and taking a document away changes nothing (Reshape Features REQ-04, REQ-13)', () => {
  const step = part(DRAFTING, '### A sent-back drafting task', '## Applying a Replacement');
  assert.match(step, /A task that \[Merging features\]\(#merging-features\) takes follows that section again, on the documents that the newest comment names/);
  assert.match(step, /edit those documents as the comment asks and merge them again/);
  assert.match(step, /you MUST NOT promise to take a document away/);
  assert.match(step, /When the comment asks to take a document away, change nothing: report `completed`, and say in its text that the person must close the review and request the merge again/);
});

test('drafting: the instructions know no split of a feature (Reshape Features REQ-04, REQ-13)', () => {
  // The product owner removed the split. The word may still stand in this
  // file for something else, so the test refuses only a sentence that has it
  // together with what a split would act on, and a `split` request.
  const text = fs.readFileSync(path.join(dir, DRAFTING), 'utf8');
  const sentences = text.replace(/\s+/g, ' ').split(/(?<=[.:;|])\s/);
  const splits = sentences.filter(s => /\bsplit/i.test(s) && /feature|specification|document|request|review/i.test(s));
  assert.deepEqual(splits, [], 'no sentence speaks of a split of a feature');
  assert.doesNotMatch(text, /`split`/, 'no request is `split`');
  assert.doesNotMatch(text, /#merging-or-splitting-features/, 'no link names the old section');
});

test('drafting: the delivery check skips a specification that Core reports as superseded (Reshape Features REQ-12, REQ-13)', () => {
  const step = part(DRAFTING, '2. **Each PRD that governs F.**', '3. **The status call.**');
  const [find, skip, set] = ['Find every Feature that PRD governs', 'Skip each of those Features that Core reports as superseded', 'Set the PRD Delivered'].map(s => step.indexOf(s));
  assert.ok(find !== -1 && find < skip && skip < set, 'the skip stands between finding the Features and setting the PRD');
  assert.match(step, /has an entry in `supersededBy`/);
});

test('drafting: the pinned hash names Reshape Features REQ-13 (Reshape Features REQ-13)', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(dir, '..', 'test', 'fixtures', 'role-files-058ea63.json'), 'utf8'));
  assert.match(fixture.carried[DRAFTING], /; Reshape Features REQ-13 then added the merge of features, and the delivery check that skips a replaced specification$/);
});

test('adjudicating: without a version item, the requester is the first actor of the topmost step item (New PRD REQ-07)', () => {
  const step = part(ADJUDICATING, '## Who Answers', '## Adjudicating a Question');
  const [version, fallback, unassignable] = ['the work item whose `type` is `version`', 'When there is no version item above it', 'That actor is not an assignable user'].map(s => step.indexOf(s));
  assert.ok(version !== -1 && version < fallback && fallback < unassignable, 'the version item first, then the step item, then the rule for an actor who cannot be assigned');
  assert.match(step, /take the `actor` of the first `history` row of the topmost step item instead: the highest item on that walk whose `type` starts with `urn:vertair:ontology:`/);
  assert.match(step, /That actor is the requester/);
  assert.match(step, /create no open decision, and report `input-required`/);
});

// The one command of step 5, as the file states it, with its <file> placeholder.
function checkCommand() {
  const text = fs.readFileSync(path.join(dir, ADJUDICATING), 'utf8');
  const step = text.slice(text.indexOf('### 5. Build the block and run the pre-send check'), text.indexOf('### 6. Create the open decision'));
  const found = step.match(/```bash\n\s*(node -e '[^\n]*' <file>)\n\s*```/);
  assert.ok(found, 'step 5 has the command in a bash block');
  return found[1];
}

test('adjudicating: step 5 prints the file with its hash in one command, before the pre-send check (BF-136)', () => {
  const step = part(ADJUDICATING, '### 5. Build the block and run the pre-send check', '### 6. Create the open decision');
  const [write, command, check] = ['Write the whole description to the file `$TMPDIR/decision-<question key>.md`', checkCommand(), 'Run the pre-send check'].map(s => step.indexOf(s));
  assert.ok(write !== -1 && write < command && command < check, 'the file is written, then printed with its hash, then checked');
  assert.match(step, /on the printed text, not on the text that you remember/);
  assert.match(step, /Keep the printed hash only when every letter passes/);
  assert.match(step, /Never compute the hash in a separate command or just before the creation/);
});

test('adjudicating: step 6 gives the checked file and its hash, not the text (BF-136)', () => {
  const step = part(ADJUDICATING, '### 6. Create the open decision and its record task', '## The Decision Block');
  assert.match(step, /- `--description-file`: the file that you checked/);
  assert.match(step, /- `--description-sha256`: the hash that was printed with the text you checked/);
  assert.doesNotMatch(step, /- `--description`:/);
  assert.match(step, /the file is not the text that was checked means that nothing was created: go back to \[step 5\]/);
  const fact = part(ADJUDICATING, '### 4. Unsettled: verify the load-bearing claims', '### 5.');
  assert.match(fact, /and a `--description` whose first line is your question key/, 'a fact is still asked with --description');
});

test('adjudicating: a record is given as a checked file with its hash (BF-136)', () => {
  const step = part(ADJUDICATING, '### 2a. An option other than', '### 2b.');
  assert.match(step, /`--record-file`/);
  assert.match(step, /`--record-sha256`/);
  assert.match(step, /`\$TMPDIR\/record-<record id>\.json`/);
  assert.doesNotMatch(step, /`--record` a JSON object/);
});

test('adjudicating: exit code 3 is reported, never sent again, in 2a and in Reading Back (BF-136)', () => {
  for (const step of [part(ADJUDICATING, '### 2a. An option other than', '### 2b.'), part(ADJUDICATING, '## Reading Back', '## Stopping')]) {
    assert.match(step, /`Checked:` and exit code 0/);
    assert.match(step, /[Ee]xit code 3/);
    assert.match(step, /do not (send it again|create the decision again)/);
    assert.match(step, /report `input-required`/);
  }
  assert.match(part(ADJUDICATING, '## Reading Back', '## Stopping'), /take its `id` from `person task <id>` on the tool's `Accepted:` line/);
  assert.match(part(ADJUDICATING, '1. Re-read your sources.', '### 2c.'), /3\. Run \[step 5\]\(#5-build-the-block-and-run-the-pre-send-check\)/);
});

test('adjudicating: the command of step 5 prints the file and the SHA-256 of its bytes (BF-136)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-command-'));
  try {
    const file = path.join(tmp, 'decision.md');
    const text = 'Question key: 00000000-0000-4000-8000-000000000000\n### Decision: é — “quoted”\n';
    fs.writeFileSync(file, text);
    const [, script] = checkCommand().match(/^node -e '(.*)' <file>$/);
    const out = execFileSync(process.execPath, ['-e', script, file], { encoding: 'utf8' });
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.equal(out, `${text}\nsha256 ${hash}\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

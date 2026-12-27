import { screen, waitFor, within } from '@testing-library/react';
import type { Decision } from '../../platform/decisions';
import type { WorkItemDetail } from '../../platform/workItems';
import { mockApi, renderApp } from '../../testing/mockApi';
import { CORE_DECISION, CORE_REVIEW_TASK, CORE_STORY, CORE_WORK_ITEM } from './coreFixture';
import { comment, decision } from './mockDecisions';

/** The card and the modal from what Core really sends, and the mock against it. */

function setup(item: WorkItemDetail, rows: Decision[] = []) {
  const api = mockApi();
  api.on(({ path }) => {
    if (path === `/api/work-items/${item.id}`) return { status: 200, body: item };
    if (path.split('?')[0] === '/api/decisions') return { status: 200, body: rows };
    const row = rows.find((r) => path === `/api/decisions/${r.id}`);
    return row && { status: 200, body: row };
  });
  renderApp(`#/decisions?item=${item.id}`);
  return screen.findByRole('dialog', { name: item.display_name });
}

describe("what Core's serializers send", () => {
  it('renders as a decision card, and as a row of the list', async () => {
    const d = await setup(CORE_WORK_ITEM, [CORE_DECISION]);
    const outcome = await within(d).findByRole('region', { name: 'Outcome' });
    await waitFor(() => expect(outcome).toHaveTextContent('Answer taken: option 2. Waiting to be recorded'));
    for (const part of ['Option 2: Move to Postgres', 'Answered by alice', 'relayed by manager', 'Reason: It fits the budget.', 'Record task: ready']) expect(outcome).toHaveTextContent(part);
    const text = within(d).getByRole('region', { name: 'Description' });
    await waitFor(() => expect(text.querySelector('.cm-table')).not.toBeNull());
    expect(text).not.toHaveTextContent('Question key');
    expect(within(d).getByRole('region', { name: 'Earlier comments' }).querySelectorAll('[data-comment]')).toHaveLength(1);
    expect(d.querySelectorAll('[data-option]')).toHaveLength(0);
    const affected = within(d).getByRole('region', { name: 'Affected items' });
    expect(within(affected).getByRole('link', { name: 'Orders survive a restart' })).toBeInTheDocument();
    expect(affected).toHaveTextContent(/Blocks.*story.*blocked.*8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e/);
    expect(within(d).queryByRole('form', { name: 'Add a comment' })).toBeNull();
    // An open decision shows neither the record nor its controls (Act on a Work Item REQ-08).
    expect(within(d).queryByRole('region', { name: 'Links' })).toBeNull();
    expect(within(d).queryByRole('form', { name: 'Change the status and assignees' })).toBeNull();
    expect(d.querySelector('[data-field="agent"]')).toBeNull();
    expect(await screen.findByRole('link', { name: /Which database/, hidden: true })).toHaveTextContent('Answer taken: option 2. Waiting to be recorded');
  });

  it('renders as a plain work item in the modal', async () => {
    const d = await setup(CORE_STORY);
    expect(within(d).getByText('No description.')).toBeInTheDocument();
    expect(d.querySelector('[data-field="agent"]')).toHaveTextContent('coder');
    expect(d.querySelector('[data-field="person"]')).toHaveTextContent('nobody');
    // The record from Core's own keys (Act on a Work Item REQ-08): an empty required field, the blocker and the related task.
    const story = within(d).getByRole('region', { name: 'Story' });
    expect(story.querySelector('[data-story-field="edge_cases"]')).toHaveTextContent('Not filled in');
    expect(story.querySelector('[data-story-field="value_hypothesis"]')).toHaveTextContent('Fewer lost orders.');
    const links = within(d).getByRole('region', { name: 'Links' });
    expect([...links.querySelectorAll('[data-link]')].map((l) => l.textContent?.replace(/Remove$/, ''))).toEqual(['Waits forDecision 1: Which database?(ready)', 'Related toReview the PRD: orders(ready)']);
    expect(within(d).getByRole('group', { name: 'History' }).querySelector('summary')).toHaveTextContent('History (2)');
    expect(within(d).getByRole('combobox', { name: 'Status' })).toHaveValue('ready');
    expect(d.querySelector('[data-comment]')).toHaveTextContent('Seen on the test host.');
    expect(d.querySelector('[data-slot="decision-card"]')).toBeNull();
    expect(within(d).getByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
  });

  it('renders a review task as the review panel, chosen by the drafting task’s baseline status', async () => {
    const d = await setup(CORE_REVIEW_TASK);
    const panel = within(d).getByRole('region', { name: 'The agent needs an answer' });
    expect(panel).toHaveTextContent('Which market comes first?');
    expect(within(panel).getByRole('link', { name: 'PRD: Orders' })).toHaveAttribute('href', `#/documents?ref=${CORE_REVIEW_TASK.prdReview.documents[0].id}`);
    expect(within(panel).getByRole('link', { name: '2 Draft the PRD: orders' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Finish review' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
  });

  it('agrees with the mock on the keys of a single read, prdReview with them', async () => {
    const api = mockApi({ workItems: [{ ...CORE_STORY, parked: null }] });
    const mocked = (await (await fetch(`/api/work-items/${CORE_STORY.id}`)).json()) as Record<string, unknown>;
    expect(Object.keys(CORE_STORY)).toEqual(expect.arrayContaining(Object.keys(mocked).filter((k) => k !== 'parked')));
    expect(mocked.prdReview).toBeNull();
    expect(api.requests).toHaveLength(1);
  });

  it('agrees with the mock on the keys of a comment, and on the type, status and description of a put decision', () => {
    expect(Object.keys(comment('c', 'bob', 'x'))).toEqual(Object.keys(CORE_WORK_ITEM.comments[0]));
    const mocked = decision('d');
    expect(Object.keys(CORE_DECISION)).toEqual(expect.arrayContaining(Object.keys(mocked)));
    expect({ type: mocked.type, status: mocked.status }).toEqual({ type: CORE_DECISION.type, status: CORE_DECISION.status });
    expect(mocked.description).toMatch(/^Question key: \S+\n### Decision 1/);
  });
});

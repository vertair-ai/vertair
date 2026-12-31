import { act, screen, waitFor, within } from '@testing-library/react';
import type { PrdReview, ReshapeReview, WorkItem } from '../platform/workItems';
import { mockApi, renderApp, RESHAPE_MERGE } from '../testing/mockApi';
import { ACCEPT_CONFIRMATION, UNNUMBERED } from './PrdReviewPanel';

/** New PRD REQ-05 and REQ-06, the interface halves: the review panel in the work item modal, against the mocked Core. */

const DOC = { id: '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99', title: 'PRD: Orders', path: 'git/library/prds/orders.md', status: 'Draft' };
const REVIEW: PrdReview = {
  draftingTask: { id: 'dt1', name: 'Draft the PRD: orders', status: 'done' },
  lastComment: { author: 'pm-drafting-agent', body: 'Here is the draft.\nIt has two parts.', createdAt: '2026-12-25T09:00:00Z' },
  documents: [DOC],
  mayAct: true,
};
const QUESTION = { author: 'pm-drafting-agent', body: 'Which market comes first?', createdAt: '2026-12-25T10:00:00Z' };

const task = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'task',
  display_name: `Review ${id}`,
  status: 'ready',
  assignee_user: 'alice',
  assignee_agent_id: null,
  priority: 0,
  ...patch,
});

function setup(review: Partial<PrdReview> = {}, patch: Partial<WorkItem> = {}) {
  const api = mockApi({
    workItems: [task('r1', patch), task('dt1', { display_name: 'Draft the PRD: orders', assignee_user: null, assignee_agent_id: 'pm-drafting-agent' })],
    details: { r1: { prdReview: { ...REVIEW, ...review } } },
  });
  const user = renderApp('#/tasks?project=alpha&item=r1');
  return { api, user };
}

const panel = async (heading: string) => {
  const d = await screen.findByRole('dialog', { name: 'Review r1' });
  return within(d).findByRole('region', { name: heading });
};
const posts = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/work-items/r1/review');

describe('REQ-05: one panel, by the drafting task’s status', () => {
  it('done: says the draft is ready to review and links each document', async () => {
    setup();
    const p = await panel('The draft is ready to review');
    const link = within(p).getByRole('link', { name: 'PRD: Orders' });
    expect(link).toHaveAttribute('href', `#/documents?ref=${DOC.id}`);
    expect(p.querySelector(`[data-document="${DOC.id}"]`)).toHaveTextContent(`${DOC.path} (Draft)`);
    expect(p.querySelector('[data-field="last-comment"]')).toBeNull();
  });

  it('needs-clarification: says the agent needs an answer, with the last comment and any document', async () => {
    setup({ draftingTask: { ...REVIEW.draftingTask, status: 'needs-clarification' }, lastComment: QUESTION, documents: [] });
    const p = await panel('The agent needs an answer');
    expect(p.querySelector('[data-field="last-comment"]')).toHaveTextContent('Which market comes first?');
    expect(p.querySelector('[data-field="last-comment"]')).toHaveTextContent('pm-drafting-agent');
    expect(within(p).getByText('No document yet.')).toBeInTheDocument();
  });

  it.each(['failed', 'cancelled'])('%s: says the draft stopped, with the last comment and the document', async (status) => {
    setup({ draftingTask: { ...REVIEW.draftingTask, status }, lastComment: { ...QUESTION, body: 'The repository was gone.' } });
    const p = await panel('The draft stopped');
    expect(p.querySelector('[data-field="last-comment"]')).toHaveTextContent('The repository was gone.');
    expect(within(p).getByRole('link', { name: 'PRD: Orders' })).toBeInTheDocument();
  });

  it('done without a document: shows the last comment and says that no document is linked', async () => {
    setup({ documents: [], lastComment: { ...QUESTION, body: 'I could not write the file.' } });
    const p = await panel('The draft is ready to review');
    expect(p.querySelector('[data-field="last-comment"]')).toHaveTextContent('I could not write the file.');
    expect(within(p).getByText('No document yet.')).toBeInTheDocument();
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
  });

  it('done with a document: shows the document and no comment', async () => {
    setup({ lastComment: { ...QUESTION, body: 'Here is the draft.' } });
    const p = await panel('The draft is ready to review');
    expect(within(p).getByRole('link', { name: 'PRD: Orders' })).toBeInTheDocument();
    expect(p.querySelector('[data-field="last-comment"]')).toBeNull();
    expect(within(p).queryByText('Here is the draft.')).toBeNull();
  });

  it('a document without a status: shows its path and no brackets', async () => {
    setup({ documents: [{ ...DOC, status: null }] });
    const p = await panel('The draft is ready to review');
    const line = p.querySelector(`[data-document="${DOC.id}"]`)!;
    expect(line).toHaveTextContent(`${DOC.title} ${DOC.path}`);
    expect(line.textContent).not.toContain('(');
    expect(line.querySelector('[data-field="status"]')).toBeNull();
  });

  it.each(['in-progress', 'ready', 'proposed'])('%s: says the agent is working on the draft and offers no action', async (status) => {
    setup({ draftingTask: { ...REVIEW.draftingTask, status }, mayAct: false });
    const p = await panel('The agent is working on the draft');
    expect(within(p).queryAllByRole('button')).toHaveLength(0);
    expect(within(p).queryByRole('link', { name: 'PRD: Orders' })).toBeNull();
  });

  it('shows no panel for an item with a null or missing prdReview', async () => {
    mockApi({ workItems: [task('x1')] });
    renderApp('#/tasks?project=alpha&item=x1');
    const d = await screen.findByRole('dialog', { name: 'Review x1' });
    await within(d).findByRole('region', { name: 'Comments' });
    expect(d.querySelector('[data-draft]')).toBeNull();
  });

  it('opens the draft from its link, and Back returns to the task', async () => {
    const { user } = setup();
    const p = await panel('The draft is ready to review');
    await user.click(within(p).getByRole('link', { name: 'PRD: Orders' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${DOC.id}`);
    act(() => window.history.back());
    await panel('The draft is ready to review');
    expect(window.location.hash).toBe('#/tasks?project=alpha&item=r1');
  });

  it('shows a question that the agent posted after the review task was made on the next read', async () => {
    const { api, user } = setup({ draftingTask: { ...REVIEW.draftingTask, status: 'in-progress' }, mayAct: false, documents: [], lastComment: null });
    await panel('The agent is working on the draft');
    api.setReview('r1', { ...REVIEW, draftingTask: { ...REVIEW.draftingTask, status: 'needs-clarification' }, lastComment: QUESTION, documents: [] });
    await user.click(screen.getByRole('button', { name: 'Close' }));
    act(() => window.history.back());
    const p = await panel('The agent needs an answer');
    expect(p).toHaveTextContent('Which market comes first?');
  });
});

describe('REQ-06: Finish review and Send back', () => {
  it('offers neither action when mayAct is false', async () => {
    setup({ mayAct: false });
    const p = await panel('The draft is ready to review');
    expect(within(p).queryByRole('button', { name: 'Finish review' })).toBeNull();
    expect(within(p).queryByRole('button', { name: 'Send back' })).toBeNull();
  });

  it("finishes once on a double click, says the document's status does not change, and announces the item without the review", async () => {
    const { api, user } = setup();
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const p = await panel('The draft is ready to review');
    expect(p).toHaveTextContent("Finishing the review does not change the document's status.");
    await user.dblClick(within(p).getByRole('button', { name: 'Finish review' }));
    const d = screen.getByRole('dialog');
    await waitFor(() => expect(d.querySelector('[data-field="status"]')).toHaveTextContent('done'));
    window.removeEventListener('vertair:work-item-changed', listen);
    expect(posts(api)).toHaveLength(1);
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'finish' });
    expect(within(p).queryByRole('button', { name: 'Finish review' })).toBeNull();
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({ id: 'r1', status: 'done' });
    for (const key of ['prdReview', 'description', 'comments', 'decision', 'commentable']) expect(announced[0]).not.toHaveProperty(key);
  });

  it('says on a stopped draft that finishing gives the request up', async () => {
    setup({ draftingTask: { ...REVIEW.draftingTask, status: 'failed' } });
    const p = await panel('The draft stopped');
    expect(p).toHaveTextContent('Finishing the review gives the request up.');
  });

  it('sends a finished draft back with "What should change?", and the panel then shows the agent at work', async () => {
    const { api, user } = setup();
    const p = await panel('The draft is ready to review');
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    const field = within(p).getByRole('textbox', { name: 'What should change?' });
    expect(field).toHaveFocus();
    const send = within(p).getByRole('button', { name: 'Send to the agent' });
    expect(send).toBeDisabled();
    await user.type(field, '   ');
    expect(send).toBeDisabled();
    await user.clear(field);
    await user.type(field, 'Add the risks.');
    await user.click(send);
    await panel('The agent is working on the draft');
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'send-back', text: 'Add the risks.' });
    expect(api.reviewWrites[0].comment).toBe(`Sent back by alice.\n${DOC.path} (${DOC.id})\nAdd the risks.`);
    expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done');
  });

  it.each(['needs-clarification', 'cancelled'])('labels the field "Your answer" for a %s draft', async (status) => {
    const { user } = setup({ draftingTask: { ...REVIEW.draftingTask, status }, lastComment: QUESTION });
    const p = await panel(status === 'cancelled' ? 'The draft stopped' : 'The agent needs an answer');
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    expect(within(p).getByRole('textbox', { name: 'Your answer' })).toBeInTheDocument();
  });

  it.each([
    [409, { error: 'DRAFT_RUNNING', message: 'The agent is still working on the draft.' }, 'The agent is still working on the draft.'],
    [409, { error: 'The status change is not allowed.' }, 'The status change is not allowed.'],
    [403, { error: 'NOT_THE_ASSIGNEE', message: 'Only bob can review this draft.' }, 'Only bob can review this draft.'],
  ])('keeps the typed text and shows the refusal after a %i', async (status, body, words) => {
    const { api, user } = setup();
    api.on((req) => (req.method === 'POST' ? { status, body } : undefined));
    const p = await panel('The draft is ready to review');
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What should change?' }), 'Keep me');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/r1').length;
    await user.click(within(p).getByRole('button', { name: 'Send to the agent' }));
    expect(await within(p).findByRole('alert')).toHaveTextContent(words);
    await waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/r1').length).toBe(reads + 1));
    expect(within(p).getByRole('textbox', { name: 'What should change?' })).toHaveValue('Keep me');
    expect(api.reviewWrites).toHaveLength(0);
  });

  it('keeps the text when the review closed behind the page, and the read shows it closed', async () => {
    const { api, user } = setup();
    const p = await panel('The draft is ready to review');
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What should change?' }), 'Too late');
    // Another tab finished the review.
    await act(async () => {
      await fetch('/api/work-items/r1/review', { method: 'POST', body: JSON.stringify({ action: 'finish' }) });
    });
    await user.click(within(p).getByRole('button', { name: 'Send to the agent' }));
    expect(await within(p).findByRole('alert')).toHaveTextContent('This review is already closed.');
    await waitFor(() => expect(within(p).queryByRole('button', { name: 'Finish review' })).toBeNull());
    expect(within(p).getByRole('textbox', { name: 'What should change?' })).toHaveValue('Too late');
    expect(within(p).getByRole('button', { name: 'Send to the agent' })).toBeDisabled();
    expect(api.reviewWrites.map((w) => w.body.action)).toEqual(['finish']);
  });

  it('keeps the text, reads the item again and says so when no answer arrives', async () => {
    const { api, user } = setup();
    api.on((req) => {
      if (req.method === 'POST') throw new TypeError('Failed to fetch');
      return undefined;
    });
    const p = await panel('The draft is ready to review');
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What should change?' }), 'Maybe');
    await user.click(within(p).getByRole('button', { name: 'Send to the agent' }));
    expect(await within(p).findByRole('alert')).toHaveTextContent('may or may not have changed');
    expect(within(p).getByRole('textbox', { name: 'What should change?' })).toHaveValue('Maybe');
  });
});

/** Reshape Features REQ-07, the panel: the review of a feature draft, with Accept, Send back and Close without accepting. */

const feature = (r: Partial<ReshapeReview> = {}, review: Partial<PrdReview> = {}) =>
  setup({ documents: [NEW_DOC], lastComment: null, ...review, reshape: { ...RESHAPE_MERGE, ...r } });
const NEW_DOC = { id: '9d4e3f2a-1b0c-4d5e-8f6a-7b8c9d0e1f2a', title: 'Order records', path: 'vertair-source/strategy/prds/orders/features/order-records.md', status: null };
const PROBLEM = 'The draft leaves out REQ-04 of order-history.md without a reason.';
const ready = () => panel('The draft is ready to review');

describe('Reshape REQ-07: the parts of the panel', () => {
  it('a merge: what is asked, each feature by name with its link, the new documents, the left-out requirement and the unnumbered specification', async () => {
    feature();
    const p = await ready();
    expect(p.querySelector('[data-field="reshape-action"]')).toHaveTextContent('Asked: a merge of these features into one.');
    const features = within(p).getByRole('list', { name: 'Features' });
    const [withDoc, without] = RESHAPE_MERGE.features;
    expect(within(features).getByRole('link', { name: withDoc.name })).toHaveAttribute('href', `#/documents?ref=${withDoc.document!.id}`);
    expect(features.querySelector(`[data-feature="${withDoc.key}"]`)).toHaveTextContent(withDoc.document!.path);
    const plain = features.querySelector(`[data-feature="${without.key}"]`)!;
    expect(plain).toHaveTextContent(`${without.name} (no document)`);
    expect(within(plain as HTMLElement).queryByRole('link')).toBeNull();
    const docs = within(p).getByRole('list', { name: 'New documents' });
    expect(within(docs).getByRole('link', { name: NEW_DOC.title })).toHaveAttribute('href', `#/documents?ref=${NEW_DOC.id}`);
    const left = within(p).getByRole('list', { name: 'Requirements left out' }).querySelector('[data-left-out="REQ-03"]')!;
    const entry = RESHAPE_MERGE.leftOut[0];
    expect(left.querySelector('[data-field="specification"]')).toHaveTextContent(entry.specification);
    expect(left.querySelector('[data-field="reason"]')).toHaveTextContent(entry.reason);
    expect(left.querySelector('[data-field="passage"]')).toHaveTextContent(entry.passage!);
    const un = within(p).getByRole('list', { name: 'Specifications not compared' });
    expect(un).toHaveTextContent(`${RESHAPE_MERGE.unnumbered[0].path}: ${UNNUMBERED}`);
    expect(UNNUMBERED).toBe('This specification has no numbered requirements, so Core did not compare it.');
    expect(within(un).getByRole('link', { name: RESHAPE_MERGE.unnumbered[0].path })).toHaveAttribute('href', `#/documents?ref=${RESHAPE_MERGE.unnumbered[0].id}`);
    expect(p.querySelector('[data-field="problem"]')).toBeNull();
  });

  it('a merge with nothing left out and every specification compared: the features and the new documents, and neither list', async () => {
    feature({ leftOut: [], unnumbered: [] });
    const p = await ready();
    expect(p.querySelector('[data-field="reshape-action"]')).toHaveTextContent('Asked: a merge of these features into one.');
    expect(within(within(p).getByRole('list', { name: 'Features' })).getByRole('link', { name: 'Order history' })).toBeInTheDocument();
    expect(within(p).getByRole('list', { name: 'New documents' })).toBeInTheDocument();
    expect(within(p).queryByRole('list', { name: 'Requirements left out' })).toBeNull();
    expect(within(p).queryByRole('list', { name: 'Specifications not compared' })).toBeNull();
  });

  it('a left-out requirement without a passage, an unnumbered specification without an id, and the problem', async () => {
    feature({ leftOut: [{ ...RESHAPE_MERGE.leftOut[0], passage: null }], unnumbered: [{ id: null, path: 'repo/old.md' }], problem: PROBLEM, mayAccept: false });
    const p = await ready();
    expect(p.querySelector('[data-left-out="REQ-03"] [data-field="passage"]')).toBeNull();
    expect(p.querySelector('[data-left-out="REQ-03"]')).toHaveTextContent('No PRD passage');
    expect(within(within(p).getByRole('list', { name: 'Specifications not compared' })).queryByRole('link')).toBeNull();
    expect(p.querySelector('[data-field="problem"]')).toHaveTextContent(PROBLEM);
  });

  it('two left-out rows of one requirement: both show, each with its own reason and passage, and React warns of no equal keys', async () => {
    const error = vi.spyOn(console, 'error');
    try {
      const entry = RESHAPE_MERGE.leftOut[0];
      const other = { ...entry, reason: 'The import covers it.', passage: null };
      feature({ leftOut: [entry, other] });
      const p = await ready();
      const rows = within(p).getByRole('list', { name: 'Requirements left out' }).querySelectorAll('[data-left-out="REQ-03"]');
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelector('[data-field="specification"]')).toHaveTextContent(entry.specification);
      expect(rows[0].querySelector('[data-field="reason"]')).toHaveTextContent(entry.reason);
      expect(rows[0].querySelector('[data-field="passage"]')).toHaveTextContent(entry.passage!);
      expect(rows[0].querySelector('[data-field="no-passage"]')).toBeNull();
      expect(rows[1].querySelector('[data-field="specification"]')).toHaveTextContent(entry.specification);
      expect(rows[1].querySelector('[data-field="reason"]')).toHaveTextContent(other.reason);
      expect(rows[1].querySelector('[data-field="passage"]')).toBeNull();
      expect(rows[1]).toHaveTextContent('No PRD passage');
      expect(error.mock.calls.filter((c) => c.map(String).join(' ').includes('same key'))).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it('opens a feature document from its link', async () => {
    const { user } = feature();
    const p = await ready();
    await user.click(within(p).getByRole('link', { name: 'Order history' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/documents?ref=${RESHAPE_MERGE.features[0].document!.id}`));
  });

  it('a long name, path and passage wrap inside the panel at 360 pixels', async () => {
    const long = 'x'.repeat(300);
    feature({ features: [{ key: 'k', name: long, document: { id: 'd', path: `${long}.md` } }], leftOut: [{ specification: long, requirement: 'REQ-01', reason: long, passage: long }] });
    const p = await ready();
    p.style.width = '360px';
    expect(p).toHaveClass('min-w-0');
    expect(p.querySelector('[data-feature="k"]')).toHaveClass('break-words');
    expect(p.querySelector('[data-feature="k"] [data-field="path"]')).toHaveClass('break-all');
    expect(p.querySelector('[data-field="specification"]')).toHaveClass('break-all');
    expect(p.querySelector('[data-field="passage"]')).toHaveClass('break-words');
    expect(p.querySelector('[data-left-out="REQ-01"]')).toHaveClass('break-words');
  });

  it('an item without the field reshape is the review of a PRD draft', async () => {
    setup();
    const p = await ready();
    expect(p.querySelector('[data-reshape]')).toBeNull();
    expect(within(p).getByRole('list', { name: 'Documents' })).toBeInTheDocument();
    expect(within(p).getByRole('button', { name: 'Finish review' })).toBeInTheDocument();
    expect(within(p).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(p).queryByRole('button', { name: 'Close without accepting' })).toBeNull();
  });

  it('reshape null is the review of a PRD draft, and accept on it answers 400 INVALID_REQUEST', async () => {
    setup({ reshape: null });
    const p = await ready();
    expect(within(p).getByRole('button', { name: 'Finish review' })).toBeInTheDocument();
    expect(within(p).queryByRole('button', { name: 'Accept' })).toBeNull();
    const answer = await fetch('/api/work-items/r1/review', { method: 'POST', body: JSON.stringify({ action: 'accept' }) });
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: 'INVALID_REQUEST' });
  });
});

describe('Reshape REQ-07: the three actions', () => {
  it('mayAccept false hides Accept and keeps the other two', async () => {
    feature({ mayAccept: false, problem: PROBLEM });
    const p = await ready();
    expect(within(p).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
    expect(within(p).getByRole('button', { name: 'Close without accepting' })).toBeInTheDocument();
  });

  it('mayAct false hides all three', async () => {
    feature({ mayAccept: false }, { mayAct: false });
    const p = await ready();
    expect(within(p).queryAllByRole('button')).toHaveLength(0);
  });

  it('Accept asks for the confirmation, word for word, and sends nothing before the second Accept', async () => {
    const { api, user } = feature();
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Accept' }));
    const confirm = within(p).getByRole('group', { name: 'Accept the feature draft' });
    expect(confirm.querySelector('[data-field="confirmation"]')!.textContent).toBe(
      "The old specifications are marked as replaced, and the PRD's capability rows name the new ones. This does not approve the new specification.",
    );
    expect(ACCEPT_CONFIRMATION).toBe(
      "The old specifications are marked as replaced, and the PRD's capability rows name the new ones. This does not approve the new specification.",
    );
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(posts(api)).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Accept' }));
    const d = screen.getByRole('dialog');
    await waitFor(() => expect(d.querySelector('[data-field="status"]')).toHaveTextContent('done'));
    expect(posts(api)).toHaveLength(1);
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'accept' });
    expect(api.reviewWrites.map((w) => w.body.action)).toEqual(['accept']);
    expect(within(p).queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('Cancel closes the confirmation, sends nothing, and the focus goes back to Accept', async () => {
    const { api, user } = feature();
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Accept' }));
    await user.click(within(p).getByRole('button', { name: 'Cancel' }));
    expect(within(p).queryByRole('group', { name: 'Accept the feature draft' })).toBeNull();
    expect(within(p).getByRole('button', { name: 'Accept' })).toHaveFocus();
    expect(posts(api)).toHaveLength(0);
  });

  it('a double press of the second Accept sends one request', async () => {
    const { api, user } = feature();
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Accept' }));
    await user.dblClick(within(within(p).getByRole('group')).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done'));
    expect(posts(api)).toHaveLength(1);
  });

  it('Close without accepting sends finish and says that the draft stays in the library as a document without a type', async () => {
    const { api, user } = feature();
    const p = await ready();
    expect(within(p).queryByRole('button', { name: 'Finish review' })).toBeNull();
    expect(p).toHaveTextContent('The draft stays in the library as a document without a type.');
    await user.click(within(p).getByRole('button', { name: 'Close without accepting' }));
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done'));
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'finish' });
  });

  it('Send back puts the problem into the field, and the person can change it', async () => {
    const { api, user } = feature({ mayAccept: false, problem: PROBLEM });
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    const field = within(p).getByRole('textbox', { name: 'What should change?' });
    expect(field).toHaveValue(PROBLEM);
    expect(field).toHaveFocus();
    await user.type(field, ' Add a reason.');
    await user.click(within(p).getByRole('button', { name: 'Send to the agent' }));
    await panel('The agent is working on the draft');
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'send-back', text: `${PROBLEM} Add a reason.` });
  });

  it('Send back without a problem opens an empty field', async () => {
    const { user } = feature();
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    expect(within(p).getByRole('textbox', { name: 'What should change?' })).toHaveValue('');
  });

  it('a read that arrives while the form is open keeps the typed text', async () => {
    const { api, user } = feature({ mayAccept: false, problem: PROBLEM }, { documents: [NEW_DOC], lastComment: null });
    const p = await ready();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    const field = within(p).getByRole('textbox', { name: 'What should change?' });
    await user.clear(field);
    await user.type(field, 'My words');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/r1').length;
    api.setReview('r1', { ...REVIEW, documents: [NEW_DOC], reshape: { ...RESHAPE_MERGE, mayAccept: false, problem: 'Another sentence.' } });
    // A refused finish makes the modal read the item again while the form is open.
    api.on((req) => (req.method === 'POST' ? { status: 409, body: { error: 'DRAFT_RUNNING', message: 'Wait.' } } : undefined));
    await user.click(within(p).getByRole('button', { name: 'Close without accepting' }));
    await waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/r1').length).toBe(reads + 1));
    await waitFor(() => expect(p.querySelector('[data-field="problem"]')).toHaveTextContent('Another sentence.'));
    expect(within(p).getByRole('textbox', { name: 'What should change?' })).toHaveValue('My words');
  });

  it('a refusal of accept shows Core’s sentence, reads the item again, and puts the focus in the panel', async () => {
    const { api, user } = feature();
    const p = await ready();
    api.setReview('r1', { ...REVIEW, documents: [NEW_DOC], reshape: { ...RESHAPE_MERGE, mayAccept: false, problem: PROBLEM } });
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      // jsdom leaves the focus on a disabled button; a browser does not.
      (document.activeElement as HTMLElement).blur();
      return { status: 409, body: { error: 'FEATURE_REPLACED', message: 'Order history was replaced meanwhile.' } };
    });
    const reads = api.requests.filter((r) => r.path === '/api/work-items/r1').length;
    await user.click(within(p).getByRole('button', { name: 'Accept' }));
    await user.click(within(within(p).getByRole('group')).getByRole('button', { name: 'Accept' }));
    const alert = await within(p).findByRole('alert');
    expect(alert).toHaveTextContent('Order history was replaced meanwhile.');
    await waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/r1').length).toBe(reads + 1));
    await waitFor(() => expect(within(p).queryByRole('button', { name: 'Accept' })).toBeNull());
    expect(p.querySelector('[data-field="problem"]')).toHaveTextContent(PROBLEM);
    await waitFor(() => expect(alert).toHaveFocus());
    expect(p.contains(document.activeElement)).toBe(true);
  });

  it('after a refusal that leaves Accept offered, the focus is on Accept', async () => {
    const { api, user } = feature();
    const p = await ready();
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      (document.activeElement as HTMLElement).blur();
      return { status: 409, body: { error: 'BUSY', message: 'Try again.' } };
    });
    await user.click(within(p).getByRole('button', { name: 'Accept' }));
    await user.click(within(within(p).getByRole('group')).getByRole('button', { name: 'Accept' }));
    await within(p).findByRole('alert');
    await waitFor(() => expect(within(p).getByRole('button', { name: 'Accept' })).toHaveFocus());
  });

  it('after a lost answer to Close without accepting, the focus is on that button again', async () => {
    const { api, user } = feature();
    const p = await ready();
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      (document.activeElement as HTMLElement).blur();
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(p).getByRole('button', { name: 'Close without accepting' }));
    expect(await within(p).findByRole('alert')).toHaveTextContent('may or may not have changed');
    await waitFor(() => expect(within(p).getByRole('button', { name: 'Close without accepting' })).toHaveFocus());
  });

  it('accepts with the keyboard alone', async () => {
    const { api, user } = feature();
    const p = await ready();
    within(p).getByRole('button', { name: 'Accept' }).focus();
    await user.keyboard('{Enter}');
    const confirm = within(p).getByRole('group', { name: 'Accept the feature draft' });
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(within(p).getByRole('button', { name: 'Accept' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.tab({ shift: true });
    expect(within(within(p).getByRole('group')).getByRole('button', { name: 'Accept' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done'));
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'accept' });
  });
});

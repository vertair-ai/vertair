import { act, screen, waitFor, within } from '@testing-library/react';
import type { PrdReview, WorkItem } from '../platform/workItems';
import { mockApi, renderApp } from '../testing/mockApi';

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

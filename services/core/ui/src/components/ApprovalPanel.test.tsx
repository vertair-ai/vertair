import { screen, waitFor, within } from '@testing-library/react';
import type { Approval, WorkItem } from '../platform/workItems';
import { mockApi, renderApp, type MockOptions } from '../testing/mockApi';
import { CHANGED, CLOSED, EMPTY, GONE, LOST } from './ApprovalPanel';

/** Decision and Approval Types REQ-12, the approval's card in the work item modal, against the mocked Core (REQ-08, REQ-11). */

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const OPEN: Approval = {
  document: { id: '4d5e6f70-8192-4a3b-9c4d-5e6f708192a3', path: 'git/library/prds/a-very-long-folder-name/orders-and-their-long-history.md' },
  documentExists: true,
  version: { commit: COMMIT, sha256: 'f'.repeat(64) },
  allows: 'Building the orders feature.\nIts first release.',
  doesNotAllow: 'Changing the billing.',
  requestedBy: 'pm-agent',
  requestedAt: '2026-12-30T09:00:00Z',
  state: 'open',
  mayApprove: true,
  maySendBack: true,
  answeredBy: null,
  answeredAt: null,
  sentence: null,
};
/** What Core says to a person who is not the assignee. */
const OTHER = { mayApprove: false, maySendBack: false };

const item = (patch: Partial<WorkItem> = {}): WorkItem => ({
  id: 'ap1',
  project: 'alpha',
  type: 'approval',
  display_name: 'Approve the orders PRD',
  status: 'ready',
  assignee_user: 'alice',
  assignee_agent_id: null,
  priority: 0,
  ...patch,
});

function setup(approval: Partial<Approval> = {}, patch: Partial<WorkItem> = {}, options: MockOptions = {}) {
  const api = mockApi({
    workItems: [item(patch)],
    details: { ap1: { description: 'The description of the approval.', approval: { ...OPEN, ...approval } } },
    ...options,
  });
  const user = renderApp('#/tasks?project=alpha&item=ap1');
  return { api, user };
}

const panel = async () => {
  const d = await screen.findByRole('dialog', { name: 'Approve the orders PRD' });
  return within(d).findByRole('region', { name: 'Approval' });
};
const posts = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/work-items/ap1/approval');
const reads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/work-items/ap1').length;
const field = (p: HTMLElement, name: string) => p.querySelector(`[data-field="${name}"]`);
/** jsdom leaves the focus on a button that became disabled; a browser gives it to the page's body. */
const blurOnPost = (api: ReturnType<typeof mockApi>, answer: () => { status: number; body?: unknown } | undefined) =>
  api.on((req) => {
    if (req.method !== 'POST') return undefined;
    (document.activeElement as HTMLElement | null)?.blur();
    return answer();
  });

describe('REQ-12: the content, in order', () => {
  it('shows the document as a link, the version, who asked, the two texts, and no description', async () => {
    setup();
    const p = await panel();
    const link = within(p).getByRole('link', { name: OPEN.document.path });
    expect(link).toHaveAttribute('href', `#/documents?ref=${OPEN.document.id}`);
    expect(field(p, 'version')).toHaveTextContent('Version0123456789');
    expect(field(p, 'version')).not.toHaveTextContent(COMMIT);
    expect(field(p, 'requested')).toHaveTextContent(/^Asked by pm-agent, .+/);
    expect(field(p, 'allows')).toHaveTextContent('This approval allowsBuilding the orders feature.');
    expect(field(p, 'does-not-allow')).toHaveTextContent('This approval does not allowChanging the billing.');
    // The two texts keep their line breaks, as plain text.
    expect(field(p, 'allows')!.querySelector('.whitespace-pre-wrap')!.textContent).toBe(OPEN.allows);
    const order = ['document', 'version', 'requested', 'allows', 'does-not-allow'].map((f) => field(p, f)!);
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('region', { name: 'Description' })).toBeNull();
    expect(dialog).not.toHaveTextContent('The description of the approval.');
    // The history, the links and the comments stay; `choices` is null, so no control changes the item.
    expect(within(dialog).getByRole('region', { name: 'Comments' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox')).toBeNull();
  });

  it('a document that is gone is plain text with a sentence, so the card has no dead link', async () => {
    setup({ documentExists: false });
    const p = await panel();
    expect(within(p).queryByRole('link')).toBeNull();
    expect(field(p, 'document')).toHaveTextContent(`${OPEN.document.path} ${GONE}`);
  });
});

describe('REQ-12: each state, for the assignee and for another person', () => {
  it('open, assignee: no state text, Approve and Send back', async () => {
    setup();
    const p = await panel();
    expect(field(p, 'state')).toBeNull();
    expect(within(p).getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeEnabled();
    expect(field(p, 'only')).toBeNull();
  });

  it('open, another person: no button, and who can answer', async () => {
    setup(OTHER, {}, { username: 'bob' });
    const p = await panel();
    expect(within(p).queryByRole('button')).toBeNull();
    expect(field(p, 'only')).toHaveTextContent('Only alice can answer this approval.');
  });

  it('changed, assignee: the sentence and Send back alone', async () => {
    setup({ state: 'changed', mayApprove: false });
    const p = await panel();
    expect(field(p, 'state')).toHaveTextContent(CHANGED);
    expect(within(p).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeEnabled();
    expect(field(p, 'only')).toBeNull();
  });

  it('changed, another person: the sentence, no button, and who can answer', async () => {
    setup({ state: 'changed', ...OTHER }, {}, { username: 'bob' });
    const p = await panel();
    expect(field(p, 'state')).toHaveTextContent(CHANGED);
    expect(within(p).queryByRole('button')).toBeNull();
    expect(field(p, 'only')).toHaveTextContent('Only alice can answer this approval.');
  });

  it.each(['alice', 'bob'])('approved, seen by %s: who, when and the version, and no button', async (username) => {
    setup({ state: 'approved', ...OTHER, answeredBy: 'alice', answeredAt: '2026-12-31T10:00:00Z' }, { status: 'done' }, { username });
    const p = await panel();
    expect(field(p, 'state')).toHaveTextContent(/^Approved by alice, .+\. Version 0123456789\.$/);
    expect(within(p).queryByRole('button')).toBeNull();
    expect(field(p, 'only')).toBeNull();
  });

  it.each(['alice', 'bob'])('sent back, seen by %s: who, when and the sentence below it, and no button', async (username) => {
    setup({ state: 'sent-back', ...OTHER, answeredBy: 'alice', answeredAt: '2026-12-31T10:00:00Z', sentence: 'The scope is wrong.\nSee section 2.' }, { status: 'cancelled' }, { username });
    const p = await panel();
    expect(field(p, 'state')).toHaveTextContent(/^Sent back by alice, .+\.$/);
    expect(field(p, 'sentence')!.textContent).toBe('The scope is wrong.\nSee section 2.');
    expect(field(p, 'state')!.compareDocumentPosition(field(p, 'sentence')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(p).queryByRole('button')).toBeNull();
  });

  it.each(['alice', 'bob'])('closed, seen by %s: nothing was approved, and no button', async (username) => {
    setup({ state: 'closed', ...OTHER }, { status: 'cancelled' }, { username });
    const p = await panel();
    expect(field(p, 'state')).toHaveTextContent(CLOSED);
    expect(within(p).queryByRole('button')).toBeNull();
    expect(field(p, 'only')).toBeNull();
  });
});

describe('REQ-12: Approve', () => {
  it('sends at once, shows the new state, tells the view behind, and puts the focus on the state', async () => {
    const { api, user } = setup();
    const p = await panel();
    blurOnPost(api, () => undefined);
    await user.click(within(p).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(field(p, 'state')).toHaveTextContent(/^Approved by alice, .+\. Version 0123456789\.$/));
    expect(posts(api)).toHaveLength(1);
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'approve' });
    expect(within(p).queryByRole('button')).toBeNull();
    expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done');
    await waitFor(() => expect(field(p, 'state')).toHaveFocus());
  });

  it('a second press while the request runs sends nothing, and every button is disabled', async () => {
    const { api, user } = setup();
    const p = await panel();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    api.on(async (req) => {
      if (req.method !== 'POST') return undefined;
      await held;
      return undefined;
    });
    const approve = within(p).getByRole('button', { name: 'Approve' });
    await user.click(approve);
    await waitFor(() => expect(approve).toBeDisabled());
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeDisabled();
    approve.click();
    release();
    await waitFor(() => expect(field(p, 'state')).toHaveTextContent('Approved by alice'));
    expect(posts(api)).toHaveLength(1);
  });
});

describe('REQ-12: Send back', () => {
  it('opens a form whose field takes the focus, and sends the text as written', async () => {
    const { api, user } = setup();
    const p = await panel();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    const text = within(p).getByRole('textbox', { name: 'What is wrong?' });
    expect(text).toHaveFocus();
    const form = within(p).getByRole('form', { name: 'Send the approval back' });
    expect(within(form).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    await user.type(text, '  The scope is wrong.  ');
    blurOnPost(api, () => undefined);
    await user.click(within(form).getByRole('button', { name: 'Send back' }));
    await waitFor(() => expect(field(p, 'state')).toHaveTextContent(/^Sent back by alice, .+\.$/));
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'send-back', text: '  The scope is wrong.  ' });
    expect(field(p, 'sentence')).toHaveTextContent('The scope is wrong.');
    expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('cancelled');
    await waitFor(() => expect(field(p, 'state')).toHaveFocus());
  });

  it('an empty field sends nothing and says what to write', async () => {
    const { api, user } = setup();
    const p = await panel();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What is wrong?' }), '   ');
    await user.click(within(within(p).getByRole('form')).getByRole('button', { name: 'Send back' }));
    expect(within(p).getByRole('alert')).toHaveTextContent(EMPTY);
    expect(posts(api)).toHaveLength(0);
    expect(within(p).getByRole('textbox', { name: 'What is wrong?' })).toHaveFocus();
  });

  it('Cancel closes the form and gives the focus back to the first Send back', async () => {
    const { user } = setup();
    const p = await panel();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.click(within(p).getByRole('button', { name: 'Cancel' }));
    expect(within(p).queryByRole('form')).toBeNull();
    expect(within(p).getByRole('button', { name: 'Send back' })).toHaveFocus();
  });

  it('works with the keyboard alone', async () => {
    const { api, user } = setup({ state: 'changed', mayApprove: false });
    const p = await panel();
    within(p).getByRole('button', { name: 'Send back' }).focus();
    await user.keyboard('{Enter}');
    expect(within(p).getByRole('textbox', { name: 'What is wrong?' })).toHaveFocus();
    await user.keyboard('Old version.');
    await user.tab();
    expect(within(within(p).getByRole('form')).getByRole('button', { name: 'Send back' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(field(p, 'state')).toHaveTextContent('Sent back by alice'));
    expect(JSON.parse(String(posts(api)[0].body))).toEqual({ action: 'send-back', text: 'Old version.' });
  });
});

describe('REQ-12: refusals and a lost answer', () => {
  it('a refusal shows Core’s sentence as an alert, keeps the text, and moves the focus to the sentence', async () => {
    const { api, user } = setup();
    const p = await panel();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What is wrong?' }), 'My words');
    blurOnPost(api, () => ({ status: 403, body: { error: 'NOT_THE_ASSIGNEE', message: 'Only the person this approval is assigned to can answer it.' } }));
    const before = reads(api);
    await user.click(within(within(p).getByRole('form')).getByRole('button', { name: 'Send back' }));
    const alert = await within(p).findByRole('alert');
    expect(alert).toHaveTextContent('Only the person this approval is assigned to can answer it.');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(within(p).getByRole('textbox', { name: 'What is wrong?' })).toHaveValue('My words');
    // The page stays: a 403 with a sentence is a refusal, not the sign-in gate.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(reads(api)).toBe(before);
  });

  it('after a 409 the item is read again, so a changed document loses Approve', async () => {
    const { api, user } = setup({}, {}, {
      approvalAnswer: () => ({
        status: 409,
        body: { error: 'DOCUMENT_CHANGED', message: 'The document has changed since this approval was requested, so it cannot be approved. Send it back, and ask for a new approval.' },
      }),
    });
    const p = await panel();
    api.setApproval('ap1', { ...OPEN, state: 'changed', mayApprove: false });
    blurOnPost(api, () => undefined);
    const before = reads(api);
    await user.click(within(p).getByRole('button', { name: 'Approve' }));
    const alert = await within(p).findByRole('alert');
    expect(alert).toHaveTextContent('The document has changed since this approval was requested, so it cannot be approved.');
    await waitFor(() => expect(reads(api)).toBe(before + 1));
    await waitFor(() => expect(within(p).queryByRole('button', { name: 'Approve' })).toBeNull());
    expect(field(p, 'state')).toHaveTextContent(CHANGED);
    expect(within(p).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
    expect(alert).toHaveFocus();
  });

  it('a 409 that closes the approval keeps the written text in the form', async () => {
    const { api, user } = setup();
    const p = await panel();
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What is wrong?' }), 'My words');
    api.setApproval('ap1', { ...OPEN, state: 'closed', ...OTHER });
    blurOnPost(api, () => ({ status: 409, body: { error: 'APPROVAL_CLOSED', message: 'This approval is closed. Nothing was changed.' } }));
    await user.click(within(within(p).getByRole('form')).getByRole('button', { name: 'Send back' }));
    await waitFor(() => expect(field(p, 'state')).toHaveTextContent(CLOSED));
    expect(within(p).getByRole('textbox', { name: 'What is wrong?' })).toHaveValue('My words');
    expect(within(p).getByRole('alert')).toHaveTextContent('This approval is closed. Nothing was changed.');
  });

  it('a lost answer reads the item again, says so, and moves the focus to the sentence', async () => {
    const { api, user } = setup();
    const p = await panel();
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      (document.activeElement as HTMLElement | null)?.blur();
      throw new TypeError('Failed to fetch');
    });
    const before = reads(api);
    await user.click(within(p).getByRole('button', { name: 'Approve' }));
    const alert = await within(p).findByRole('alert');
    expect(alert).toHaveTextContent(LOST);
    await waitFor(() => expect(reads(api)).toBe(before + 1));
    await waitFor(() => expect(alert).toHaveFocus());
  });
});

describe('the mocked Core of REQ-08', () => {
  it('refuses in the order of its table', async () => {
    const api = mockApi({ workItems: [item()], details: { ap1: { approval: { ...OPEN, state: 'changed' } } } });
    const post = (body: unknown, id = 'ap1') =>
      fetch(`/api/work-items/${id}/approval`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': 'tok' }, body: JSON.stringify(body) });
    const blank = await post({ action: 'send-back', text: ' ' });
    expect([blank.status, (await blank.json()).message]).toEqual([400, EMPTY]);
    const none = await post({ action: 'approve' }, 'nope');
    expect([none.status, (await none.json()).error]).toEqual([404, 'NOT_AN_APPROVAL']);
    const changed = await post({ action: 'approve' });
    expect([changed.status, (await changed.json()).error]).toEqual([409, 'DOCUMENT_CHANGED']);
    const back = await post({ action: 'send-back', text: 'Old.' });
    expect(back.status).toBe(200);
    const closed = await post({ action: 'send-back', text: 'Again.' });
    expect([closed.status, (await closed.json()).error]).toEqual([409, 'APPROVAL_CLOSED']);
    expect(api.approvalRequests).toHaveLength(5);
  });
});

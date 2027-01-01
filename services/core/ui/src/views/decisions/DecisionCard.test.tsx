import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Decision } from '../../platform/decisions';
import { mockApi, renderApp } from '../../testing/mockApi';
import { answered, comment, decision, MENU, mockDecisions } from './mockDecisions';

/** Decision Card REQ-04 … REQ-07, and the clauses of Work Item Modal REQ-04 that need the card, through the whole page against the mocked API. */

const UNREADABLE = "This decision's options table cannot be read, so it cannot be answered here.";
const HINT = 'Say what is unclear first, if you can.';

function setup(seed: Decision | Decision[], options: Parameters<typeof mockDecisions>[2] = {}) {
  const list = Array.isArray(seed) ? seed : [seed];
  const api = mockApi();
  const core = mockDecisions(api, list, options);
  const user = renderApp(`#/decisions?item=${list[0].id}`);
  return { api, core, user };
}

const card = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="decision-card"]');
    expect(el?.querySelector('[data-field="outcome"]')).toBeInstanceOf(HTMLElement);
    return el!;
  });
const outcome = () => screen.getByRole('region', { name: 'Outcome' });
const controls = () => [...document.querySelectorAll<HTMLButtonElement>('[data-option]')];
const option = (n: number) => document.querySelector<HTMLButtonElement>(`[data-option="${n}"]`)!;
const BOX = /^(Your answer|Your reason for option \d+|What is unclear)$/;
const box = () => screen.queryByRole('textbox', { name: BOX });
const own = () => screen.queryByRole('button', { name: 'Submit' });
const other = () => screen.getByRole('button', { name: 'Other' });
const cancel = () => screen.queryByRole('button', { name: 'Cancel' });
type User = ReturnType<typeof setup>['user'];
/** One click on "Other", which opens the box. */
const openOther = (user: User) => user.click(other());
const group = () => screen.getByRole('group', { name: 'Answer' });
/** The element right after the box's label: the send button of the box's place. */
const afterBox = () => box()!.closest('label')!.nextElementSibling;
const OWN_HINT = 'Write your answer in the box first.';
const waitingCount = () => document.querySelector('[data-field="waiting"]')?.textContent;

describe('REQ-04: the card shows the decision', () => {
  it('shows heading, Background, Premises, table, Pick and sources in order, and no marker line', async () => {
    setup(decision('d1'));
    const el = await card();
    const text = within(el).getByRole('region', { name: 'Description' });
    await waitFor(() => expect(text.querySelector('.cm-table')).not.toBeNull());
    const shown = text.textContent!;
    const at = ['Decision 1: Which database?', 'Background', 'Premises', 'What happens', 'My pick', 'Where this comes from'].map((s) => shown.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(el.textContent).not.toContain('Question key:');
  });

  it('shows a link in the text as a real link with its label', async () => {
    setup(decision('d1', { description: `See [the load test](https://load.example.org/run/4) first.\n${MENU}` }));
    const el = await card();
    const text = within(el).getByRole('region', { name: 'Description' });
    const link = await within(text).findByRole('link', { name: 'the load test' });
    expect(link).toHaveAttribute('href', 'https://load.example.org/run/4');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveClass('cm-link');
  });

  it('puts the controls, then Other with its box, then the outcome, then the earlier comments with author and time', async () => {
    const { user } = setup(decision('d1', { comments: [comment('c1', 'bob', 'See the load test'), comment('c2', 'carol', 'Agreed')] }));
    const el = await card();
    const comments = within(el).getByRole('region', { name: 'Earlier comments' });
    await user.click(other());
    const order = [within(el).getByRole('region', { name: 'Description' }), option(1), option(4), other(), box()!, outcome(), comments];
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const shown = [...comments.querySelectorAll('[data-comment]')];
    expect(shown.map((c) => c.getAttribute('data-comment'))).toEqual(['c1', 'c2']);
    expect(shown[0]).toHaveTextContent('bob');
    expect(shown[0].querySelector('time')).toHaveAttribute('datetime', '2026-12-20T09:30:00Z');
  });

  it('opens a done decision with its outcome and no control', async () => {
    setup(decision('d1', { status: 'done', outcome: 'recorded', recordTask: { id: 't', status: 'done', statusSince: '2026-12-21T09:00:00Z' }, record: { id: 'r1', chosenOptionNumber: 2, whatHappens: 'Move to Postgres', reason: 'fits' } }));
    await card();
    expect(outcome()).toHaveTextContent('Recorded');
    expect(controls()).toHaveLength(0);
    expect(box()).toBeNull();
  });

  it('shows a decision with no description as one that cannot be answered here', async () => {
    setup(decision('d1', { description: null }));
    expect(await card()).toHaveTextContent(UNREADABLE);
    expect(controls()).toHaveLength(0);
  });

  it('is read-only text: typing in the description changes nothing', async () => {
    const { user } = setup(decision('d1'));
    const text = within(await card()).getByRole('region', { name: 'Description' });
    // The editor draws the options table after its first text, so wait for it.
    await waitFor(() => expect(text.querySelector('.cm-content table')).not.toBeNull());
    const before = text.textContent;
    await user.click(text.querySelector('.cm-content')!);
    await user.keyboard('typed');
    expect(text.textContent).toBe(before);
  });

  it('shows a script tag as characters', async () => {
    setup(decision('d1', { description: `<script>window.__card = 1</script>\n\n${MENU}` }));
    const el = await card();
    await waitFor(() => expect(el.textContent).toContain('<script>'));
    expect(el.querySelector('script')).toBeNull();
    expect((window as unknown as { __card?: number }).__card).toBeUndefined();
  });

  it('says why when the decision cannot be read, and Refresh reads it again', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    let fail = true;
    core.first((req) => (fail && req.path === '/api/decisions/d1' ? { status: 500, body: { error: 'down', message: 'Core is down.' } } : undefined));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/The decision could not be read: Core is down/)).toBeInTheDocument();
    expect(option(1)).toBeDisabled();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(option(1)).toBeEnabled());
  });
});

describe('REQ-05: the controls', () => {
  it('gives one button for each row, labelled with its number and What happens, an escaped pipe included', async () => {
    setup(decision('d1', { description: MENU.replace('Keep SQLite', 'Keep a \\| b') }));
    await card();
    expect(controls().map((c) => c.textContent)).toEqual(['1. Keep a | b', '2. Move to Postgres', '3. Drop the store', '4. Need more info']);
    expect(controls().every((c) => c.tagName === 'BUTTON')).toBe(true);
  });

  it('shows the whole text and the exact message, with no box and no control, when the table cannot be read', async () => {
    setup(decision('d1', { description: MENU.replace('| Cost |', '| Price |') }));
    const el = await card();
    expect(within(el).getByText(UNREADABLE)).toBeInTheDocument();
    expect(el.textContent).toContain('Where this comes from');
    expect(controls()).toHaveLength(0);
    expect(box()).toBeNull();
  });

  it('shows a person who is not the User Assignee whose answer it waits for, and no control', async () => {
    setup(decision('d1', { assignee_user: 'bob' }));
    await card();
    expect(outcome()).toHaveTextContent('Waiting for an answer from bob');
    expect(controls()).toHaveLength(0);
    expect(box()).toBeNull();
  });

  it.each(['answer-taken', 're-presented', 'recorded'] as const)('gives no control when the outcome is %s', async (state) => {
    setup(answered('d1', '2', 'done', { outcome: state }));
    await card();
    expect(controls()).toHaveLength(0);
  });

  it('can be answered by keyboard alone, and focus then is on the outcome', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    const add = screen.getByRole('button', { name: 'Add a reason for option 2' });
    for (let i = 0; i < 20 && document.activeElement !== add; i++) await user.tab();
    await user.keyboard('{Enter}');
    expect(box()).toHaveFocus();
    await user.keyboard('fits the budget');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Send option 2 with this reason' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2.'));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 2, reason: 'fits the budget' } }]);
    expect(outcome()).toHaveFocus();
  });
});

describe('REQ-06: one click answers', () => {
  it('sends one request at once with the text in the box, and shows the answer without a reload', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.type(box()!, 'fits the budget');
    await user.click(option(2));
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2. Waiting to be recorded'));
    expect(outcome()).toHaveTextContent('Reason: fits the budget');
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 2, reason: 'fits the budget' } }]);
  });

  it.each([1, 4])('needs no text for option %i, and sends no reason for a blank box', async (n) => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    expect(box()).toHaveAccessibleName('Your answer');
    await user.type(box()!, '  ');
    await user.click(option(n));
    await waitFor(() => expect(outcome()).toHaveTextContent(`Answer taken: option ${n}.`));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: n } }]);
  });

  it('shows the hint beside Need more info before any click, and ties it to that control only', async () => {
    setup(decision('d1'));
    await card();
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(option(4)).toHaveAccessibleDescription(`Goes back to the asker ${HINT}`);
    // Option 1 carries only what it does (Decision Status REQ-08), and not the hint.
    expect(option(1)).toHaveAccessibleDescription('Closes the decision');
  });

  it('disables every control until the answer arrives, and a double click sends one request', async () => {
    const { api, core, user } = setup(decision('d1'));
    await card();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    core.first(async (req) => {
      if (req.path.endsWith('/answer')) await held;
      return undefined;
    });
    await openOther(user);
    await user.dblClick(option(2));
    expect(controls().map((c) => c.disabled)).toEqual([true, true, true, true]);
    expect(other()).toBeDisabled();
    expect(box()).toHaveAttribute('readonly');
    expect(core.answers).toEqual([]);
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    release();
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2.'));
    expect(core.answers).toHaveLength(1);
    expect(api.requests.filter((r) => r.path.endsWith('/answer'))).toHaveLength(1);
  });

  it('after a failure shows the reason, keeps the text, reads the decision again, and returns the controls with focus on the one pressed', async () => {
    const { api, core, user } = setup(decision('d1'));
    await card();
    core.first((req) => (req.path.endsWith('/answer') ? { status: 500, body: { error: 'x', message: 'The store is busy.' } } : undefined));
    const reads = () => api.requests.filter((r) => r.path === '/api/decisions/d1').length;
    const before = reads();
    await openOther(user);
    await user.type(box()!, 'my words');
    await user.click(option(2));
    expect(await screen.findByText(/The store is busy/)).toBeInTheDocument();
    await waitFor(() => expect(option(2)).toBeEnabled());
    expect(reads()).toBe(before + 1);
    expect(box()).toHaveValue('my words');
    expect(option(2)).toHaveFocus();
  });

  it('after a 409 because another tab answered, shows the reason, the typed text and that answer, with no control', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.type(box()!, 'my words');
    core.change('d1', answered('d1', '1. first tab'));
    await user.click(option(2));
    expect(await screen.findByText(/An answer to this decision was already taken/)).toBeInTheDocument();
    await waitFor(() => expect(controls()).toHaveLength(0));
    expect(outcome()).toHaveTextContent('Answer taken: option 1.');
    expect(screen.getByText('The text you typed: my words')).toBeInTheDocument();
    expect(outcome()).toHaveFocus();
  });

  it('after a 409 because the decision was answered and closed meanwhile, shows the answer and no control', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    core.change('d1', answered('d1', '1. first tab', 'done', { status: 'done' }));
    await user.click(option(2));
    // Core looks at the record task before it looks at whether the decision is closed.
    expect(await screen.findByText(/An answer to this decision was already taken/)).toBeInTheDocument();
    await waitFor(() => expect(controls()).toHaveLength(0));
    expect(outcome()).toHaveTextContent('Answer taken: option 1.');
  });

  it('leaves the page in place, with the message, when the decision was reassigned and Core answers 403', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    core.change('d1', { assignee_user: 'bob' });
    await user.click(option(2));
    expect(await screen.findByText(/Only bob can answer this decision/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(outcome()).toHaveTextContent('Waiting for an answer from bob'));
    expect(controls()).toHaveLength(0);
  });

  it('when no reply arrives, says so and shows what Core holds, which may be the answer', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    core.first((req) => {
      if (!req.path.endsWith('/answer')) return undefined;
      core.change('d1', answered('d1', '2'));
      throw new TypeError('Failed to fetch');
    });
    expect(waitingCount()).toBe('1');
    await user.click(option(2));
    expect(await screen.findByText(/No reply arrived/)).toBeInTheDocument();
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2.'));
    await waitFor(() => expect(waitingCount()).toBe('0'));
  });

  it('keeps the typed text when the decision and the item cannot be read again either', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.type(box()!, 'my words');
    core.first((req) => (/d1/.test(req.path) ? { status: 503, body: { error: 'down', message: 'Core is down.' } } : undefined));
    await user.click(option(2));
    expect(await screen.findByText(/The decision could not be read/)).toBeInTheDocument();
    expect(box()).toHaveValue('my words');
    expect(option(2)).toBeDisabled();
  });
});

describe('REQ-07: what became of the answer', () => {
  it.each(['ready', 'assigned', 'in-progress'])('says Waiting to be recorded, with the status and how long, while the record task is %s', async (status) => {
    setup(answered('d1', '2. fits', status));
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: option 2. Waiting to be recorded');
    expect(outcome()).toHaveTextContent(`Record task: ${status}, for 3 hours`);
    expect(outcome().textContent).not.toContain('Recorded');
    expect(within(outcome()).queryByRole('link')).toBeNull();
  });

  it.each(['needs-clarification', 'failed', 'cancelled', 'waiting-on-dependency', 'in-review'])('says Recording has stopped, and links the record task, when it is %s', async (status) => {
    setup(answered('d1', '2. fits', status));
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: option 2. Recording has stopped');
    expect(outcome()).toHaveTextContent('Your answer is kept');
    expect(outcome()).toHaveTextContent(`Record task: ${status}, for 3 hours`);
    expect(within(outcome()).getByRole('link', { name: 'Open the record task' })).toHaveAttribute('href', '#/decisions?item=d1-task');
    expect(outcome().textContent).not.toContain('Recorded');
  });

  it('says that no record was written when the record task is done, and that the question comes again only for Need more info', async () => {
    setup([answered('d1', '2', 'done'), answered('d2', '4. unclear', 'done')]);
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: option 2. No decision record was written.');
    expect(outcome()).not.toHaveTextContent('will put the decision again');
    expect(outcome().textContent).not.toContain('Recorded');
    act(() => void (window.location.hash = '#/decisions?item=d2'));
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 4. No decision record was written.'));
    expect(outcome()).toHaveTextContent('Whoever asked will put the decision again.');
  });

  it.each(['2', '2. fits', 'option 2', '2) fits'])('shows option 2 for the body %j', async (body) => {
    setup(answered('d1', body));
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: option 2.');
    expect(outcome()).toHaveTextContent('Option 2: Move to Postgres');
  });

  it.each(['looks fine to me', '9'])('says no option named for the body %j, shows it whole, and treats it as Need more info', async (body) => {
    setup(answered('d1', body, 'done'));
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: no option named. No decision record was written.');
    expect(outcome()).toHaveTextContent('Whoever asked will put the decision again.');
    expect(within(outcome()).getByText(body)).toBeInTheDocument();
  });

  it('says that the record task started without an answer, with its status and a link', async () => {
    setup(answered('d1', '', 'in-progress', { answer: null, comments: [] }));
    await card();
    expect(outcome()).toHaveTextContent('The record task has started without an answer');
    expect(outcome()).toHaveTextContent('Record task: in-progress');
    expect(within(outcome()).getByRole('link', { name: 'Open the record task' })).toBeInTheDocument();
  });

  it('shows a record with its id, option and reason, and the answer with its author and time', async () => {
    setup(answered('d1', '2. fits', 'done', { status: 'done', outcome: 'recorded', record: { id: 'rec-7', chosenOptionNumber: 2, whatHappens: 'Move to Postgres', reason: 'recorded reason' } }));
    await card();
    expect(outcome().querySelector('[data-field="outcome"]')).toHaveTextContent(/^Recorded$/);
    const record = outcome().querySelector('[data-field="record"]');
    for (const part of ['rec-7', 'Option 2: Move to Postgres', 'recorded reason']) expect(record).toHaveTextContent(part);
    const answer = outcome().querySelector<HTMLElement>('[data-field="answer"]')!;
    for (const part of ['Option 2', 'alice', 'Reason: fits']) expect(answer).toHaveTextContent(part);
    expect(answer.querySelector('time')).toHaveAttribute('datetime', '2026-12-21T09:30:00Z');
  });

  it('links a re-presented decision to the newer one, whose card replaces it; closing then returns focus to the row that opened the first', async () => {
    const api = mockApi();
    mockDecisions(api, [answered('d1', '4', 'done', { outcome: 're-presented', rePresentedBy: 'd2' }), decision('d2')]);
    const user = renderApp('#/decisions');
    const row = await screen.findByRole('link', { name: /Question d1/ });
    // A browser refuses focus inside an inert region; jsdom does not.
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, o?: FocusOptions) {
      if (this.closest('[inert]') === null) focus.call(this, o);
    });
    try {
      await user.click(row);
      await card();
      expect(outcome()).toHaveTextContent('Re-presented');
      await user.click(within(outcome()).getByRole('link', { name: 'Open the newer decision' }));
      await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Question d2'));
      expect(window.location.hash).toBe('#/decisions?item=d2');
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
      await user.click(screen.getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByRole('link', { name: /Question d1/ })).toHaveFocus();
    } finally {
      spy.mockRestore();
    }
  });

  it('says Closed without an answer for a closed decision that has none', async () => {
    setup(decision('d1', { status: 'cancelled' }));
    await card();
    expect(outcome()).toHaveTextContent('Closed without an answer.');
    expect(controls()).toHaveLength(0);
  });

  it('names who relayed an answer given in chat', async () => {
    setup(answered('d1', '2. fits', 'ready', { answer: { body: '2. fits', author: 'alice', createdAt: '2026-12-21T09:30:00Z', relayedBy: 'manager' } }));
    await card();
    expect(outcome()).toHaveTextContent('Answered in chat, relayed by manager');
  });

  it('Refresh reads the decision again and shows its new state', async () => {
    const { core, user } = setup(answered('d1', '2. fits'));
    await card();
    core.change('d1', { outcome: 'recorded', status: 'done', record: { id: 'rec-7', chosenOptionNumber: 2, whatHappens: 'Move to Postgres', reason: 'fits' } });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(outcome().querySelector('[data-field="outcome"]')).toHaveTextContent(/^Recorded$/));
  });
});

describe('Work Item Modal REQ-04, with the card', () => {
  const form = () => screen.queryByRole('form', { name: 'Add a comment' });

  it('shows an open decision with the card and no comment form', async () => {
    setup(decision('d1'));
    await card();
    expect(controls()).toHaveLength(4);
    expect(form()).toBeNull();
  });

  it('shows a closed decision whose record task is past proposed with the card and the form, and the card reads again after a comment', async () => {
    const { user } = setup(answered('d1', '2', 'done', { status: 'done' }));
    const el = await card();
    expect(form()).not.toBeNull();
    await user.type(within(form()!).getByRole('textbox'), 'a late note');
    await user.click(within(form()!).getByRole('button', { name: /comment/i }));
    await waitFor(() => expect(within(el).getByRole('region', { name: 'Earlier comments' })).toHaveTextContent('a late note'));
  });

  it('shows a closed decision whose record task is still proposed with the card and no form; Refresh shows the form once that task moves on', async () => {
    const { core, user } = setup(decision('d1', { status: 'cancelled' }));
    await card();
    expect(form()).toBeNull();
    core.change('d1', { recordTask: { id: 't', status: 'cancelled', statusSince: '2026-12-22T09:00:00Z' } });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(form()).not.toBeNull());
  });
});

describe('REQ-13: the number of the decision', () => {
  it('shows "Decision N" above the description', async () => {
    setup(decision('d1', { decisionNumber: 42 }));
    const el = await card();
    const number = el.querySelector('[data-field="decision-number"]')!;
    expect(number).toHaveTextContent(/^Decision 42$/);
    expect(number.compareDocumentPosition(within(el).getByRole('region', { name: 'Description' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no number, and no "undefined", for a decision from an older Core', async () => {
    const old = decision('d1');
    delete old.decisionNumber;
    setup(old);
    const el = await card();
    expect(el.querySelector('[data-field="decision-number"]')).toBeNull();
    expect(el.textContent).not.toContain('undefined');
  });
});

describe("REQ-14: an answer in the person's own words", () => {
  const TEXT = 'Mark items deleted, and keep the rows';

  it('shows no box at first, and Other after the last option is no option row', async () => {
    setup(decision('d1'));
    await card();
    expect(controls()).toHaveLength(4);
    expect(box()).toBeNull();
    expect(own()).toBeNull();
    expect(other()).not.toHaveAttribute('data-option');
    expect(other()).toHaveAttribute('aria-expanded', 'false');
    expect(other()).toHaveClass(...option(1).className.split(' '));
    expect(option(4).compareDocumentPosition(other()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Write my own answer instead' })).toBeNull();
  });

  it('a click on Other sends nothing, opens the one box under it with the focus, and Submit comes right after the box', async () => {
    const { api, core, user } = setup(decision('d1'));
    await card();
    const sent = () => api.requests.filter((r) => r.path.endsWith('/answer')).length;
    await openOther(user);
    expect(sent()).toBe(0);
    expect(core.answers).toEqual([]);
    expect(other()).toHaveAttribute('aria-expanded', 'true');
    expect(box()).toHaveAccessibleName('Your answer');
    expect(box()).toHaveAttribute('rows', '3');
    expect(box()).toHaveFocus();
    expect(other().compareDocumentPosition(box()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(afterBox()!.querySelector('[data-own-answer]')).toBe(own());
    expect(own()).not.toHaveAttribute('data-option');
    expect(cancel()).toBeInTheDocument();
    expect(within(group()).getAllByRole('textbox')).toHaveLength(1);
  });

  it('a second click on Other keeps it open, keeps the text, and focuses the box', async () => {
    const { user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.keyboard('some words');
    await user.click(screen.getByRole('button', { name: 'Add a reason for option 1' }));
    await user.click(other());
    expect(box()).toHaveAccessibleName('Your answer');
    expect(box()).toHaveValue('some words');
    expect(box()).toHaveFocus();
    await user.click(other());
    expect(box()).toHaveValue('some words');
    expect(box()).toHaveFocus();
    expect(within(group()).getAllByRole('textbox')).toHaveLength(1);
  });

  it('keeps Submit disabled, with the line tied to it, while the text is blank or only whitespace', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    expect(own()).toBeDisabled();
    expect(own()).toHaveAccessibleDescription(`Closes the decision ${OWN_HINT}`);
    await user.type(box()!, '   ');
    expect(own()).toBeDisabled();
    await user.click(own()!);
    expect(core.answers).toEqual([]);
    await user.type(box()!, 'x');
    expect(own()).toBeEnabled();
    expect(screen.queryByText(OWN_HINT)).toBeNull();
  });

  it('Cancel under Other closes the box, clears the text, sends nothing, and returns the focus to Other', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.keyboard('half a thought');
    await user.click(cancel()!);
    expect(box()).toBeNull();
    expect(cancel()).toBeNull();
    expect(core.answers).toEqual([]);
    expect(other()).toHaveAttribute('aria-expanded', 'false');
    expect(other()).toHaveFocus();
    await user.click(other());
    expect(box()).toHaveValue('');
  });

  it('can be done by keyboard alone: Other, the text, Submit', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    for (let i = 0; i < 30 && document.activeElement !== other(); i++) await user.tab();
    await user.keyboard('{Enter}');
    expect(box()).toHaveFocus();
    await user.keyboard('keep the rows');
    await user.tab();
    expect(own()).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: own answer.'));
    expect(core.answers).toEqual([{ id: 'd1', body: { own: 'keep the rows' } }]);
    expect(outcome()).toHaveFocus();
  });

  it('sends one request with the text, leaves exactly one comment, and shows the own answer without its fixed start', async () => {
    const { api, core, user } = setup(decision('d1'));
    const el = await card();
    await openOther(user);
    await user.type(box()!, TEXT);
    await user.dblClick(own()!);
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: own answer. Waiting to be recorded'));
    expect(core.answers).toEqual([{ id: 'd1', body: { own: TEXT } }]);
    expect(api.requests.filter((r) => r.path.endsWith('/answer'))).toHaveLength(1);
    const comments = within(el).getByRole('region', { name: 'Earlier comments' }).querySelectorAll('[data-comment]');
    expect([...comments].map((c) => c.textContent)).toEqual([expect.stringContaining(`Own answer: ${TEXT}`)]);
    expect(outcome().querySelector('[data-field="own-answer"]')).toHaveTextContent(new RegExp(`^${TEXT}$`));
    expect(outcome()).toHaveTextContent('Record task: ready');
    expect(outcome()).toHaveFocus();
  });

  it('disables every control while the request runs, like an option', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    core.first(async (req) => {
      if (req.path.endsWith('/answer')) await held;
      return undefined;
    });
    await openOther(user);
    await user.type(box()!, TEXT);
    await user.click(own()!);
    expect(controls().map((c) => c.disabled)).toEqual([true, true, true, true]);
    expect(own()).toBeDisabled();
    expect(cancel()).toBeDisabled();
    expect(other()).toBeDisabled();
    expect(box()).toHaveAttribute('readonly');
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    release();
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: own answer.'));
  });

  it('after a refusal shows the reason, keeps the text, and returns focus to the button', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.type(box()!, ' need  MORE info ');
    await user.click(own()!);
    expect(await screen.findByText(/Choose the Need more info option instead/)).toBeInTheDocument();
    expect(core.answers).toEqual([{ id: 'd1', body: { own: ' need  MORE info ' } }]);
    await waitFor(() => expect(own()).toBeEnabled());
    expect(own()).toHaveFocus();
    expect(box()).toHaveValue(' need  MORE info ');
    expect(other()).toHaveAttribute('aria-expanded', 'true');
    expect(controls()).toHaveLength(4);
  });

  it('shows an own answer that starts with a number as an own answer, never as that option, and does not say it comes again', async () => {
    setup(answered('d1', 'Own answer: 2 containers at most', 'done'));
    await card();
    expect(outcome()).toHaveTextContent('Answer taken: own answer. No decision record was written.');
    expect(outcome()).not.toHaveTextContent('option 2');
    expect(outcome()).not.toHaveTextContent('Option 2');
    expect(outcome()).not.toHaveTextContent('will put the decision again');
    expect(outcome().querySelector('[data-field="own-answer"]')).toHaveTextContent(/^2 containers at most$/);
  });

  it("shows the record's added option, number and text, once the record exists", async () => {
    setup(
      answered('d1', `Own answer: ${TEXT}`, 'done', {
        status: 'done',
        outcome: 'recorded',
        record: { id: 'rec-9', chosenOptionNumber: 5, whatHappens: TEXT, reason: 'no reason given' },
      }),
    );
    await card();
    expect(outcome().querySelector('[data-field="record"]')).toHaveTextContent(`Option 5: ${TEXT}`);
    expect(outcome().querySelector('[data-field="answer"]')).toHaveTextContent(TEXT);
  });

  it("keeps the line break of a recorded own answer of two lines, and lets its long word break", async () => {
    const long = 'x'.repeat(120);
    const twoLines = `Mark items deleted\nkeep ${long} rows`;
    setup(
      answered('d1', `Own answer: ${twoLines}`, 'done', {
        status: 'done',
        outcome: 'recorded',
        record: { id: 'rec-9', chosenOptionNumber: 5, whatHappens: twoLines, reason: 'no reason given' },
      }),
    );
    await card();
    const option = outcome().querySelector('[data-field="record"] > p')!;
    expect(option.textContent).toBe(`Option 5: ${twoLines}`);
    expect(option).toHaveClass('whitespace-pre-wrap', 'break-words');
  });
});

describe('REQ-06: the box beside its send button', () => {
  const add = (n: number) => screen.getByRole('button', { name: `Add a reason for option ${n}` });
  const send2 = () => screen.queryByRole('button', { name: 'Send option 2 with this reason' });
  const LINE = 'One click on an option sends it.';
  const WITH_TEXT = `${LINE} The text you typed goes with it as your reason.`;

  it('(a) opens with no box, and Other after the last option opens it with Submit right after it', async () => {
    const { user } = setup(decision('d1'));
    await card();
    expect(box()).toBeNull();
    await openOther(user);
    expect(box()).toHaveAccessibleName('Your answer');
    expect(box()).toHaveAttribute('rows', '3');
    expect(afterBox()!.firstElementChild).toBe(own());
    expect(own()).toHaveAttribute('data-own-answer');
  });

  it('(b) Add a reason moves the box under option 2 with its text and the focus, and its button sends option 2 once', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await openOther(user);
    await user.type(box()!, 'fits the budget');
    await user.click(add(2));
    expect(core.answers).toEqual([]);
    expect(box()).toHaveAccessibleName('Your reason for option 2');
    expect(box()).toHaveValue('fits the budget');
    expect(box()).toHaveFocus();
    expect(option(2).closest('li')).toContainElement(box());
    expect(afterBox()!.firstElementChild).toBe(send2());
    expect(cancel()).toBeInTheDocument();
    expect(send2()).not.toHaveAttribute('data-option');
    expect(screen.queryByRole('button', { name: 'Add a reason for option 2' })).toBeNull();
    expect(add(1)).toBeInTheDocument();
    expect(own()).toBeNull();
    expect(other()).toHaveAttribute('aria-expanded', 'false');
    await user.dblClick(send2()!);
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2. Waiting to be recorded'));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 2, reason: 'fits the budget' } }]);
  });

  it('(c) sends option 2 with no reason when the box under it is empty', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(add(2));
    expect(send2()).toBeEnabled();
    await user.click(send2()!);
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2.'));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 2 } }]);
  });

  it('(d) Say what is unclear gives the box and the button of Need more info', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    expect(box()).toHaveAccessibleName('What is unclear');
    expect(box()).toHaveFocus();
    expect(option(4).closest('li')).toContainElement(box());
    const send = screen.getByRole('button', { name: 'Send Need more info with this text' });
    expect(afterBox()!.firstElementChild).toBe(send);
    expect(screen.queryByRole('button', { name: 'Say what is unclear' })).toBeNull();
    expect(option(4)).toHaveAccessibleDescription(`Goes back to the asker ${HINT}`);
    await user.keyboard('which store?');
    await user.click(send);
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 4.'));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 4, reason: 'which store?' } }]);
  });

  it('(e) Other moves the box back under it with its text and the focus, and Submit sends it', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(add(2));
    await user.keyboard('my words');
    await user.click(other());
    expect(box()).toHaveAccessibleName('Your answer');
    expect(box()).toHaveValue('my words');
    expect(box()).toHaveFocus();
    expect(afterBox()!.firstElementChild).toBe(own());
    expect(own()).toBeEnabled();
    expect(add(2)).toBeInTheDocument();
    await user.click(own()!);
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: own answer.'));
    expect(core.answers).toEqual([{ id: 'd1', body: { own: 'my words' } }]);
  });

  it('(e2) Cancel under an option closes the box, clears the text, sends nothing, and returns the focus to that option\'s button', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(add(2));
    await user.keyboard('my words');
    await user.click(cancel()!);
    expect(box()).toBeNull();
    expect(cancel()).toBeNull();
    expect(core.answers).toEqual([]);
    expect(add(2)).toHaveFocus();
    await user.click(add(3));
    expect(box()).toHaveValue('');
    await user.click(cancel()!);
    expect(add(3)).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    await user.keyboard('x');
    await user.click(cancel()!);
    expect(screen.getByRole('button', { name: 'Say what is unclear' })).toHaveFocus();
  });

  it('(f) holds at most one text box in every place', async () => {
    const { user } = setup(decision('d1'));
    await card();
    const count = () => within(group()).queryAllByRole('textbox').length;
    expect(count()).toBe(0);
    for (const n of [1, 2, 3]) {
      await user.click(add(n));
      expect(count()).toBe(1);
    }
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    expect(count()).toBe(1);
    await user.click(other());
    expect(count()).toBe(1);
  });

  it('(g) after a refusal keeps the box under option 2 with its text, and returns focus to the button pressed', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    core.first((req) => (req.path.endsWith('/answer') ? { status: 500, body: { error: 'x', message: 'The store is busy.' } } : undefined));
    await user.click(add(2));
    await user.keyboard('my words');
    await user.click(send2()!);
    expect(await screen.findByText(/The store is busy/)).toBeInTheDocument();
    await waitFor(() => expect(send2()).toBeEnabled());
    expect(box()).toHaveAccessibleName('Your reason for option 2');
    expect(box()).toHaveValue('my words');
    expect(send2()).toHaveFocus();
  });

  it('(h) the line above the options changes with the text', async () => {
    const { user } = setup(decision('d1'));
    await card();
    const line = () => within(group()).getByText(/^One click on an option sends it\./);
    expect(line().textContent).toBe(LINE);
    await openOther(user);
    await user.type(box()!, '  ');
    expect(line().textContent).toBe(LINE);
    await user.type(box()!, 'x');
    expect(line().textContent).toBe(WITH_TEXT);
    await user.clear(box()!);
    expect(line().textContent).toBe(LINE);
  });

  it('(i) a read without the option that holds the box moves a box with text to Other, with its text and its focus', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    await user.keyboard('which store?');
    expect(box()).toHaveFocus();
    core.change('d1', { description: decision('d1').description!.replace('| 3 | Drop the store | none | rework |\n| 4 |', '| 3 |') });
    // A click that does not move the focus, so that the box still holds it when the read arrives.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(controls()).toHaveLength(3));
    expect(box()).toHaveAccessibleName('Your answer');
    expect(box()).toHaveValue('which store?');
    expect(box()).toHaveFocus();
    expect(other()).toHaveAttribute('aria-expanded', 'true');
    expect(afterBox()!.firstElementChild).toBe(own());
    expect(core.answers).toEqual([]);
  });

  it('(j) a read without the option that holds the box closes a box with only spaces', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    await user.keyboard('   ');
    core.change('d1', { description: decision('d1').description!.replace('| 3 | Drop the store | none | rework |\n| 4 |', '| 3 |') });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(controls()).toHaveLength(3));
    expect(box()).toBeNull();
    expect(other()).toHaveAttribute('aria-expanded', 'false');
  });

  it('disables the new buttons while a request runs, and the box is read-only', async () => {
    const { core, user } = setup(decision('d1'));
    await card();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    core.first(async (req) => {
      if (req.path.endsWith('/answer')) await held;
      return undefined;
    });
    await user.click(add(2));
    await user.click(send2()!);
    expect(send2()).toBeDisabled();
    expect(other()).toBeDisabled();
    expect(cancel()).toBeDisabled();
    expect(add(1)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Say what is unclear' })).toBeDisabled();
    expect(controls().map((c) => c.disabled)).toEqual([true, true, true, true]);
    expect(box()).toHaveAttribute('readonly');
    release();
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2.'));
    expect(core.answers).toHaveLength(1);
  });
});

describe('Decision Status REQ-08: each answer says what it does before the click', () => {
  const effect = (el: Element) => el.nextElementSibling;

  it('puts "Closes the decision" under each unmarked option and under Other, and "Goes back to the asker" under a marked one and Need more info', async () => {
    setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    expect(option(1)).toHaveAccessibleDescription('Closes the decision');
    expect(option(2)).toHaveAccessibleDescription('Closes the decision');
    expect(option(3)).toHaveAccessibleDescription('Goes back to the asker');
    expect(option(4)).toHaveAccessibleDescription(`Goes back to the asker ${HINT}`);
    expect(other()).toHaveAccessibleDescription('Closes the decision');
    // The words sit under the button, shown and not inside it.
    for (const n of [1, 2, 3, 4]) expect(effect(option(n))).toHaveTextContent(n >= 3 ? 'Goes back to the asker' : 'Closes the decision');
    expect(effect(other())).toHaveTextContent('Closes the decision');
  });

  it('keeps the words out of the buttons, so that their names do not change', async () => {
    setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    expect(option(1)).toHaveAccessibleName('1. Keep SQLite');
    expect(option(3)).toHaveAccessibleName('3. Drop the store');
    expect(option(4)).toHaveAccessibleName('4. Need more info');
    expect(other()).toHaveAccessibleName('Other');
    for (const n of [1, 2, 3, 4]) expect(option(n).textContent).not.toMatch(/Closes|Goes back/);
  });

  it('marks only Need more info when the asker gave no marks', async () => {
    setup(decision('d1'));
    await card();
    expect(option(3)).toHaveAccessibleDescription('Closes the decision');
    expect(option(4)).toHaveAccessibleDescription(`Goes back to the asker ${HINT}`);
  });

  it('shows the words of its option under the send button of the box', async () => {
    const { user } = setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    await user.click(screen.getByRole('button', { name: 'Add a reason for option 2' }));
    const send2 = screen.getByRole('button', { name: 'Send option 2 with this reason' });
    expect(send2).toHaveAccessibleDescription('Closes the decision');
    await user.click(screen.getByRole('button', { name: 'Add a reason for option 3' }));
    const send3 = screen.getByRole('button', { name: 'Send option 3 with this reason' });
    expect(send3).toHaveAccessibleDescription('Goes back to the asker');
    expect(group()).toHaveTextContent(/Send option 3 with this reason\s*CancelGoes back to the asker/);
    await user.click(screen.getByRole('button', { name: 'Say what is unclear' }));
    expect(screen.getByRole('button', { name: 'Send Need more info with this text' })).toHaveAccessibleDescription('Goes back to the asker');
  });

  it('shows "Closes the decision" under Submit, beside the hint while the box is blank', async () => {
    const { user } = setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    await openOther(user);
    expect(own()).toHaveAccessibleDescription(`Closes the decision ${OWN_HINT}`);
    await user.type(box()!, 'use both');
    expect(own()).toHaveAccessibleDescription('Closes the decision');
  });
});

describe('Decision Status REQ-09: the card after an answer that settles nothing', () => {
  const back = (id: string, patch: Partial<Decision> = {}) =>
    answered(id, '3. not yet', 'ready', { status: 'needs-clarification', outcome: 'with-the-asker', settlesNothing: [3, 4], ...patch });

  it('says With the asker after a click on a marked option, with the answer and its time, and no control', async () => {
    const { core, user } = setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    await user.click(option(3));
    await waitFor(() => expect(outcome()).toHaveTextContent('With the asker'));
    expect(core.answers).toEqual([{ id: 'd1', body: { option: 3 } }]);
    expect(outcome()).toHaveTextContent('Option 3: Drop the store');
    expect(outcome().querySelector('[data-field="answer"] time')).toHaveAttribute('datetime', '2026-12-24T10:00:00Z');
    expect(outcome()).toHaveTextContent('The asker will put the decision again.');
    expect(controls()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark done' })).toBeNull();
  });

  it('keeps an unmarked option settling: it is Answer taken', async () => {
    const { user } = setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    await user.click(option(2));
    await waitFor(() => expect(outcome()).toHaveTextContent('Answer taken: option 2. Waiting to be recorded'));
  });

  it('opens a decision that went back with the answer, its reason, and no control', async () => {
    setup(back('d1'));
    await card();
    expect(outcome().querySelector('[data-field="outcome"]')).toHaveTextContent('With the asker');
    expect(outcome()).toHaveTextContent('Reason: not yet');
    expect(outcome()).toHaveTextContent('Answered by alice');
    expect(outcome()).toHaveTextContent('The asker will put the decision again.');
    expect(outcome()).not.toHaveTextContent('has stopped');
    expect(within(outcome()).queryByRole('link', { name: 'Open the record task' })).toBeNull();
    expect(controls()).toHaveLength(0);
  });

  it.each(['ready', 'assigned', 'in-progress', 'done'])('says nothing of a stopped task while the record task is %s', async (status) => {
    setup(back('d1', { recordTask: { id: 'd1-task', status, statusSince: '2026-12-21T09:30:00Z' } }));
    await card();
    expect(outcome()).not.toHaveTextContent('The task that reads your answer has stopped');
  });

  it.each(['failed', 'cancelled', 'needs-clarification', 'waiting-on-dependency', 'in-review'])('says the task has stopped, and links it, when it is %s', async (status) => {
    setup(back('d1', { recordTask: { id: 'd1-task', status, statusSince: '2026-12-21T09:30:00Z' } }));
    await card();
    expect(outcome()).toHaveTextContent('The task that reads your answer has stopped');
    expect(within(outcome()).getByRole('link', { name: 'Open the record task' })).toHaveAttribute('href', '#/decisions?item=d1-task');
  });

  it.each(['with-the-asker', 'answer-taken', 'recorded'] as const)('links the newer decision whenever one puts this one again, here for %s', async (state) => {
    setup(back('d1', { outcome: state, rePresentedBy: 'd2' }));
    await card();
    expect(within(outcome()).getByRole('link', { name: 'Open the newer decision' })).toHaveAttribute('href', '#/decisions?item=d2');
  });

  it('shows no link to a newer decision while none puts this one again', async () => {
    setup(back('d1'));
    await card();
    expect(within(outcome()).queryByRole('link', { name: 'Open the newer decision' })).toBeNull();
  });
});

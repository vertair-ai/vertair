import { screen, waitFor, within } from '@testing-library/react';
import type { Decision } from '../../platform/decisions';
import { mockApi, renderApp } from '../../testing/mockApi';
import { canMarkDone } from './MarkDone';
import { answered, decision, mockDecisions } from './mockDecisions';

/** REQ-06 of the affects brief, the interface's part: who sees "Mark done", and what the card does with a close. */

const RECORD = { id: 'r1', chosenOptionNumber: 2, whatHappens: 'Move to Postgres', reason: 'fits' };

function setup(seed: Decision) {
  const api = mockApi();
  const core = mockDecisions(api, [seed]);
  const user = renderApp(`#/decisions?item=${seed.id}`);
  return { api, core, user };
}

const card = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="decision-card"]');
    expect(el?.querySelector('[data-field="outcome"]')).toBeInstanceOf(HTMLElement);
    return el!;
  });
const outcome = () => screen.getByRole('region', { name: 'Outcome' });
/** The list behind the modal shows the same controls, so the queries stay inside the card. */
const inCard = () => within(document.querySelector<HTMLElement>('[data-slot="decision-card"]')!);
const markDone = () => inCard().queryByRole('button', { name: 'Mark done' });

describe('canMarkDone: the one reading that the card and the list share', () => {
  const absent: [string, Decision, string?, boolean?][] = [
    ['an open outcome', decision('o')],
    ['Need more info', answered('n', '4')],
    ['Need more info with a reason', answered('n', '4. What does it cost?')],
    ['an answer that names no option', answered('x', 'Whatever is cheaper')],
    ['another person', answered('b', '2'), 'bob'],
    ['a closed decision', answered('c', '2', 'done', { status: 'done' }), 'alice', true],
    // Decision Status REQ-09: a decision that went back, before every other rule, a record or a newer decision included.
    ['a decision with the asker', answered('w', '3', 'ready', { status: 'needs-clarification', outcome: 'with-the-asker', settlesNothing: [3, 4] })],
    ['a decision with the asker that has a record', answered('w', '2', 'done', { outcome: 'with-the-asker', record: RECORD })],
    ['a decision with the asker that is put again', answered('w', '2', 'done', { outcome: 'with-the-asker', rePresentedBy: 'x' })],
    ['a decision with the asker and an own answer', answered('w', 'Own answer: later', 'ready', { outcome: 'with-the-asker' })],
  ];
  it.each(absent)('withholds the control for %s', (_, d, user = 'alice', closed = false) => expect(canMarkDone(d, user, closed)).toBe(false));

  const present: [string, Decision][] = [
    ['option 2', answered('p', '2. It fits the budget.')],
    ['an own answer', answered('p', 'Own answer: Postgres, but only after the audit')],
    ['a recorded decision that is still open', answered('p', '2', 'done', { outcome: 'recorded', record: RECORD })],
    ['a re-presented one', answered('p', '4', 'done', { outcome: 're-presented', rePresentedBy: 'newer' })],
    ['option 2 after the record task ended without a record', answered('p', '2', 'done')],
  ];
  it.each(present)('offers the control for %s', (_, d) => expect(canMarkDone(d, 'alice', false)).toBe(true));
});

describe('REQ-06: the card offers "Mark done"', () => {
  it.each([
    ['an open outcome', decision('d1')],
    ['Need more info', answered('d1', '4')],
    ['an answer that names no option', answered('d1', 'maybe later')],
    ['another person', answered('d1', '2', 'ready', { assignee_user: 'bob' })],
    ['a closed decision', answered('d1', '2', 'done', { status: 'done' })],
  ])('is absent for %s', async (_, seed) => {
    setup(seed);
    await card();
    expect(markDone()).toBeNull();
  });

  it.each([
    ['option 2', answered('d1', '2')],
    ['an own answer', answered('d1', 'Own answer: later')],
    ['a recorded decision that is still open', answered('d1', '2', 'done', { outcome: 'recorded', record: RECORD })],
    ['a re-presented one', answered('d1', '4', 'done', { outcome: 're-presented', rePresentedBy: 'd2' })],
  ])('is present for %s', async (_, seed) => {
    setup(seed);
    await card();
    expect(await inCard().findByRole('button', { name: 'Mark done' })).toBeEnabled();
  });

  it('closes at once with an empty object, keeps "Answer taken", says the decision is closed, and the control goes', async () => {
    const { core, user } = setup(answered('d1', '2'));
    await card();
    await user.click(await inCard().findByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(outcome()).toHaveTextContent('This decision is closed.'));
    expect(core.closes).toEqual([{ id: 'd1', body: {} }]);
    expect(outcome()).toHaveTextContent('Answer taken: option 2.');
    expect(markDone()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stays for option 2 after the record task ended without a record, and the close then succeeds', async () => {
    const { core, user } = setup(answered('d1', '2', 'done'));
    await card();
    expect(outcome()).toHaveTextContent('No decision record was written.');
    await user.click(await inCard().findByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(outcome()).toHaveTextContent('This decision is closed.'));
    expect(core.closes).toHaveLength(1);
    expect(outcome()).toHaveTextContent('Answer taken: option 2. No decision record was written.');
  });

  it('is disabled while the write runs, and then reads the decision, the item and the list again', async () => {
    const { api, core, user } = setup(answered('d1', '2'));
    await card();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    core.first(async (req) => {
      if (req.path.endsWith('/done')) await held;
      return undefined;
    });
    const control = await inCard().findByRole('button', { name: 'Mark done' });
    await user.click(control);
    await waitFor(() => expect(control).toBeDisabled());
    await user.click(control);
    const before = api.requests.length;
    release();
    await waitFor(() => expect(outcome()).toHaveTextContent('This decision is closed.'));
    expect(core.closes).toHaveLength(1);
    await waitFor(() => {
      const paths = api.requests.slice(before).map((r) => `${r.method} ${r.path.split('?')[0]}`);
      for (const p of ['GET /api/decisions/d1', 'GET /api/work-items/d1', 'GET /api/decisions']) expect(paths).toContain(p);
    });
  });

  it("shows Core's refusal beside the control, and the decision stays open", async () => {
    const { core, user } = setup(answered('d1', '2'));
    await card();
    core.first((req) => (req.path.endsWith('/done') ? { status: 409, body: { error: 'GATE', message: 'The project write gate is closed.' } } : undefined));
    await user.click(await inCard().findByRole('button', { name: 'Mark done' }));
    const slot = document.querySelector<HTMLElement>('[data-slot="decision-card"] [data-slot="mark-done"]')!;
    expect(await within(slot).findByRole('alert')).toHaveTextContent('The project write gate is closed.');
    expect(markDone()).toBeEnabled();
    expect(outcome()).not.toHaveTextContent('This decision is closed.');
  });

  it('says so when no reply arrives', async () => {
    const { core, user } = setup(answered('d1', '2'));
    await card();
    core.first((req) => {
      if (req.path.endsWith('/done')) throw new TypeError('Failed to fetch');
      return undefined;
    });
    await user.click(await inCard().findByRole('button', { name: 'Mark done' }));
    expect(await screen.findByText(/No reply arrived, so the decision may not have been closed/)).toBeInTheDocument();
  });

  it.each([
    ['a refusal', () => ({ status: 409, body: { error: 'GATE', message: 'The project write gate is closed.' } })],
    ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on "Mark done" again, although a browser takes it from a disabled button', async (_, answer) => {
    const { core, user } = setup(answered('d1', '2'));
    await card();
    core.first((req) => {
      if (!req.path.endsWith('/done')) return undefined;
      // jsdom leaves the focus on a disabled button; a browser does not.
      (document.activeElement as HTMLElement).blur();
      return answer();
    });
    await user.click(await inCard().findByRole('button', { name: 'Mark done' }));
    const slot = document.querySelector<HTMLElement>('[data-slot="decision-card"] [data-slot="mark-done"]')!;
    await within(slot).findByRole('alert');
    await waitFor(() => expect(markDone()).toHaveFocus());
  });

  it('a person who moved to another control while "Mark done" ran keeps the focus there', async () => {
    const { core, user } = setup(answered('d1', '2'));
    const other = () => screen.getByRole('dialog').querySelector<HTMLElement>('button:not([disabled])')!;
    await card();
    core.first((req) => {
      if (!req.path.endsWith('/done')) return undefined;
      other().focus();
      return { status: 409, body: { error: 'GATE', message: 'The project write gate is closed.' } };
    });
    const control = await inCard().findByRole('button', { name: 'Mark done' });
    expect(other()).not.toBe(control);
    await user.click(control);
    const slot = document.querySelector<HTMLElement>('[data-slot="decision-card"] [data-slot="mark-done"]')!;
    await within(slot).findByRole('alert');
    await waitFor(() => expect(markDone()).toBeEnabled());
    expect(other()).toHaveFocus();
  });
});

describe('Decision Status REQ-09: no "Mark done" for a decision that went back', () => {
  it('withdraws the control once a marked option is sent', async () => {
    const { user } = setup(decision('d1', { settlesNothing: [3, 4] }));
    await card();
    await user.click(document.querySelector<HTMLButtonElement>('[data-option="3"]')!);
    await waitFor(() => expect(outcome()).toHaveTextContent('With the asker'));
    expect(markDone()).toBeNull();
  });

  it("the mock refuses its close as Core does, with 409 WITH_THE_ASKER", async () => {
    const api = mockApi();
    const core = mockDecisions(api, [answered('w1', '3', 'ready', { status: 'needs-clarification', outcome: 'with-the-asker', settlesNothing: [3, 4] })]);
    const res = await fetch('/api/decisions/w1/done', { method: 'POST', headers: { 'X-CSRFToken': 't', 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'WITH_THE_ASKER', message: 'This decision went back to the asker, so it cannot be marked done.' });
    expect(core.closes).toEqual([{ id: 'w1', body: {} }]);
  });
});

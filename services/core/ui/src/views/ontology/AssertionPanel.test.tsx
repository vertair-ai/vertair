import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { ApiError } from '../../platform/api';
import type { Assertion } from '../../platform/semantics';
import { AssertionPanel } from './AssertionPanel';

/** The keyboard focus in the assertion panel after a request (build brief 12, X35), against mocked assertion calls. */

const calls = vi.hoisted(() => ({
  readAssertionsAbout: vi.fn(),
  promoteAssertion: vi.fn(),
  rejectAssertion: vi.fn(),
  enterAssertion: vi.fn(),
}));
vi.mock('../../platform/semantics', async (actual) => ({ ...(await actual<typeof import('../../platform/semantics')>()), ...calls }));

const IRI = 'urn:vertair:test:node';
const assertion = (id: number, patch: Partial<Assertion> = {}): Assertion => ({
  id,
  iri: `urn:vertair:assertion:${id}`,
  text: `Assertion text ${id}`,
  about: [IRI],
  evidence: [],
  origin: { kind: 'entered', actor: 'alice' },
  state: 'open',
  createdAt: '2026-12-30T09:00:00Z',
  history: [],
  ...patch,
});
const refusal = () => new ApiError(409, { error: 'not-open', message: 'The assertion is no longer open.' });

let records: Assertion[];
/** jsdom leaves the focus on a button that becomes disabled; a browser does not. Each request blurs it while it runs. */
const blur = () => (document.activeElement as HTMLElement | null)?.blur();

beforeEach(() => {
  records = [assertion(1)];
  calls.readAssertionsAbout.mockImplementation(async () => records.map((a) => ({ ...a })));
  calls.promoteAssertion.mockImplementation(async (id: number) => {
    blur();
    records = records.map((a) => (a.id === id ? { ...a, state: 'promoted' } : a));
    return records.find((a) => a.id === id)!;
  });
  calls.rejectAssertion.mockImplementation(async (id: number) => {
    blur();
    records = records.map((a) => (a.id === id ? { ...a, state: 'rejected' } : a));
    return records.find((a) => a.id === id)!;
  });
  calls.enterAssertion.mockImplementation(async () => {
    blur();
    const made = assertion(records.length + 1);
    records = [...records, made];
    return made;
  });
});

afterEach(() => vi.clearAllMocks());

async function setup() {
  const user = userEvent.setup();
  render(<AssertionPanel iri={IRI} documents={[]} sources={[]} onChanged={() => Promise.resolve()} />);
  const item = await screen.findByRole('listitem', { name: 'Assertion 1' });
  return { user, item };
}

const item = () => screen.getByRole('listitem', { name: 'Assertion 1' });
const button = (name: string) => within(item()).getByRole('button', { name });
const form = () => within(screen.getByRole('form', { name: 'Enter an assertion' }));
const enterButton = () => form().getByRole('button', { name: 'Enter assertion' });

test('the panel does not take the focus when it first shows', async () => {
  await setup();
  expect(document.activeElement).toBe(document.body);
});

test.each(['Promote', 'Reject'])('after a refused "%s" the focus is on that button again', async (name) => {
  calls[name === 'Promote' ? 'promoteAssertion' : 'rejectAssertion'].mockImplementation(async () => {
    blur();
    throw refusal();
  });
  const { user } = await setup();
  await user.click(button(name));
  expect(await within(item()).findByRole('alert')).toHaveTextContent('The assertion is no longer open. (not-open)');
  await waitFor(() => expect(button(name)).toHaveFocus());
});

test.each([
  ['Promote', 'Promoted'],
  ['Reject', 'Rejected'],
])('after a successful "%s" both buttons are gone and the focus is on the assertion', async (name, state) => {
  const { user } = await setup();
  await user.click(button(name));
  await waitFor(() => expect(item().querySelector('[data-field="state"]')).toHaveTextContent(state));
  expect(within(item()).queryByRole('button', { name: 'Promote' })).toBeNull();
  expect(within(item()).queryByRole('button', { name: 'Reject' })).toBeNull();
  expect(item()).toHaveAttribute('tabindex', '-1');
  await waitFor(() => expect(item()).toHaveFocus());
});

test('after a refused assertion the focus is on "Enter assertion" again', async () => {
  calls.enterAssertion.mockImplementation(async () => {
    blur();
    throw new ApiError(400, { error: 'bad-evidence', message: 'The evidence names no document.' });
  });
  const { user } = await setup();
  await user.type(form().getByRole('textbox', { name: 'Text' }), 'A new one');
  await user.click(enterButton());
  expect(await form().findByRole('alert')).toHaveTextContent('The evidence names no document. (bad-evidence)');
  await waitFor(() => expect(enterButton()).toHaveFocus());
});

test('after an entered assertion the focus is on "Enter assertion" again', async () => {
  const { user } = await setup();
  await user.type(form().getByRole('textbox', { name: 'Text' }), 'A new one');
  await user.click(enterButton());
  await screen.findByRole('listitem', { name: 'Assertion 2' });
  await waitFor(() => expect(enterButton()).toBeEnabled());
  await waitFor(() => expect(enterButton()).toHaveFocus());
});

test('a person who moved to another control while a request ran keeps the focus there', async () => {
  const reason = () => within(item()).getByRole('textbox', { name: 'Reason for rejecting assertion 1' });
  calls.promoteAssertion.mockImplementation(async () => {
    reason().focus();
    throw refusal();
  });
  calls.enterAssertion.mockImplementation(async () => {
    form().getByRole('textbox', { name: 'Text' }).focus();
    throw refusal();
  });
  const { user } = await setup();
  await user.click(button('Promote'));
  await within(item()).findByRole('alert');
  await waitFor(() => expect(button('Promote')).toBeEnabled());
  expect(reason()).toHaveFocus();

  await user.click(enterButton());
  await form().findByRole('alert');
  await waitFor(() => expect(enterButton()).toBeEnabled());
  expect(form().getByRole('textbox', { name: 'Text' })).toHaveFocus();
});

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StatusPanel } from './StatusPanel';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import type { DocumentStatus } from '../platform/library';

/** The keyboard focus around "Set status" (build brief 12, X35), through the document view against the mocked library API. */

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const REF = 'git/library/docs/a.md';
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const files = { [REF]: { bytes: new TextEncoder().encode('Body\n'), id: 'd1', status: status() } };

const panel = () => screen.getByRole('region', { name: 'Facts in Vertair' });
const setButton = () => within(panel()).getByRole('button', { name: 'Set status' });
const blur = () => (document.activeElement as HTMLElement | null)?.blur();

test('the panel does not take the focus when it first shows', async () => {
  await openDocument('', { files });
  expect(setButton()).not.toHaveFocus();
  expect(within(panel()).getByRole('button', { name: 'History' })).not.toHaveFocus();
});

test('after a refusal the focus is on "Set status" again, although a browser takes it from a disabled button', async () => {
  const { user, api } = await openDocument('', { files });
  api.on((req) => {
    // jsdom leaves the focus on a disabled button; a browser does not.
    if (req.method === 'POST') {
      blur();
      return { status: 400, body: { error: 'not-a-specification', message: 'A PRD has no such status.' } };
    }
    if (req.method === 'GET' && req.path.endsWith('/status')) blur();
    return undefined;
  });
  await user.click(setButton());
  expect(await within(panel()).findByRole('alert')).toHaveTextContent('A PRD has no such status.');
  await vi.waitFor(() => expect(setButton()).toBeEnabled());
  await vi.waitFor(() => expect(setButton()).toHaveFocus());
});

test('after a success the focus is on "Set status" again, also when the status read again disables it for a moment', async () => {
  const { user, api } = await openDocument('', { files });
  let posted = false;
  api.on((req) => {
    if (req.method === 'POST') {
      posted = true;
      blur();
    }
    // The view reads the status again, with the button disabled; a browser takes the focus from it once more.
    if (posted && req.method === 'GET' && req.path.endsWith('/status')) blur();
    return undefined;
  });
  await user.selectOptions(within(panel()).getByRole('combobox'), 'WIP');
  await user.click(setButton());
  await vi.waitFor(() => expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
  expect(api.statusSets).toEqual([{ id: 'd1', status: 'WIP' }]);
  await vi.waitFor(() => expect(setButton()).toHaveFocus());
});

test('a person who moved to another control while "Set status" ran keeps the focus there', async () => {
  const { user, api } = await openDocument('', { files });
  const history = () => within(panel()).getByRole('button', { name: 'History' });
  api.on((req) => {
    if (req.method === 'POST') history().focus();
    return undefined;
  });
  await user.selectOptions(within(panel()).getByRole('combobox'), 'WIP');
  await user.click(setButton());
  await vi.waitFor(() => expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
  await vi.waitFor(() => expect(setButton()).toBeEnabled());
  expect(history()).toHaveFocus();
});

describe('the section "Facts in Vertair" on its own (Facts about a Document REQ-11)', () => {
  const show = (s: DocumentStatus | null, facts: DocumentStatus | null = s) =>
    render(<StatusPanel status={s} refusal={null} busy={false} onSet={() => undefined} facts={facts} onSaveFacts={() => Promise.resolve(true)} />);
  const toggle = () => screen.getByRole('button', { name: /^Facts in Vertair: / });
  const content = () => panel().querySelector('[data-facts-content]')!;

  test('the section has the label "Facts in Vertair" and keeps the status, the choice, "Set status" and "History"', () => {
    show(status());
    expect(screen.queryByRole('region', { name: 'Document status' })).toBeNull();
    expect(within(panel()).getByText('Draft', { selector: '[data-field="status"]' })).toBeInTheDocument();
    expect(within(panel()).getByRole('combobox')).toBeInTheDocument();
    expect(setButton()).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'History' })).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'Edit facts' })).toBeInTheDocument();
  });

  test('the button shows the status, or "No status", and only below 768 pixels', () => {
    const { unmount } = show(status({ status: 'WIP' }));
    expect(toggle()).toHaveTextContent('Facts in Vertair: WIP');
    expect(toggle()).toHaveClass('md:hidden');
    unmount();
    show(status({ status: null }));
    expect(toggle()).toHaveTextContent('Facts in Vertair: No status');
  });

  test('the content starts closed below 768 pixels, is always open from 768 on, and the button opens and closes it', async () => {
    const user = userEvent.setup();
    show(status());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(toggle()).toHaveAttribute('aria-controls', content().id);
    expect(content()).toHaveClass('hidden', 'md:flex');
    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(content()).toHaveClass('flex');
    expect(content()).not.toHaveClass('hidden');
    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(content()).toHaveClass('hidden');
  });

  test('while the status is read again the facts stay, from the last status read', () => {
    show(null, status({ targetVersion: 'v11.1' }));
    expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('…');
    expect(within(panel()).getByText('v11.1')).toBeInTheDocument();
    expect(toggle()).toHaveTextContent('Facts in Vertair: Draft');
  });

  test('the history holds the status, the facts and the governing PRD, the newest first', async () => {
    const user = userEvent.setup();
    const s = {
      ...status({
        statusHistory: [{ previousStatus: 'Draft', newStatus: 'WIP', actor: 'alice', changedAt: '2027-01-01T10:00:00Z' }],
        factHistory: [
          { fact: 'documentIdentifier', previousValue: null, newValue: 'FEATURE-SAMPLE', actor: 'anna', changedAt: '2027-01-01T11:00:00Z' },
          { fact: 'targetVersion', previousValue: 'v11.0', newValue: null, actor: 'bob', changedAt: '2027-01-01T13:00:00Z' },
        ],
      }),
      governingPrdHistory: [{ previousPrd: null, newPrd: 'p1', actor: 'carl', changedAt: '2027-01-01T12:00:00Z' }],
    };
    show(s);
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    const lines = within(within(panel()).getByRole('list', { name: 'Status history' })).getAllByRole('listitem').map((l) => l.textContent);
    const time = (at: string) => new Date(at).toLocaleString();
    expect(lines).toEqual([
      `Target version: none — by bob, ${time('2027-01-01T13:00:00Z')}, previously v11.0`,
      `Governing PRD changed — by carl, ${time('2027-01-01T12:00:00Z')}`,
      `Document ID: FEATURE-SAMPLE — by anna, ${time('2027-01-01T11:00:00Z')}, previously none`,
      `WIP — by alice, ${time('2027-01-01T10:00:00Z')}, previously Draft`,
    ]);
  });

  test('a document without any change shows "No changes."', async () => {
    const user = userEvent.setup();
    show(status());
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    expect(within(panel()).getByRole('list', { name: 'Status history' })).toHaveTextContent(/^No changes\.$/);
  });

  test('a reader without the permission sees the facts without the controls, and a document without any fact shows none', () => {
    const { unmount } = render(<StatusPanel status={status({ targetVersion: 'v11.1' })} refusal={null} busy={false} onSet={() => undefined} facts={status({ targetVersion: 'v11.1' })} />);
    expect(within(panel()).getByText('v11.1')).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: 'Edit facts' })).toBeNull();
    unmount();
    render(<StatusPanel status={status()} refusal={null} busy={false} onSet={() => undefined} facts={status()} />);
    expect(panel().querySelector('dl')).toBeNull();
  });
});

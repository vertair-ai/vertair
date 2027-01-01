import { screen, within } from '@testing-library/react';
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

const panel = () => screen.getByRole('region', { name: 'Document status' });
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

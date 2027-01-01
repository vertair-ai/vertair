import { screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';

/** The keyboard focus around "Merge to main" (build brief 12, X35), through the document view against the mocked library API. */

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const panel = () => screen.getByRole('region', { name: 'Merge to main' });
const mergeButton = (repo: string) => within(panel()).getByRole('button', { name: `Merge ${repo} to main` });
const blur = () => (document.activeElement as HTMLElement | null)?.blur();
const TWO = { repos: ['library', 'notes'], files: { 'git/notes/n.md': 'Note\n' }, unmerged: { library: 1, notes: 1 } };

test('the panel does not take the focus when it first shows', async () => {
  await openDocument('Text\n', TWO);
  expect(mergeButton('library')).not.toHaveFocus();
  expect(mergeButton('notes')).not.toHaveFocus();
});

test('after a refusal the focus is on the pressed "Merge to main" again, although a browser takes it from a disabled button', async () => {
  const { user, api } = await openDocument('Text\n', { unmerged: { library: 1 } });
  api.on((req) => {
    if (req.path !== '/api/merge') return undefined;
    // jsdom leaves the focus on a disabled button; a browser does not.
    blur();
    return { status: 409, body: { error: 'git refused: the working tree is busy' } };
  });
  await user.click(mergeButton('library'));
  expect(await within(panel()).findByRole('alert')).toHaveTextContent('git refused: the working tree is busy');
  await vi.waitFor(() => expect(mergeButton('library')).toHaveFocus());
});

test('after a success the focus is on the pressed "Merge to main" again', async () => {
  const { user, api } = await openDocument('Text\n', { unmerged: { library: 1 } });
  api.on((req) => {
    if (req.path === '/api/merge') blur();
    return undefined;
  });
  await user.click(mergeButton('library'));
  expect(await within(panel()).findByRole('status')).toHaveTextContent('Merged to main.');
  await vi.waitFor(() => expect(mergeButton('library')).toHaveFocus());
});

test('with two repositories the focus goes back to the button of the repository pressed, never to the other', async () => {
  const { user, api } = await openDocument('Text\n', TWO);
  api.on((req) => {
    if (req.path === '/api/merge') blur();
    return undefined;
  });
  await user.click(mergeButton('notes'));
  await vi.waitFor(() => expect(within(panel()).getByRole('status')).toHaveTextContent('Merged to main.'));
  await vi.waitFor(() => expect(mergeButton('notes')).toHaveFocus());
  expect(mergeButton('library')).not.toHaveFocus();

  await user.click(mergeButton('library'));
  await vi.waitFor(() => expect(within(panel()).getAllByRole('status')).toHaveLength(2));
  await vi.waitFor(() => expect(mergeButton('library')).toHaveFocus());
  expect(mergeButton('notes')).not.toHaveFocus();
});

test('with two requests running, the end of the first one pressed does not move the focus to its button', async () => {
  const { user, api } = await openDocument('Text\n', TWO);
  const release: Record<string, () => void> = {};
  const held: Record<string, Promise<void>> = {
    library: new Promise((r) => (release.library = r)),
    notes: new Promise((r) => (release.notes = r)),
  };
  api.on(async (req) => {
    if (req.path !== '/api/merge') return undefined;
    // jsdom leaves the focus on a disabled button; a browser does not.
    blur();
    await held[(JSON.parse(String(req.body)) as { repo: string }).repo];
    return undefined;
  });
  await user.click(mergeButton('library'));
  await user.click(mergeButton('notes'));
  expect(mergeButton('library')).toBeDisabled();
  expect(mergeButton('notes')).toBeDisabled();
  release.library();
  await vi.waitFor(() => expect(mergeButton('library')).toBeEnabled());
  // The person's last press was the other repository's, which still runs.
  expect(document.activeElement).toBe(document.body);
  release.notes();
  await vi.waitFor(() => expect(mergeButton('notes')).toBeEnabled());
  await vi.waitFor(() => expect(mergeButton('notes')).toHaveFocus());
});

test('a person who moved to another control while "Merge to main" ran keeps the focus there', async () => {
  const { user, api } = await openDocument('Text\n', TWO);
  api.on((req) => {
    if (req.path === '/api/merge') mergeButton('notes').focus();
    return { status: 409, body: { error: 'git refused: the working tree is busy' } };
  });
  await user.click(mergeButton('library'));
  await within(panel()).findByRole('alert');
  await vi.waitFor(() => expect(mergeButton('library')).toBeEnabled());
  expect(mergeButton('notes')).toHaveFocus();
});

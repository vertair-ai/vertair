import { act, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import { caretAt, type as typeText } from '../testing/editor';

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

/** The documents that a merge takes (Document UI Improvement REQ-19), under each repository's button. */
describe('the list of documents that a merge will take', () => {
  const THREE = {
    files: { 'git/library/docs/new.md': 'New\n' },
    unmergedDocuments: {
      library: [
        { path: 'git/library/docs/old.md', change: 'removed' as const },
        { path: 'git/library/docs/a.md', change: 'changed' as const },
        { path: 'git/library/docs/new.md', change: 'added' as const },
      ],
    },
  };
  const list = (repo = 'library') => within(panel()).queryByRole('list', { name: `Documents that ${repo} will merge` });
  const count = () => panel().querySelector('[data-field="unmerged"]')!.textContent;

  test('19.4: each entry has its word and its path in the repository, sorted; two links and one plain text, and the sentence', async () => {
    await openDocument('Text\n', THREE);
    const shown = list()!;
    expect(shown).toBeInTheDocument();
    expect(count()).toBe('3');
    const items = within(shown).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['changed docs/a.md', 'added docs/new.md', 'removed docs/old.md']);
    const links = within(shown).getAllByRole('button');
    expect(links.map((b) => b.getAttribute('aria-label'))).toEqual(['changed docs/a.md', 'added docs/new.md']);
    expect(within(items[2]).queryByRole('button')).toBeNull();
    expect(within(items[2]).queryByRole('link')).toBeNull();
    expect(panel()).toHaveTextContent('The merge takes everything that anyone has saved up to that moment.');
    expect(shown.className).toContain('max-h-[240px]');
    expect(shown.className).toContain('overflow-y-auto');
  });

  test('an entry opens its document', async () => {
    const { user } = await openDocument('Text\n', THREE);
    await user.click(within(list()!).getByRole('button', { name: 'added docs/new.md' }));
    await vi.waitFor(() => expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/new.md'));
  });

  test('19.6: with nothing to merge "Nothing to merge." stands in the place of the list, and the button stays usable', async () => {
    await openDocument('Text\n');
    expect(count()).toBe('0');
    expect(list()).toBeNull();
    expect(panel()).toHaveTextContent('Nothing to merge.');
    expect(panel()).not.toHaveTextContent('The merge takes everything');
    expect(mergeButton('library')).toBeEnabled();
  });

  test('"Nothing to merge." is not shown twice after a merge that had nothing to merge', async () => {
    const { user } = await openDocument('Text\n');
    await user.click(mergeButton('library'));
    expect(await within(panel()).findByRole('status')).toHaveTextContent('Nothing to merge.');
    await vi.waitFor(() => expect(mergeButton('library')).toBeEnabled());
    expect(within(panel()).getAllByText('Nothing to merge.')).toHaveLength(1);
  });

  test('after a merge the list is read again and empty', async () => {
    const { user } = await openDocument('Text\n', THREE);
    await user.click(mergeButton('library'));
    expect(await within(panel()).findByRole('status')).toHaveTextContent('Merged to main.');
    await vi.waitFor(() => expect(list()).toBeNull());
    expect(count()).toBe('0');
    expect(within(panel()).getAllByText('Nothing to merge.')).toHaveLength(1);
  });

  test('with no listing read the count is "?", no list shows, and the button stays usable', async () => {
    const { api } = await openDocument('Text\n', THREE);
    api.on((req) => (req.method === 'GET' && req.path === '/api/documents' ? { status: 500, body: { error: 'the library is away' } } : undefined));
    await act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await vi.waitFor(() => expect(count()).toBe('?'));
    expect(list()).toBeNull();
    expect(panel()).not.toHaveTextContent('Nothing to merge.');
    expect(panel()).not.toHaveTextContent('The merge takes everything');
    expect(mergeButton('library')).toBeEnabled();
  });

  test('while the open document has unsaved changes, one more line says they are not included; a save lists the document', async () => {
    const { save } = await openDocument('Text\n');
    expect(panel()).not.toHaveTextContent('Your unsaved changes are not included.');
    caretAt('Text');
    typeText('!');
    await vi.waitFor(() => expect(panel()).toHaveTextContent('Your unsaved changes are not included.'));
    await save();
    await vi.waitFor(() => expect(panel()).not.toHaveTextContent('Your unsaved changes are not included.'));
    await vi.waitFor(() => expect(within(list()!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['changed docs/a.md']));
  });
});

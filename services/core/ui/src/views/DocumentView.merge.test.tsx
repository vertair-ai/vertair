import { act, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, openDocument, renderApp, type MockApi } from '../testing/mockApi';
import { caretAt, docText, type as typeText } from '../testing/editor';

/** The list of "Merge to main" in the document view (Document UI Improvement REQ-19), against the mocked library API. */

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const panel = () => screen.getByRole('region', { name: 'Merge to main' });
const list = () => within(panel()).queryByRole('list', { name: 'Documents that library will merge' });
const count = () => panel().querySelector('[data-field="unmerged"]')!.textContent;
const listings = (api: MockApi) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/documents').length;
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
const OTHER = {
  files: { 'git/library/docs/b.md': 'Other\n' },
  unmergedDocuments: { library: [{ path: 'git/library/docs/b.md', change: 'changed' as const }] },
};
/** The person returns: the tab becomes visible and the window gets the focus, in the same moment. */
const returnToPage = () =>
  act(() => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new FocusEvent('focus'));
  });

afterEach(() => vi.restoreAllMocks());

test('19.5: an entry pressed with unsaved text asks the question about unsaved changes first; Cancel keeps the text', async () => {
  const { user } = await openDocument('Mine\n', OTHER);
  caretAt('Mine');
  typeText('!');
  await user.click(within(list()!).getByRole('button', { name: 'changed docs/b.md' }));
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(docText()).toBe('Mine!\n');
  expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/a.md');
});

test('an entry pressed with no unsaved text opens the document with no question', async () => {
  const { user } = await openDocument('Mine\n', OTHER);
  await user.click(within(list()!).getByRole('button', { name: 'changed docs/b.md' }));
  await vi.waitFor(() => expect(docText()).toBe('Other\n'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a return to the page reads the listing once, and the list shows what it answers', async () => {
  const { api } = await openDocument('Mine\n');
  await settle();
  expect(list()).toBeNull();
  const before = listings(api);
  // Another person saved a document behind the page.
  api.on((req) =>
    req.method === 'GET' && req.path === '/api/documents'
      ? { status: 200, body: { git: [{ repo: 'library', tree: [], unmerged: 1, unmergedDocuments: [{ path: 'git/library/docs/c.md', change: 'added' }] }], artifacts: [] } }
      : undefined,
  );
  await returnToPage();
  await vi.waitFor(() => expect(count()).toBe('1'));
  await settle();
  expect(listings(api)).toBe(before + 1);
  expect(within(list()!).getByRole('button', { name: 'added docs/c.md' })).toBeInTheDocument();
});

test('a return to the page reads the listing also when no document is open', async () => {
  const api = mockApi({ unmergedDocuments: { library: [{ path: 'git/library/docs/a.md', change: 'added' }] }, files: { 'git/library/docs/a.md': 'A\n' } });
  renderApp('#/documents');
  await vi.waitFor(() => expect(count()).toBe('1'));
  const before = listings(api);
  await returnToPage();
  await settle();
  expect(listings(api)).toBe(before + 1);
});

test('a failed reading on return shows "?" and no list, and no error', async () => {
  const { api } = await openDocument('Mine\n', OTHER);
  expect(list()).not.toBeNull();
  api.on((req) => (req.method === 'GET' && req.path === '/api/documents' ? { status: 500, body: { error: 'the library is away' } } : undefined));
  await returnToPage();
  await vi.waitFor(() => expect(count()).toBe('?'));
  expect(list()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  // The tree stays.
  expect(screen.getAllByText('b.md').length).toBeGreaterThan(0);
});

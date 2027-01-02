import { act, configure, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument, type MockApi } from '../testing/mockApi';
import { docText } from '../testing/editor';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const REF = 'git/library/docs/a.md';
const DOC_PATH = '/api/documents/git/library/docs/a.md';
const NOTICE = 'This document has changed';

// Only the reads of the document count: a later track adds a read of the listing on return.
const reads = (api: MockApi) => api.requests.filter((r) => r.method === 'GET' && r.path === DOC_PATH).length;
const notice = () => screen.queryByText(NOTICE);
const unsaved = () => screen.queryByLabelText('unsaved changes');
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

const visibleTab = () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
/** The tab becomes visible again. */
const returnToTab = () =>
  act(() => {
    visibleTab();
    document.dispatchEvent(new Event('visibilitychange'));
  });
/** The window gets the focus. */
const focusWindow = () =>
  act(() => {
    window.dispatchEvent(new FocusEvent('focus'));
  });

/** Holds back the answers of matching calls until `release` is called. */
function hold(api: MockApi, matches: (r: { method: string; path: string }) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  api.on(async (req) => {
    if (!matches(req)) return undefined;
    await gate;
    return undefined;
  });
  return { release };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('The notice that a document has changed (Document UI Improvement REQ-08)', () => {
  test('8.5: a document that another session changed is read once on return to the tab, and the notice appears over the old text', async () => {
    const { api } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    const before = reads(api);
    await returnToTab();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    const bar = notice()!.closest('[role="status"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('button')).toHaveTextContent(/^Reload$/);
    await settle();
    expect(reads(api)).toBe(before + 1);
    expect(docText()).toBe('Alpha\n');
    expect(unsaved()).toBeNull();
  });

  test('8.6: an unchanged document shows nothing on return', async () => {
    const { api } = await openDocument('Alpha\n');
    const before = reads(api);
    await returnToTab();
    await waitFor(() => expect(reads(api)).toBe(before + 1));
    await settle();
    expect(notice()).toBeNull();
    expect(docText()).toBe('Alpha\n');
  });

  test('the focus of the window checks too', async () => {
    const { api } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    await focusWindow();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(docText()).toBe('Alpha\n');
  });

  test('two events at the same moment cause one read of the document', async () => {
    const { api } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    const before = reads(api);
    await act(() => {
      visibleTab();
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await waitFor(() => expect(notice()).toBeInTheDocument());
    await settle();
    expect(reads(api)).toBe(before + 1);
  });

  test('no read runs during a save', async () => {
    const { user, api } = await openDocument('Alpha\n');
    const { release } = hold(api, (r) => r.method === 'PUT');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await waitFor(() => expect(api.requests.some((r) => r.method === 'PUT')).toBe(true));
    const before = reads(api);
    await returnToTab();
    await focusWindow();
    await settle();
    expect(reads(api)).toBe(before);
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save document' })).not.toHaveTextContent('Saving…'));
    expect(notice()).toBeNull();
  });

  test('a read that fails for another reason shows nothing', async () => {
    const { api } = await openDocument('Alpha\n');
    api.on((req) => (req.method === 'GET' && req.path === DOC_PATH ? { status: 500, body: { error: 'disk failed' } } : undefined));
    const before = reads(api);
    await returnToTab();
    await waitFor(() => expect(reads(api)).toBe(before + 1));
    await settle();
    expect(notice()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(docText()).toBe('Alpha\n');
  });

  test('a document that is gone shows the notice', async () => {
    const { api } = await openDocument('Alpha\n');
    api.on((req) => (req.method === 'GET' && req.path === DOC_PATH ? { status: 404, body: { error: 'not found' } } : undefined));
    await returnToTab();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(docText()).toBe('Alpha\n');
  });

  test('the Reload of the notice reads the new text, and the notice goes after the reload', async () => {
    const { user, api } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    await returnToTab();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    const bar = notice()!.closest('[role="status"]') as HTMLElement;
    await user.click(bar.querySelector('button')!);
    await waitFor(() => expect(docText()).toBe('Theirs\n'));
    await waitFor(() => expect(notice()).toBeNull());
    expect(unsaved()).toBeNull();
  });

  test('a save with the notice open asks about the changed document, and the notice goes once it succeeds', async () => {
    const { user, api } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    await returnToTab();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(Array.from(dialog.querySelectorAll('button')).find((b) => /overwrite/i.test(b.textContent ?? ''))!);
    await waitFor(() => expect(api.lastSave(REF)).toBe('Alpha\n'));
    await waitFor(() => expect(notice()).toBeNull());
  });

  test('coming back to the document page from another page of Vertair checks once', async () => {
    const { api } = await openDocument('Alpha\n');
    act(() => {
      window.location.hash = '#/tasks';
    });
    await settle();
    api.changeBehind(REF, 'Theirs\n');
    const before = reads(api);
    act(() => {
      window.location.hash = `#/documents?ref=${encodeURIComponent(REF)}`;
    });
    await waitFor(() => expect(notice()).toBeInTheDocument());
    await settle();
    expect(reads(api)).toBe(before + 1);
    expect(docText()).toBe('Alpha\n');
  });
});

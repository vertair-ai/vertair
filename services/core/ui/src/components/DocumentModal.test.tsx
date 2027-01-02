import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { CHAT_SPACE } from '../chat/space';
import type { FeatureDetail } from '../platform/features';
import type { WorkItem } from '../platform/workItems';
import { featureDetail, mockApi, renderApp, SEEDED_FEATURES, SEEDED_PRD, type MockOptions } from '../testing/mockApi';
import { linkNotOpenedText } from './DocumentModal';

// Features View REQ-12, the document modal, and the Acceptance's tests of the whole path, through the whole page against the mocked API.

const seeded = (key: string) => SEEDED_FEATURES.features.find((f) => f.key === key)!;
const story = (id: string, name: string): WorkItem => ({
  id,
  project: 'vertair-source',
  type: 'story',
  display_name: name,
  status: 'ready',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
});
const ITEMS = [story('s1', 'First story')];

/** Row 3 with one story. */
const ROW_3: FeatureDetail = featureDetail(seeded('row-3'), {
  storyList: [{ id: 's1', name: 'First story', status: 'ready', subtasks: [], decisions: [], pullRequests: [], check: null }],
});

const PRD_TEXT = '# Work in the UI\n\nThe PRD of the view, with [a link](https://example.com/page).\n';
const SPEC_TEXT = '# The Features View Specification\n\nThe specification.\n';
const OTHER_TEXT = '# Core Platform\n\nAnother PRD.\n';
const FILES = { [SEEDED_PRD.ui]: PRD_TEXT, 'doc-row-3': SPEC_TEXT, [SEEDED_PRD.core]: OTHER_TEXT };

const card = (key: string) => document.querySelector<HTMLElement>(`[data-feature="${key}"]`)!;
const docReads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.startsWith('/api/documents/')).map((r) => r.path);
const docDialog = (name: string) => screen.findByRole('dialog', { name });

function setup(hash: string, options: MockOptions = {}) {
  const api = mockApi({ workItems: ITEMS, files: FILES, feature: (key) => (key === 'row-3' ? ROW_3 : featureDetail(seeded(key))), ...options });
  const user = renderApp(hash);
  return { api, user };
}

/** Opens the PRD of row 3 from its card's title, as a person does: no feature modal below it. */
async function openFromCard(options: MockOptions = {}) {
  const got = setup('#/features?prd=prd-ui', options);
  await screen.findByRole('link', { name: 'Features View' });
  const title = within(card('row-3')).getByRole('link', { name: 'Work in the UI' });
  title.focus();
  await got.user.click(title);
  const d = await docDialog('Work in the UI');
  await within(d).findByText(/The PRD of the view/);
  return { ...got, d, title };
}

describe('opening and reading (REQ-12)', () => {
  it("opens from a card's PRD title with no feature modal, reads the document by its id, and keeps the view behind out of reach", async () => {
    const { api, d } = await openFromCard();
    expect(window.location.hash).toBe('#/features?prd=prd-ui&doc=prd-ui');
    expect(docReads(api)).toEqual(['/api/documents/prd-ui']);
    expect(screen.getAllByRole('dialog')).toEqual([d]);
    expect(d).not.toHaveAttribute('aria-modal');
    expect(d).toHaveClass(CHAT_SPACE, 'overflow-y-auto');
    expect(within(d).getByTestId('markdown-view')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Features' }).closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
  });

  it('shows the document with no edit control', async () => {
    const { d } = await openFromCard();
    // MarkdownView's reader: CodeMirror's content keeps its role, and it is not editable.
    const content = within(d).getByTestId('markdown-view').querySelector<HTMLElement>('.cm-content')!;
    expect(content).toHaveAttribute('contenteditable', 'false');
    expect(d.querySelector('[contenteditable="true"]')).toBeNull();
    expect(within(d).queryByRole('button', { name: /save/i })).toBeNull();
    expect(within(d).getAllByRole('button').map((b) => b.textContent)).toEqual(['Close']);
  });

  it('has the link "Open in Documents" to the document view', async () => {
    const { d, user } = await openFromCard();
    const link = within(d).getByRole('link', { name: 'Open in Documents' });
    expect(link).toHaveAttribute('href', '#/documents?ref=prd-ui');
    await user.click(link);
    await waitFor(() => expect(window.location.hash).toBe('#/documents?ref=prd-ui'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it("shows Core's message and \"Close\" for a document that cannot be read", async () => {
    const { user } = setup('#/features?doc=gone');
    const d = await docDialog('Document');
    expect(await within(d).findByRole('alert')).toHaveTextContent('no such document');
    expect(within(d).getByRole('link', { name: 'Open in Documents' })).toHaveAttribute('href', '#/documents?ref=gone');
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features');
  });

  it('opens nothing on a Ctrl/Cmd+click on a link, says so in the modal, and leaves the hidden document view alone', async () => {
    const ref = 'git/library/docs/a.md';
    const { user } = setup(`#/documents?ref=${encodeURIComponent(ref)}`, { files: { ...FILES, [ref]: 'Mine\n' } });
    await screen.findByTestId('editor');
    window.location.hash = '#/features?doc=prd-ui';
    const d = await docDialog('Work in the UI');
    const link = await waitFor(() => {
      const found = d.querySelector<HTMLElement>('.cm-link');
      if (found === null) throw new Error('no link yet');
      return found;
    });
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) fireEvent.click(link, mod);
    expect(within(d).getByRole('status')).toHaveTextContent(linkNotOpenedText('https://example.com/page'));
    expect(window.location.hash).toBe('#/features?doc=prd-ui');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    window.location.hash = `#/documents?ref=${encodeURIComponent(ref)}`;
    await screen.findByTestId('editor');
    expect(screen.queryByText(/is not a document in the library/)).toBeNull();
  });
});

describe('closing, focus and Back (REQ-12)', () => {
  it.each(['button', 'escape'])('closes by %s, removes only doc from the address, and gives the focus back to the card', async (how) => {
    const { d, user, title } = await openFromCard();
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?prd=prd-ui');
    await waitFor(() => expect(title).toHaveFocus());
  });

  it('does not stop Tab: the browser\'s own order goes on, as the view behind is inert', async () => {
    const { d } = await openFromCard();
    expect(screen.getByRole('heading', { level: 1, name: 'Features' }).closest('[inert]')).not.toBeNull();
    const close = within(d).getByRole('button', { name: 'Close' });
    close.focus();
    expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(close).toHaveFocus();
    const open = within(d).getByRole('link', { name: 'Open in Documents' });
    open.focus();
    expect(fireEvent.keyDown(open, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(open, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(open).toHaveFocus();
  });

  it('closes by Back when it was opened from the page', async () => {
    const { title } = await openFromCard();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?prd=prd-ui');
    await waitFor(() => expect(title).toHaveFocus());
  });

  it.each(['Specification', 'PRD'])('opens from "%s" in the feature modal, above it; its close gives the focus back to that link', async (name) => {
    const { user } = setup('#/features?prd=prd-ui');
    const featureName = await screen.findByRole('link', { name: 'Features View' });
    featureName.focus();
    await user.click(featureName);
    const feature = await screen.findByRole('dialog', { name: 'Features View' });
    const link = await within(feature).findByRole('link', { name });
    await user.click(link);
    const d = await docDialog(name === 'PRD' ? 'Work in the UI' : 'The Features View Specification');
    expect(d).not.toBe(feature);
    expect(window.location.hash).toBe(`#/features?prd=prd-ui&open=row-3&doc=${name === 'PRD' ? 'prd-ui' : 'doc-row-3'}`);
    expect(d).toHaveFocus();
    expect(feature.closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
    // Escape closes the top modal only.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([feature]));
    expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-3');
    expect(feature.closest('[inert]')).toBeNull();
    await waitFor(() => expect(link).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(featureName).toHaveFocus());
  });

  it('an address opened directly closes in place, and the focus goes to the heading of the view', async () => {
    const { user } = setup('#/features?doc=prd-ui&group=delivered');
    const d = await docDialog('Work in the UI');
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?group=delivered');
    expect(screen.getByRole('heading', { level: 1, name: 'Features' })).toHaveFocus();
  });

  it('an address with open and doc closes in order: the document, with the focus on the feature modal, then the feature', async () => {
    const { user } = setup('#/features?open=row-3&doc=prd-ui');
    const d = await docDialog('Work in the UI');
    const feature = await screen.findByRole('dialog', { name: 'Features View' });
    expect(d).toHaveFocus();
    expect(feature.closest('[inert]')).not.toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([feature]));
    expect(window.location.hash).toBe('#/features?open=row-3');
    await waitFor(() => expect(feature).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { level: 1, name: 'Features' })).toHaveFocus();
  });

  it('lies below the search panel that an address names with it: the modal is inert, and Escape closes the panel only', async () => {
    const { user } = setup('#/features?doc=prd-ui&search=story');
    const d = await docDialog('Work in the UI');
    const panel = await screen.findByRole('dialog', { name: /search/i });
    expect(d.closest('[inert]')).not.toBeNull();
    expect(panel.closest('[inert]')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /search/i })).toBeNull());
    expect(window.location.hash).toBe('#/features?doc=prd-ui');
    expect(screen.getByRole('dialog', { name: 'Work in the UI' })).toBe(d);
    await waitFor(() => expect(d).toHaveFocus());
  });

  it('lies below the work item modal: the modal is inert while the item is open, and the item closes first', async () => {
    const { user } = setup('#/features?doc=prd-ui&item=s1');
    const item = await screen.findByRole('dialog', { name: 'First story' });
    const d = await docDialog('Work in the UI');
    expect(item).toHaveFocus();
    expect(d.closest('[inert]')).not.toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'First story' })).toBeNull());
    expect(window.location.hash).toBe('#/features?doc=prd-ui');
    await waitFor(() => expect(d).toHaveFocus());
  });
});

describe('late answers (REQ-12)', () => {
  /** Holds every read of the PRD of row 3 until the returned function runs. */
  function hold(api: ReturnType<typeof mockApi>) {
    let release: () => void = () => {};
    const held = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
    api.on((req) => (req.path === `/api/documents/${SEEDED_PRD.ui}` ? held : undefined));
    return () => release();
  }

  it('never shows the answer for an earlier document that arrives after a later one opened in its place', async () => {
    const { api } = setup('#/features?doc=prd-ui');
    const release = hold(api);
    const d = await docDialog('Document');
    expect(within(d).getByText('Loading…')).toBeInTheDocument();
    window.location.hash = `#/features?doc=${SEEDED_PRD.core}`;
    expect(await docDialog('Core Platform')).toBe(d);
    await act(async () => release());
    await act(async () => {});
    expect(screen.getByRole('dialog', { name: 'Core Platform' })).toBe(d);
    expect(within(d).queryByText(/The PRD of the view/)).toBeNull();
  });

  it('never shows the answer for an earlier document that arrives after it closed and another opened', async () => {
    const { api, user } = setup('#/features?doc=prd-ui');
    const release = hold(api);
    const first = await docDialog('Document');
    await user.click(within(first).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    window.location.hash = `#/features?doc=${SEEDED_PRD.core}`;
    const d = await docDialog('Core Platform');
    await act(async () => release());
    await act(async () => {});
    expect(screen.getByRole('dialog', { name: 'Core Platform' })).toBe(d);
    expect(screen.queryByText(/The PRD of the view/)).toBeNull();
  });
});

describe('the whole path (REQ-12, Acceptance)', () => {
  it('goes from the menu to a feature, opens its PRD and closes it, opens one of its stories and closes it, and sends nothing to /django-admin/', async () => {
    const { api, user } = setup('#/overview');
    await user.click(await screen.findByRole('link', { name: 'Features' }));
    await waitFor(() => expect(window.location.hash).toBe('#/features'));
    const featureName = await screen.findByRole('link', { name: 'Features View' });
    await user.click(featureName);
    const feature = await screen.findByRole('dialog', { name: 'Features View' });
    expect(window.location.hash).toBe('#/features?open=row-3');

    const prd = await within(feature).findByRole('link', { name: 'PRD' });
    await user.click(prd);
    const d = await docDialog('Work in the UI');
    await within(d).findByText(/The PRD of the view/);
    expect(window.location.hash).toBe('#/features?open=row-3&doc=prd-ui');
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([feature]));
    await waitFor(() => expect(prd).toHaveFocus());

    const storyLink = within(feature).getByRole('link', { name: 'First story' });
    await user.click(storyLink);
    const item = await screen.findByRole('dialog', { name: 'First story' });
    expect(window.location.hash).toBe('#/features?open=row-3&item=s1');
    await user.click(within(item).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([feature]));
    await waitFor(() => expect(storyLink).toHaveFocus());

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(featureName).toHaveFocus());

    expect(api.requests.map((r) => r.path)).toEqual(expect.arrayContaining(['/api/features', '/api/features/row-3', '/api/documents/prd-ui', '/api/work-items/s1']));
    expect(api.requests.filter((r) => r.path.includes('/django-admin/'))).toEqual([]);
  });

  it('opens the address of a feature with a document and a work item, and closes all three in order', async () => {
    const { api, user } = setup('#/features?open=row-3&doc=prd-ui&item=s1');
    const item = await screen.findByRole('dialog', { name: 'First story' });
    const d = await docDialog('Work in the UI');
    const feature = await screen.findByRole('dialog', { name: 'Features View' });
    expect(item).toHaveFocus();
    expect(d.closest('[inert]')).not.toBeNull();
    expect(feature.closest('[inert]')).not.toBeNull();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'First story' })).toBeNull());
    expect(window.location.hash).toBe('#/features?open=row-3&doc=prd-ui');
    expect(d.closest('[inert]')).toBeNull();
    expect(feature.closest('[inert]')).not.toBeNull();
    await waitFor(() => expect(d).toHaveFocus());

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([feature]));
    expect(window.location.hash).toBe('#/features?open=row-3');
    expect(feature.closest('[inert]')).toBeNull();
    await waitFor(() => expect(feature).toHaveFocus());

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features');
    expect(screen.getByRole('heading', { level: 1, name: 'Features' })).toHaveFocus();
    expect(api.requests.filter((r) => r.path.includes('/django-admin/'))).toEqual([]);
  });
});

describe('the title of the window and comment markers (REQ-13)', () => {
  const ID = 'c20260910143022a3f9c1';
  const opened = async (text: string, name: string) => {
    setup('#/features?doc=prd-ui', { files: { ...FILES, [SEEDED_PRD.ui]: text } });
    return docDialog(name);
  };

  it('names the window by a heading with a marker without the marker', async () => {
    await opened(`# Work in the UI [💬](#md-thread-${ID})\n\nBody.\n`, 'Work in the UI');
  });

  it('drops a resolved marker, one with a tab in front and one before closing hashes', async () => {
    await opened(`# Work in the UI\t[✅](#md-thread-${ID}) #\n\nBody.\n`, 'Work in the UI');
  });

  it('names the window by a heading with bold text as before', async () => {
    await opened('# Work in **the** UI\n\nBody.\n', 'Work in **the** UI');
  });
});

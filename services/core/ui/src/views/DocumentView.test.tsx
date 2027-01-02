import { act, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { EMPTY_DOCUMENTS_BY_STATUS, mockApi, openDocument, renderApp } from '../testing/mockApi';
import type { DocumentsByStatusList } from '../platform/documentsByStatus';
import { selectText, docText, caretAt, type as typeText } from '../testing/editor';
import { parseCommentThreads } from '../comment-threads';
import type { DocumentStatus } from '../platform/library';
import type { BuildStart } from '../platform/buildBriefs';
import { START_LABEL, TOKENS_TEXT } from '../components/StartBuild';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const enc = (s: string) => new TextEncoder().encode(s);
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const REF = 'git/library/docs/a.md';
/** Shows the folder tree in place of the list "By status", which the view opens with (Documents by Status REQ-11). */
const showFolders = (user: { click: (e: Element) => Promise<void> }) => user.click(screen.getByRole('button', { name: 'Folders' }));

describe('the tree (REQ-09)', () => {
  const files = {
    'git/library/strategy/plan.md': 'Plan\n',
    'git/library/strategy/sub/deep.md': 'Deep\n',
    'git/library/docs/guide.md': { bytes: enc('Guide\n'), id: 'g1', status: status({ id: 'g1', status: 'WIP' }) },
  };

  test('opens on strategy/ expanded and selected; the other folders and Other documents are one click away', async () => {
    mockApi({ files, artifacts: [{ id: '0f0e0d0c-0000-4000-8000-000000000001', originalFilename: 'scan.pdf', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x81]) }] });
    const user = renderApp('#/documents?list=folders');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    const strategy = within(tree).getByRole('button', { name: 'strategy/' });
    expect(strategy).toHaveAttribute('aria-expanded', 'true');
    expect(strategy).toHaveAttribute('aria-current', 'true');
    expect(within(tree).getByRole('button', { name: /plan\.md/ })).toBeInTheDocument();
    const docs = within(tree).getByRole('button', { name: 'docs/' });
    expect(docs).toHaveAttribute('aria-expanded', 'false');
    await user.click(docs);
    expect(within(tree).getByRole('button', { name: /guide\.md/ })).toBeInTheDocument();
    const others = within(tree).getByRole('button', { name: 'Other documents' });
    expect(others).toHaveAttribute('aria-expanded', 'false');
    await user.click(others);
    expect(within(tree).getByRole('button', { name: 'scan.pdf' })).toBeInTheDocument();
  });

  test("a registered document shows its recorded status from the listing; an unregistered one shows none", async () => {
    mockApi({ files });
    const user = renderApp('#/documents?list=folders');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    await user.click(within(tree).getByRole('button', { name: 'docs/' }));
    expect(within(tree).getByRole('button', { name: /guide\.md/ }).querySelector('[data-status]')).toHaveTextContent('WIP');
    expect(within(tree).getByRole('button', { name: /plan\.md/ }).querySelector('[data-status]')).toBeNull();
  });

  test('opening an artifact from Other documents shows its bytes: text in the editor, other bytes as a download', async () => {
    mockApi({
      files,
      artifacts: [
        { id: '0f0e0d0c-0000-4000-8000-000000000001', originalFilename: 'notes.md', bytes: enc('Uploaded notes\n') },
        { id: '0f0e0d0c-0000-4000-8000-000000000002', originalFilename: 'scan.pdf', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x81]) },
      ],
    });
    const user = renderApp('#/documents?list=folders');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    await user.click(within(tree).getByRole('button', { name: 'Other documents' }));
    await user.click(within(tree).getByRole('button', { name: 'notes.md' }));
    await screen.findByTestId('editor');
    expect(docText()).toBe('Uploaded notes\n');
    expect(window.location.hash).toBe('#/documents?ref=0f0e0d0c-0000-4000-8000-000000000001&list=folders');
    await user.click(within(tree).getByRole('button', { name: 'scan.pdf' }));
    expect(await screen.findByText(/scan\.pdf is not UTF-8 text \(4 bytes\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download it' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor')).toBeNull();
  });

  test('Documents shows no chat: the left panel holds only the lists, and the Chat button stands outside the view (Chat on every page, REQ-06)', async () => {
    mockApi({ files });
    renderApp('#/documents?list=folders');
    const panel = await screen.findByRole('complementary', { name: 'Library' });
    expect(within(panel).getByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
    expect(within(panel).queryByRole('region', { name: 'Chat' })).toBeNull();
    expect(within(screen.getByRole('main')).queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(screen.getByRole('main').contains(await screen.findByRole('button', { name: 'Chat' }))).toBe(false);
  });
});

describe('status (REQ-10, REQ-11)', () => {
  const registered = (s: Partial<DocumentStatus> = {}) => ({ [REF]: { bytes: enc('Body\n'), id: 'd1', status: status(s) } });

  test('shows the recorded status, offers the three a person sets, and sets one with the person as actor', async () => {
    const { user, api } = await openDocument('', { username: 'alice', files: registered() });
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    expect(within(panel).getByText('Draft', { selector: '[data-field="status"]' })).toBeInTheDocument();
    const choices = within(panel).getAllByRole('option').map((o) => o.textContent);
    expect(choices).toEqual(['Draft', 'WIP', 'Ready for Audit']);
    await user.selectOptions(within(panel).getByRole('combobox'), 'WIP');
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(panel.querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
    expect(api.statusSets).toEqual([{ id: 'd1', status: 'WIP' }]);
    const post = api.requests.find((r) => r.method === 'POST')!;
    expect(post.path).toBe('/api/documents/d1/status');
    expect(post.headers.get('X-CSRFToken')).toBe('tok');
    await user.click(within(panel).getByRole('button', { name: 'History' }));
    expect(within(panel).getByRole('list', { name: 'Status history' })).toHaveTextContent('WIP — by alice');
    expect(within(panel).getByRole('list', { name: 'Status history' })).toHaveTextContent('previously Draft');
    // The tree shows what the listing says after the set.
    await showFolders(user);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /a\.md/ }).querySelector('[data-status]')).toHaveTextContent('WIP'));
  });

  test("Core's refusal is shown and the status stays as it was", async () => {
    const { user, api } = await openDocument('', { files: registered({ status: null, documentType: 'Build Brief' }) });
    api.on((req) =>
      req.method === 'POST' ? { status: 400, body: { error: 'not-a-specification', message: 'A Build Brief has no status a person sets.' } } : undefined,
    );
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('A Build Brief has no status a person sets.');
    expect(panel.querySelector('[data-field="status"]')).toHaveTextContent('No status');
  });

  test('saving the file never changes the status', async () => {
    const { save, api } = await openDocument('', { files: registered({ status: 'Ready for Audit' }) });
    caretAt('Body');
    typeText('!');
    await save();
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(screen.getByRole('region', { name: 'Facts in Vertair' }).querySelector('[data-field="status"]')).toHaveTextContent('Ready for Audit');
  });

  test('a hint that differs shows its message beside the status, and nothing is set because of it', async () => {
    const hint = { available: true as const, suggestedStatus: 'Draft', message: 'Draft suggested: section Goals is empty', reasons: [{ kind: 'section-empty', section: 'Goals' }] };
    const { api } = await openDocument('', { files: registered({ status: 'Ready for Audit', contentHint: hint }) });
    const shown = screen.getByRole('status');
    expect(shown).toHaveAttribute('data-hint');
    expect(shown).toHaveTextContent('Draft suggested: section Goals is empty');
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  test('a null hint shows no suggestion', async () => {
    await openDocument('', { files: registered({ status: 'WIP', contentHint: null }) });
    expect(document.querySelector('[data-hint]')).toBeNull();
  });

  test('an unavailable suggestion is said so', async () => {
    await openDocument('', { files: registered({ status: 'Draft', contentHint: { available: false, reason: 'the content suggestion is unavailable: memory is down' } }) });
    expect(document.querySelector('[data-hint]')).toHaveTextContent('The content suggestion is unavailable: memory is down');
  });

  test('a hint shows only for Draft, WIP and Ready for Audit', async () => {
    const hint = { available: true as const, suggestedStatus: 'WIP', message: 'WIP suggested: something', reasons: [] };
    await openDocument('', { files: registered({ status: 'Audited', contentHint: hint }) });
    expect(document.querySelector('[data-hint]')).toBeNull();
  });

  test('a failed status read leaves no earlier hint on screen', async () => {
    const hint = { available: true as const, suggestedStatus: 'Draft', message: 'Draft suggested: section Goals is empty', reasons: [] };
    const { user, api } = await openDocument('', { files: registered({ status: 'WIP', contentHint: hint }) });
    expect(document.querySelector('[data-hint]')).toHaveTextContent('Draft suggested');
    api.on((req) => (req.method === 'GET' && req.path.endsWith('/status') ? { status: 503, body: { error: 'memory is down' } } : undefined));
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(document.querySelector('[data-hint]')).toBeNull());
    expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes('memory is down'))).toBe(true);
  });

  test('an unregistered document offers no status control', async () => {
    await openDocument('Plain\n');
    expect(screen.queryByRole('region', { name: 'Facts in Vertair' })).toBeNull();
  });
});

describe('merge to main (REQ-12)', () => {
  const panel = () => screen.getByRole('region', { name: 'Merge to main' });
  const count = () => panel().querySelector('[data-field="unmerged"]')!.textContent;

  test('save raises the count without merging; Merge brings it to 0', async () => {
    const { user, save, api } = await openDocument('Text\n');
    expect(count()).toBe('0');
    caretAt('Text');
    typeText('!');
    await save();
    await vi.waitFor(() => expect(count()).toBe('1'));
    expect(api.requests.some((r) => r.path === '/api/merge')).toBe(false);
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    await vi.waitFor(() => expect(count()).toBe('0'));
    expect(within(panel()).getByRole('status')).toHaveTextContent('Merged to main.');
    const merge = api.requests.find((r) => r.path === '/api/merge')!;
    expect(JSON.parse(String(merge.body))).toEqual({ repo: 'library' });
    expect(merge.headers.get('X-CSRFToken')).toBe('tok');
  });

  test('a 409 with paths shows the error and lists them', async () => {
    const { user, api } = await openDocument('Text\n', { unmerged: { library: 2 } });
    api.on((req) => (req.path === '/api/merge' ? { status: 409, body: { error: 'the merge conflicts', paths: ['strategy/a.md', 'strategy/b.md'] } } : undefined));
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    const alert = await within(panel()).findByRole('alert');
    expect(alert).toHaveTextContent('the merge conflicts');
    expect(within(alert).getByRole('list', { name: 'Conflicting paths' })).toHaveTextContent('strategy/a.mdstrategy/b.md');
    expect(count()).toBe('2');
  });

  test("a 409 from git's own refusal, with no paths, shows the error alone", async () => {
    const { user, api } = await openDocument('Text\n', { unmerged: { library: 1 } });
    api.on((req) => (req.path === '/api/merge' ? { status: 409, body: { error: 'git refused: the working tree is busy' } } : undefined));
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    const alert = await within(panel()).findByRole('alert');
    expect(alert).toHaveTextContent('git refused: the working tree is busy');
    expect(within(alert).queryByRole('list')).toBeNull();
  });
});

describe('what the Save button says', () => {
  test('Save, then Saved until the next edit', async () => {
    const { user } = await openDocument('Mine\n');
    const button = screen.getByRole('button', { name: 'Save document' });
    expect(button).toHaveTextContent(/^Save$/);
    caretAt('Mine');
    typeText('!');
    expect(button).toHaveTextContent(/^Save$/);
    await user.click(button);
    await vi.waitFor(() => expect(button).toHaveTextContent(/^Saved$/));
    typeText('?');
    await vi.waitFor(() => expect(button).toHaveTextContent(/^Save$/));
  });

  test('a refused save says Save again and keeps the sign for unsaved changes', async () => {
    const { user, api } = await openDocument('Mine\n');
    api.on((req) => (req.method === 'PUT' ? { status: 500, body: { error: 'no room' } } : undefined));
    caretAt('Mine');
    typeText('!');
    const button = screen.getByRole('button', { name: 'Save document' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(button).toHaveTextContent(/^Save$/);
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });
});

describe('save conflict (REQ-13)', () => {
  test('Cancel keeps the editor text unsaved and the file unchanged', async () => {
    const { user, api, ref } = await openDocument('Mine\n');
    api.changeBehind(ref, 'Theirs\n');
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('a.md changed on the server since you opened it.');
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Overwrite']);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(new TextDecoder().decode(api.files.get(ref)!.bytes)).toBe('Theirs\n');
  });

  test('Overwrite saves again with the present hash: the file equals the editor', async () => {
    const { user, api, ref } = await openDocument('Mine\n');
    api.changeBehind(ref, 'Theirs\n');
    const present = api.files.get(ref)!.etag;
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Overwrite' }));
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]).toEqual({ ref, text: 'Mine!\n', ifMatch: present });
    expect(new TextDecoder().decode(api.files.get(ref)!.bytes)).toBe('Mine!\n');
    await vi.waitFor(() => expect(screen.queryByLabelText('unsaved changes')).toBeNull());
  });
});

describe('threads written by a person (REQ-15)', () => {
  test("a new thread's author is the session's username, and the thread library reads it back", async () => {
    const { user, save } = await openDocument('The estimate holds through Q3.\n', { username: 'alice.smith' });
    selectText('holds through Q3');
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'Where is this from?');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    const written = await save();
    const [thread] = parseCommentThreads(written);
    expect(thread.messages[0].author).toBe('alice.smith');
    expect(thread.messages[0].body).toBe('Where is this from?');
    expect(written).toMatch(/\[alice\.smith \| \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\]\nWhere is this from\?/);
    expect(written).toContain('Gonq comment threads: guidance for AI agents');
  });
});

describe('moving between documents', () => {
  const two = { 'git/library/docs/b.md': 'Other\n' };

  test('leaving an unsaved document asks; Cancel stays on it, Discard opens the other', async () => {
    const { user } = await openDocument('Mine\n', { files: two });
    await showFolders(user);
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(docText()).toBe('Mine!\n');
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}&list=folders`);
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /Don.t save|Discard/ }));
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
  });

  test('a visit to another view keeps the unsaved text', async () => {
    const { user } = await openDocument('Mine\n');
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  test('a link to a library document opens it here; a link that is no web address and no document is refused', async () => {
    const { api } = await openDocument('See [b](b.md) and [x](javascript:alert(1)).\n', { files: two });
    const { openLink } = await import('../editor/openLink');
    openLink('javascript:alert(1)');
    expect(await screen.findByRole('alert')).toHaveTextContent('javascript:alert(1) is not a web address, a mail address or a document in the library');
    openLink('b.md');
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
    for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
  });
});

test("the tree expands the open document's folders", async () => {
  const { user } = await openDocument('Text\n');
  await showFolders(user);
  const tree = screen.getByRole('navigation', { name: 'Documents' });
  expect(within(tree).getByRole('button', { name: 'docs/' })).toHaveAttribute('aria-expanded', 'true');
  expect(within(tree).getByRole('button', { name: /a\.md/ })).toHaveAttribute('aria-current', 'true');
});

describe('the library tray and the comments panel on a narrow window (BF-092)', () => {
  const files = { 'git/library/strategy/plan.md': 'Plan\n' };
  const tray = () => screen.getByRole('complementary', { name: 'Library' });
  const isOpen = () => tray().getAttribute('data-state') === 'open';
  const expectClosed = () => {
    expect(tray()).toHaveAttribute('data-state', 'closed');
    // Closed, the tray is visibility: hidden below md, so neither the keyboard nor a screen reader reaches it.
    expect(tray()).toHaveClass('invisible', 'md:visible');
  };

  test('with no document open the tray starts open, and choosing a file closes it', async () => {
    mockApi({ files });
    const user = renderApp('#/documents?list=folders');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    expect(isOpen()).toBe(true);
    expect(screen.getByRole('button', { name: 'Library' })).toHaveAttribute('aria-expanded', 'true');
    await user.click(within(tree).getByRole('button', { name: /plan\.md/ }));
    await screen.findByTestId('editor');
    expectClosed();
    expect(screen.getByRole('button', { name: 'Library' })).toHaveAttribute('aria-expanded', 'false');
  });

  test('with a document open from a link the tray starts closed, and the Library button opens it', async () => {
    const { user } = await openDocument('Body\n');
    expectClosed();
    const button = screen.getByRole('button', { name: 'Library' });
    await user.click(button);
    expect(isOpen()).toBe(true);
    expect(screen.getByRole('button', { name: 'Close library' })).toHaveFocus();
    await showFolders(user);
    expect(within(tray()).getByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  });

  test('the Library button shows whether or not a document is open', async () => {
    mockApi({ files });
    const user = renderApp('#/documents?list=folders');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    expect(screen.getByRole('button', { name: 'Library' })).toBeInTheDocument();
    await user.click(within(tree).getByRole('button', { name: /plan\.md/ }));
    await screen.findByTestId('editor');
    expect(screen.getByRole('button', { name: 'Library' })).toBeInTheDocument();
  });

  test.each([
    ['its Close library button', async (user: ReturnType<typeof renderApp>) => user.click(screen.getByRole('button', { name: 'Close library' }))],
    ['the Escape key', async (user: ReturnType<typeof renderApp>) => user.keyboard('{Escape}')],
    ['a tap on the backdrop', async (user: ReturnType<typeof renderApp>) => user.click(screen.getByTestId('library-backdrop'))],
  ])('%s closes the tray and gives focus back to the Library button', async (_how, close) => {
    const { user } = await openDocument('Body\n');
    const button = screen.getByRole('button', { name: 'Library' });
    await user.click(button);
    expect(isOpen()).toBe(true);
    await close(user);
    expectClosed();
    expect(screen.queryByTestId('library-backdrop')).toBeNull();
    expect(button).toHaveFocus();
  });

  test('closing and opening the tray keeps the folders as they were and leaves unsaved changes alone', async () => {
    const { user } = await openDocument('Body\n', { files: { 'git/library/strategy/plan.md': 'Plan\n' } });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    await showFolders(user);
    const tree = within(tray()).getByRole('navigation', { name: 'Documents' });
    const strategy = within(tree).getByRole('button', { name: 'strategy/' });
    const before = strategy.getAttribute('aria-expanded');
    await user.click(strategy);
    const toggled = strategy.getAttribute('aria-expanded');
    expect(toggled).not.toBe(before);
    await user.click(screen.getByRole('button', { name: 'Close library' }));
    caretAt('Body', 0);
    typeText('New ');
    await user.click(screen.getByRole('button', { name: 'Library' }));
    // The same folder button, not a second rendering of the tree.
    expect(within(tray()).getByRole('button', { name: 'strategy/' })).toBe(strategy);
    expect(strategy).toHaveAttribute('aria-expanded', toggled!);
    expect(docText()).toBe('New Body\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  test('the comments panel has a button that closes it, and the Comments button still toggles it', async () => {
    const { user } = await openDocument('Body\n');
    const comments = screen.getByRole('button', { name: 'Comments' });
    await user.click(comments);
    const panel = screen.getByRole('complementary', { name: 'Comments' });
    await user.click(within(panel).getByRole('button', { name: 'Close comments' }));
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
    expect(comments).toHaveAttribute('aria-pressed', 'false');
    await user.click(comments);
    expect(screen.getByRole('complementary', { name: 'Comments' })).toBeInTheDocument();
    await user.click(comments);
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
  });
});

describe('the search panel over the document view (Universal Search REQ-02, REQ-04)', () => {
  const OTHER = 'git/library/docs/b.md';
  const searchAnswer = {
    decisions: { total: 0, results: [] },
    workItems: { total: 0, results: [] },
    documents: {
      total: 2,
      results: [
        { ref: REF, id: null, name: 'library/docs/a.md', documentType: null, status: null, matched: 'text' as const },
        { ref: OTHER, id: null, name: 'library/docs/b.md', documentType: null, status: null, matched: 'name' as const },
      ],
    },
  };
  const tray = () => screen.getByRole('complementary', { name: 'Library' });
  const panel = () => screen.findByRole('dialog', { name: 'Search' });
  const headerSearch = () => within(screen.getByRole('banner')).getByRole('button', { name: 'Search' });
  const result = async (name: string) => within(await screen.findByTestId('search-results')).findByRole('link', { name });

  /** jsdom lets an element inside `[inert]` take focus; a browser does not. These tests keep the browser's rule. */
  let focusSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    const focus = HTMLElement.prototype.focus;
    focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) focus.call(this, options);
    });
  });
  afterEach(() => focusSpy.mockRestore());

  test('with an unsaved edit behind the panel, Ctrl+S sends no save; after the close it saves', async () => {
    const { user, api } = await openDocument('Mine\n', { search: searchAnswer });
    caretAt('Mine');
    typeText('!');
    await user.click(headerSearch());
    await panel();
    await user.keyboard('{Control>}s{/Control}');
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(api.saves).toHaveLength(0);
    expect(docText()).toBe('Mine!\n');
    await user.keyboard('{Control>}s{/Control}');
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
  });

  test('the view behind stays mounted and reads nothing again when the panel opens and closes', async () => {
    const { user, api } = await openDocument('Mine\n', { search: searchAnswer });
    const editor = screen.getByTestId('editor');
    const reads = api.requests.filter((r) => r.path.startsWith('/api/documents')).length;
    await user.click(headerSearch());
    await panel();
    await user.click(within(await panel()).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(screen.getByTestId('editor')).toBe(editor);
    expect(api.requests.filter((r) => r.path.startsWith('/api/documents')).length).toBe(reads);
  });

  test.each([
    ['another document', 'library/docs/b.md', OTHER],
    ['the open document', 'library/docs/a.md', REF],
  ])('following %s from the panel closes the open library tray', async (_kind, name, ref) => {
    const { user } = await openDocument('Mine\n', { files: { [OTHER]: 'Other\n' }, search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    expect(tray()).toHaveAttribute('data-state', 'open');
    await user.click(headerSearch());
    await user.type(within(await panel()).getByRole('textbox', { name: 'Words to find' }), 'doc{Enter}');
    await user.click(await result(name));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(ref)}`);
    expect(tray()).toHaveAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ref === REF ? 'a.md' : 'b.md'));
    // The focus moves nowhere: not to the header's button, and not into the closed tray.
    expect(headerSearch()).not.toHaveFocus();
    expect(tray().contains(document.activeElement)).toBe(false);
  });

  test.each(['button', 'Escape'] as const)('a close by the %s leaves the tray as it was', async (how) => {
    const { user } = await openDocument('Mine\n', { search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    await user.click(headerSearch());
    const d = await panel();
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(tray()).toHaveAttribute('data-state', 'open');
    await vi.waitFor(() => expect(headerSearch()).toHaveFocus());
  });

  test('a Ctrl+click on a document result, which opens a new tab, leaves the panel and the tray alone', async () => {
    const { user } = await openDocument('Mine\n', { search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    await user.click(headerSearch());
    await user.type(within(await panel()).getByRole('textbox', { name: 'Words to find' }), 'doc{Enter}');
    const link = await result('library/docs/a.md');
    // jsdom would follow the click in this tab; a browser opens a new one.
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener('click', stop);
    try {
      fireEvent.click(link, { ctrlKey: true });
    } finally {
      document.removeEventListener('click', stop);
    }
    expect(await panel()).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(tray()).toHaveAttribute('data-state', 'open');
  });

  test('Back from an unsaved document to a search over another shows the panel; closing it shows the question with the edit still there', async () => {
    mockApi({ files: { [REF]: 'Mine\n', [OTHER]: 'Other\n' }, search: searchAnswer });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(OTHER)}&search=doc`);
    await panel();
    await user.click(await result('library/docs/a.md'));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    await vi.waitFor(() => expect(docText()).toBe('Mine\n'));
    caretAt('Mine');
    typeText('!');
    act(() => window.history.back());
    const d = await panel();
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(OTHER)}&search=doc`);
    // The question waits behind the panel, out of reach, and gets no key.
    const question = await screen.findByRole('dialog', { name: 'Save changes to a.md?' });
    expect(question.closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
    expect(question.contains(document.activeElement)).toBe(false);
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(OTHER)}`);
    expect(screen.getByRole('dialog', { name: 'Save changes to a.md?' })).toBe(question);
    expect(question.closest('[inert]')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    // R-4: the focus goes to the header's Search button, and the question can then be answered.
    await vi.waitFor(() => expect(headerSearch()).toHaveFocus());
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docText()).toBe('Mine!\n');
  });
});

describe('an address by the id of a library document', () => {
  const ID = '5b1d0000-0000-4000-8000-0000000000aa';
  const PATH = 'git/library/strategy/v11.0/prd.md';
  const files = {
    [PATH]: { bytes: enc('The PRD\n'), id: ID, status: status({ id: ID, status: 'Draft' }) },
    'git/library/strategy/other.md': 'Other\n',
  };
  // The reads of a document's content: not its status, and not the list "By status" (Documents by Status REQ-12).
  const reads = (api: ReturnType<typeof mockApi>) =>
    api.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/api/documents/') && !r.path.endsWith('/status') && r.path !== '/api/documents/by-status');

  test('opens the file, with its path as the opened ref, its tree entry selected, and one read of its content', async () => {
    const api = mockApi({ files });
    renderApp(`#/documents?ref=${ID}&list=folders`);
    await screen.findByTestId('editor');
    expect(docText()).toBe('The PRD\n');
    const tree = screen.getByRole('navigation', { name: 'Documents' });
    expect(within(tree).getByRole('button', { name: /prd\.md/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('title', PATH);
    expect(within(tree).getByRole('button', { name: 'v11.0/' })).toHaveAttribute('aria-expanded', 'true');
    // Let any loop show itself: the document is read once.
    await new Promise((r) => setTimeout(r, 200));
    expect(reads(api).map((r) => decodeURIComponent(r.path))).toEqual([`/api/documents/${PATH}`]);
  });

  test('saves under the path, and opening the same file from the tree afterwards reads nothing again', async () => {
    const api = mockApi({ files });
    const user = renderApp(`#/documents?ref=${ID}&list=folders`);
    await screen.findByTestId('editor');
    const tree = screen.getByRole('navigation', { name: 'Documents' });
    await user.click(within(tree).getByRole('button', { name: /prd\.md/ }));
    await new Promise((r) => setTimeout(r, 100));
    expect(reads(api)).toHaveLength(1);
    expect(docText()).toBe('The PRD\n');
    caretAt('The PRD');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await vi.waitFor(() => expect(api.lastSave(PATH)).toBe('The PRD!\n'));
  });

  test('the id address of the open document reads nothing again, and another document chosen afterwards replaces it', async () => {
    const api = mockApi({ files });
    const user = renderApp(`#/documents?ref=${ID}&list=folders`);
    await screen.findByTestId('editor');
    window.location.hash = `#/documents?ref=${ID}&list=folders`;
    await new Promise((r) => setTimeout(r, 100));
    expect(reads(api)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /other\.md/ }));
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
    expect(screen.getByRole('button', { name: /other\.md/ })).toHaveAttribute('aria-current', 'true');
  });

  test('an unknown value keeps the message that the document is not in the library', async () => {
    mockApi({ files });
    renderApp('#/documents?ref=no-such-id');
    expect(await screen.findByRole('alert')).toHaveTextContent('no-such-id is not in the library.');
    expect(screen.queryByTestId('editor')).toBeNull();
  });

  test('an id equal to a path does not take the id of another file: the path wins', async () => {
    mockApi({ files: { ...files, 'git/library/docs/x.md': { bytes: enc('By path\n'), id: 'x-id' }, 'git/library/docs/y.md': { bytes: enc('By id\n'), id: 'git/library/docs/x.md' } } });
    renderApp(`#/documents?ref=${encodeURIComponent('git/library/docs/x.md')}`);
    await screen.findByTestId('editor');
    expect(docText()).toBe('By path\n');
  });

  test('follows the address that the PRD review panel and the document modal make to the document', async () => {
    const { formatRoute } = await import('../route');
    const hash = formatRoute({ view: 'documents', ref: ID });
    mockApi({ files });
    renderApp(hash.startsWith('#') ? hash : `#${hash}`);
    await screen.findByTestId('editor');
    expect(docText()).toBe('The PRD\n');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Documents opens with the list by status (Documents by Status REQ-11, REQ-12, REQ-13)', () => {
  const PLAN = 'git/library/strategy/plan.md';
  const files = { [PLAN]: 'Plan\n', [REF]: 'Mine\n' };
  const LIST: DocumentsByStatusList = {
    ...EMPTY_DOCUMENTS_BY_STATUS,
    groups: EMPTY_DOCUMENTS_BY_STATUS.groups.map((g) =>
      g.status === 'Draft' ? { ...g, documents: [{ id: 'p1', ref: PLAN, title: 'The plan', type: 'Feature Specification', prdTitle: null }] } : g,
    ),
  };
  const WORK = [{ id: 'w1', project: 'alpha', type: 'story', display_name: 'Story one', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 2 }];
  const byStatusReads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/documents/by-status').length;
  const tray = () => screen.getByRole('complementary', { name: 'Library' });
  const choice = (name: 'By status' | 'Folders') => screen.getByRole('button', { name });

  test('the view opens with "By status"; the folder tree is hidden and one click away', async () => {
    mockApi({ files, documentsByStatus: LIST });
    renderApp('#/documents');
    const list = await screen.findByRole('navigation', { name: 'Documents by status' });
    expect(await within(list).findByRole('button', { name: 'The plan' })).toBeInTheDocument();
    expect(choice('By status')).toHaveAttribute('aria-pressed', 'true');
    expect(choice('Folders')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('navigation', { name: 'Documents' })).toBeNull();
    // The control sits in the library column with the list, so a phone has it in the tray.
    expect(within(tray()).getByRole('group', { name: 'List' })).toContainElement(choice('Folders'));
  });

  test('the choice is in the address, with the open document kept, and both lists keep their state across a change', async () => {
    mockApi({ files, documentsByStatus: LIST });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    const list = await screen.findByRole('navigation', { name: 'Documents by status' });
    const draft = within(list).getByRole('button', { name: /Draft/ });
    await user.click(draft);
    expect(draft).toHaveAttribute('aria-expanded', 'false');
    await user.click(choice('Folders'));
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}&list=folders`);
    expect(choice('Folders')).toHaveAttribute('aria-pressed', 'true');
    const tree = screen.getByRole('navigation', { name: 'Documents' });
    const strategy = within(tree).getByRole('button', { name: 'strategy/' });
    const before = strategy.getAttribute('aria-expanded');
    await user.click(strategy);
    expect(screen.queryByRole('navigation', { name: 'Documents by status' })).toBeNull();
    await user.click(choice('By status'));
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}`);
    // The same elements, not a second rendering: the closed group stays closed and the folder keeps its state.
    expect(screen.getByRole('navigation', { name: 'Documents by status' })).toBe(list);
    expect(draft).toHaveAttribute('aria-expanded', 'false');
    await user.click(choice('Folders'));
    expect(screen.getByRole('navigation', { name: 'Documents' })).toBe(tree);
    expect(strategy.getAttribute('aria-expanded')).not.toBe(before);
    expect(docText()).toBe('Mine\n');
  });

  test('Back returns to the earlier list, and an unsaved edit survives each change', async () => {
    mockApi({ files, documentsByStatus: LIST });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    await vi.waitFor(() => expect(docText()).toBe('Mine\n'));
    caretAt('Mine');
    typeText('!');
    const edited = () => {
      expect(docText()).toBe('Mine!\n');
      expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).toBeNull();
    };
    await user.click(choice('Folders'));
    expect(choice('Folders')).toHaveAttribute('aria-pressed', 'true');
    edited();
    act(() => window.history.back());
    await vi.waitFor(() => expect(choice('By status')).toHaveAttribute('aria-pressed', 'true'));
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}`);
    expect(screen.getByRole('navigation', { name: 'Documents by status' })).toBeInTheDocument();
    edited();
  });

  test('a title in the list opens its document, keeps the choice out of the address, and closes the tray', async () => {
    mockApi({ files, documentsByStatus: LIST });
    const user = renderApp('#/documents');
    const list = await screen.findByRole('navigation', { name: 'Documents by status' });
    expect(tray()).toHaveAttribute('data-state', 'open');
    await user.click(await within(list).findByRole('button', { name: 'The plan' }));
    await vi.waitFor(() => expect(docText()).toBe('Plan\n'));
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(PLAN)}`);
    expect(tray()).toHaveAttribute('data-state', 'closed');
    expect(within(list).getByRole('button', { name: 'The plan' })).toHaveAttribute('aria-current', 'true');
  });

  test('the list is read when the view opens, again after a visit to another view, and not while the view is behind another', async () => {
    const api = mockApi({ files, workItems: WORK });
    const user = renderApp('#/documents');
    await screen.findByRole('navigation', { name: 'Documents by status' });
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(1));
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await screen.findByRole('heading', { name: 'Overview' });
    await new Promise((r) => setTimeout(r, 50));
    expect(byStatusReads(api)).toBe(1);
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(2));
    // The click that opened the view reads once, not a second time for the click itself.
    await new Promise((r) => setTimeout(r, 50));
    expect(byStatusReads(api)).toBe(2);
  });

  test('a click on the menu link of the view already open reads the list again and opens the tray', async () => {
    const api = mockApi({ files });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(1));
    expect(tray()).toHaveAttribute('data-state', 'closed');
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(2));
    expect(window.location.hash).toBe('#/documents');
    expect(tray()).toHaveAttribute('data-state', 'open');
    // Another click on the present address fires no hashchange, and still reads.
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(3));
    expect(docText()).toBe('Mine\n');
  });

  test('Back to the address of the open document closes the tray that the menu link opened', async () => {
    mockApi({ files });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    await vi.waitFor(() => expect(window.location.hash).toBe('#/documents'));
    expect(tray()).toHaveAttribute('data-state', 'open');
    act(() => window.history.back());
    await vi.waitFor(() => expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}`));
    await vi.waitFor(() => expect(tray()).toHaveAttribute('data-state', 'closed'));
    expect(docText()).toBe('Mine\n');
  });

  test('a link to the document already open closes the tray, and reads the list again', async () => {
    const api = mockApi({ files });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(1));
    await user.click(screen.getByRole('button', { name: 'Library' }));
    expect(tray()).toHaveAttribute('data-state', 'open');
    const link = document.createElement('a');
    link.href = `#/documents?ref=${encodeURIComponent(REF)}`;
    link.textContent = 'The open document';
    document.body.append(link);
    try {
      await user.click(link);
    } finally {
      link.remove();
    }
    expect(tray()).toHaveAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(2));
  });

  test('closing a work item modal over the view reads the list again, and the view reads nothing of it while covered', async () => {
    const api = mockApi({ files, workItems: WORK });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}&item=w1`);
    const dialog = await screen.findByRole('dialog');
    await new Promise((r) => setTimeout(r, 50));
    // Behind the modal the view reads nothing of the list.
    expect(byStatusReads(api)).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(1));
  });

  test('a set status and a merge read the list again', async () => {
    const api = mockApi({ files: { [REF]: { bytes: new TextEncoder().encode('Mine\n'), id: 'd1', status: status() } } });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(REF)}`);
    await screen.findByTestId('editor');
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(1));
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    await user.selectOptions(within(panel).getByRole('combobox'), 'WIP');
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(2));
    await user.click(within(screen.getByRole('region', { name: 'Merge to main' })).getByRole('button', { name: 'Merge library to main' }));
    await vi.waitFor(() => expect(byStatusReads(api)).toBe(3));
  });

  test('a failed read says so and offers Try again', async () => {
    const api = mockApi({ files });
    api.on((req) => (req.path === '/api/documents/by-status' ? { status: 500, body: { error: 'boom' } } : undefined));
    renderApp('#/documents');
    const list = await screen.findByRole('navigation', { name: 'Documents by status' });
    expect(await within(list).findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('the start of a build on the page of its brief (Reshape Features REQ-16)', () => {
  const APPROVED = 'git/library/strategy/approved-brief.md';
  const WAITING = 'git/library/strategy/waiting-brief.md';
  const SPEC = 'git/library/strategy/spec.md';
  const OFFERED: BuildStart = {
    offered: true,
    missing: null,
    approval: 'Approved by Vertair Manager.',
    covers: [
      { key: 'f1', name: 'First Feature', state: 'planned', status: 'Audited' },
      { key: 'f2', name: 'Second Feature', state: 'planned', status: 'Audited' },
    ],
    task: null,
  };
  const WAITS: BuildStart = { ...OFFERED, offered: false, missing: 'This build brief is not approved yet, or its approval is not merged.', approval: null };
  const files = {
    [APPROVED]: { bytes: enc('Approved\n'), id: 'b1', status: status({ id: 'b1', documentType: 'Build Brief', status: null }) },
    [WAITING]: { bytes: enc('Waiting\n'), id: 'b2', status: status({ id: 'b2', documentType: 'Build Brief', status: null }) },
    [SPEC]: { bytes: enc('Spec\n'), id: 's1', status: status({ id: 's1', documentType: 'Feature Specification', status: 'Audited' }) },
  };
  const WORK = [{ id: 'w1', project: 'alpha', type: 'story', display_name: 'Story one', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 2 }];
  const answers: Record<string, BuildStart> = { b1: OFFERED, b2: WAITS };
  const reads = (api: ReturnType<typeof mockApi>, id = 'b1') => api.requests.filter((r) => r.method === 'GET' && r.path === `/api/build-briefs/${id}/start`).length;
  const start = () => document.querySelector<HTMLElement>('[data-field="start"]');
  const open = async (ref: string, extra: Parameters<typeof mockApi>[0] = {}, hash = '') => {
    const api = mockApi({ files, workItems: WORK, buildStart: (id) => answers[id], ...extra });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(ref)}${hash}`);
    await screen.findByTestId('editor');
    return { api, user };
  };

  test('an approved brief shows the list and "Start this build" directly under the document status', async () => {
    const { api } = await open(APPROVED);
    const button = await screen.findByRole('button', { name: START_LABEL });
    const status = screen.getByRole('region', { name: 'Facts in Vertair' });
    expect(status.nextElementSibling).toBe(start());
    expect(start()).toContainElement(button);
    expect(within(start()!).getByRole('link', { name: 'First Feature' })).toHaveAttribute('href', '#/features?open=f1');
    expect(reads(api)).toBe(1);
  });

  test('of an approved brief, a brief that waits and a specification, only the first has the button', async () => {
    const { user, api } = await open(APPROVED);
    await screen.findByRole('button', { name: START_LABEL });
    await showFolders(user);
    await user.click(screen.getByRole('button', { name: /waiting-brief\.md/ }));
    expect(await screen.findByText(WAITS.missing!)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
    await user.click(screen.getByRole('button', { name: /spec\.md/ }));
    await vi.waitFor(() => expect(docText()).toBe('Spec\n'));
    await vi.waitFor(() => expect(screen.getByRole('region', { name: 'Facts in Vertair' }).querySelector('[data-field="status"]')).toHaveTextContent('Audited'));
    expect(start()).toBeNull();
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
    expect(reads(api, 's1')).toBe(0);
  });

  test('a document without a record shows no start and reads none', async () => {
    const { api } = await open(REF, { files: { ...files, [REF]: 'Plain\n' } });
    expect(screen.queryByRole('region', { name: 'Facts in Vertair' })).toBeNull();
    expect(start()).toBeNull();
    expect(api.requests.some((r) => r.path.startsWith('/api/build-briefs/'))).toBe(false);
  });

  test('an open confirmation never shows for another brief', async () => {
    const { user } = await open(APPROVED, { buildStart: () => OFFERED });
    await user.click(await screen.findByRole('button', { name: START_LABEL }));
    expect(screen.getByText(TOKENS_TEXT)).toBeInTheDocument();
    await showFolders(user);
    await user.click(screen.getByRole('button', { name: /waiting-brief\.md/ }));
    await vi.waitFor(() => expect(docText()).toBe('Waiting\n'));
    expect(await screen.findByRole('button', { name: START_LABEL })).toBeInTheDocument();
    expect(screen.queryByText(TOKENS_TEXT)).toBeNull();
  });

  test('a set status and a merge read the start again; the open confirmation stays as it was', async () => {
    const { user, api } = await open(APPROVED);
    await user.click(await screen.findByRole('button', { name: START_LABEL }));
    expect(reads(api)).toBe(1);
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(reads(api)).toBe(2));
    await user.click(within(screen.getByRole('region', { name: 'Merge to main' })).getByRole('button', { name: 'Merge library to main' }));
    await vi.waitFor(() => expect(reads(api)).toBe(3));
    expect(screen.getByText(TOKENS_TEXT)).toBeInTheDocument();
  });

  test('the view becoming active again, when a work item modal over it closes, reads the start again', async () => {
    const api = mockApi({ files, workItems: WORK, buildStart: (id) => answers[id] });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(APPROVED)}&item=w1`);
    const dialog = await screen.findByRole('dialog');
    await vi.waitFor(() => expect(reads(api)).toBe(1));
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(reads(api)).toBe(2));
    expect(await screen.findByRole('button', { name: START_LABEL })).toBeInTheDocument();
  });

  test('a failed read shows its sentence and no button, and the document stays usable', async () => {
    const { api, user } = await open(APPROVED, { buildStart: () => ({ status: 500, body: { error: 'boom', message: 'The start cannot be read now.' } }) });
    expect(await within(await vi.waitFor(() => start()!)).findByText('The start cannot be read now.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
    caretAt('Approved');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await vi.waitFor(() => expect(api.lastSave(APPROVED)).toBe('Approved!\n'));
  });
});

describe('the facts in Vertair and the open approval requests (Facts about a Document REQ-11, REQ-12)', () => {
  const OTHER = 'git/library/docs/b.md';
  const registered = (s: Partial<DocumentStatus> = {}) => ({
    [REF]: { bytes: enc('Body\n'), id: 'd1', status: status(s) },
    [OTHER]: { bytes: enc('Other\n'), id: 'd2', status: status({ id: 'd2' }) },
  });
  /** Core sends both facts, here without a value. */
  const NO_FACTS = { documentIdentifier: null, targetVersion: null };
  const panel = () => screen.getByRole('region', { name: 'Facts in Vertair' });
  const notice = () => screen.queryByRole('region', { name: 'Open approval requests' });
  const statusReads = (api: { requests: { method: string; path: string }[] }) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/documents/d1/status').length;
  const WAITING = 'An approval of this document is waiting for anna. A change makes the request unusable.';
  const CHANGED = 'This document changed after the approval was requested. A new approval request is needed.';

  test('a Core that sends no facts gets no form for them', async () => {
    await openDocument('', { files: registered() });
    expect(within(panel()).getByRole('button', { name: 'Set status' })).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: 'Edit facts' })).toBeNull();
  });

  test('a saved fact appears without a second open', async () => {
    const { user, api } = await openDocument('', { files: registered(NO_FACTS) });
    const reads = statusReads(api);
    await user.click(within(panel()).getByRole('button', { name: 'Edit facts' }));
    await user.type(within(panel()).getByLabelText('Target version'), 'v11.1');
    await user.click(within(panel()).getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(within(panel()).getByText('v11.1')).toBeInTheDocument());
    expect(api.factSets).toEqual([{ id: 'd1', body: { targetVersion: 'v11.1' } }]);
    expect(within(panel()).queryByRole('form', { name: 'Edit facts' })).toBeNull();
    // Core's answer is the status: nothing is read again, and the status and the history show it.
    expect(statusReads(api)).toBe(reads);
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    expect(within(panel()).getByRole('list', { name: 'Status history' })).toHaveTextContent('Target version: v11.1 — by');
  });

  test("a refusal keeps the typed value and shows Core's text in the form", async () => {
    const { user } = await openDocument('', {
      files: registered(NO_FACTS),
      factsRefusal: () => ({ status: 409, error: 'DOCUMENT_ID_IN_USE', message: 'Another document has the Document ID FEATURE-SAMPLE.' }),
    });
    await user.click(within(panel()).getByRole('button', { name: 'Edit facts' }));
    await user.type(within(panel()).getByLabelText('Document ID'), 'FEATURE-SAMPLE');
    await user.click(within(panel()).getByRole('button', { name: 'Save' }));
    const form = await within(panel()).findByRole('form', { name: 'Edit facts' });
    await vi.waitFor(() => expect(within(panel()).getByRole('alert')).toHaveTextContent('Another document has the Document ID FEATURE-SAMPLE.'));
    expect(within(form).getByLabelText('Document ID')).toHaveValue('FEATURE-SAMPLE');
  });

  test('the notice shows after the open, says the other sentence after a save, and goes after the next read; saving stays possible', async () => {
    let answer: Partial<DocumentStatus> = { openApprovals: [{ workItem: 'w1', assignee: 'anna', changed: false }] };
    const { user, api, save } = await openDocument('', { files: registered(answer) });
    expect(notice()).toHaveTextContent(WAITING);
    expect(within(notice()!).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', expect.stringContaining('w1'));
    api.on((req) => (req.method === 'GET' && req.path === '/api/documents/d1/status' ? { status: 200, body: status(answer) } : undefined));
    answer = { openApprovals: [{ workItem: 'w1', assignee: 'anna', changed: true }] };
    caretAt('Body');
    typeText('!');
    expect(await save()).toBe('Body!\n');
    await vi.waitFor(() => expect(notice()).toHaveTextContent(CHANGED));
    expect(within(notice()!).getByRole('link', { name: 'Open the request' })).toBeInTheDocument();
    // The request is answered; the next read, after a set status here, ends the notice.
    answer = { openApprovals: [] };
    await user.click(within(panel()).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(notice()).toBeNull());
  });

  test('several open requests show one line each, the oldest first', async () => {
    await openDocument('', {
      files: registered({ openApprovals: [{ workItem: 'w1', assignee: 'anna', changed: false }, { workItem: 'w2', assignee: 'bob', changed: true }] }),
    });
    const items = within(notice()!).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([`${WAITING} Open the request`, `${CHANGED} Open the request`]);
  });

  test('another document closes the facts again', async () => {
    const { user } = await openDocument('', { files: registered({ targetVersion: 'v11.1' }) });
    const toggle = () => within(panel()).getByRole('button', { name: /^Facts in Vertair: / });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    await showFolders(user);
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    await vi.waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('b.md'));
    await vi.waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'false'));
    expect(within(panel()).queryByText('v11.1')).toBeNull();
  });

  test('a document without a record has neither the line nor the notice', async () => {
    await openDocument('Plain\n');
    expect(screen.queryByRole('region', { name: 'Facts in Vertair' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Facts in Vertair/ })).toBeNull();
    expect(notice()).toBeNull();
  });

  test('with the facts form open and a value typed, a save of the text keeps the form and the value, and the notice stays during the read', async () => {
    const { user, api, save } = await openDocument('', { files: registered({ ...NO_FACTS, openApprovals: [{ workItem: 'w1', assignee: 'anna', changed: false }] }) });
    await user.click(within(panel()).getByRole('button', { name: 'Edit facts' }));
    await user.type(within(panel()).getByLabelText('Target version'), 'v12');
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let reading = false;
    api.on(async (req) => {
      if (req.method !== 'GET' || req.path !== '/api/documents/d1/status') return undefined;
      reading = true;
      await held;
      return { status: 200, body: status({ ...NO_FACTS, openApprovals: [{ workItem: 'w1', assignee: 'anna', changed: true }] }) };
    });
    caretAt('Body');
    typeText('!');
    await save();
    await vi.waitFor(() => expect(reading).toBe(true));
    // The status is read again: the status shows "…", while the notice, the form and the typed value stay.
    expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('…');
    expect(notice()).toHaveTextContent(WAITING);
    expect(within(panel()).getByLabelText('Target version')).toHaveValue('v12');
    release();
    await vi.waitFor(() => expect(notice()).toHaveTextContent(CHANGED));
    expect(within(panel()).getByLabelText('Target version')).toHaveValue('v12');
  });
});

/** The projects saved with the status route (Shared Library REQ-05). The library here has a name of its own in the names. */
describe('the projects of the open document', () => {
  const shared = (s: Partial<DocumentStatus> = {}) =>
    status({ documentType: 'Major-version PRD', severalProjects: true, projects: ['alpha', 'beta'], projectMissing: false, projectChoices: ['alpha', 'beta'], projectsHistory: [], ...s });
  const panel = () => screen.getByRole('region', { name: 'Facts in Vertair' });
  const projects = () => panel().querySelector('[data-field="projects"]');
  const posts = (api: ReturnType<typeof mockApi>, answer: (body: Record<string, unknown>) => { status: number; body: object }) => {
    const bodies: Record<string, unknown>[] = [];
    let listings = 0;
    api.on((req) => {
      if (req.method === 'GET' && req.path === '/api/documents') listings += 1;
      if (req.method === 'POST' && /^\/api\/documents\/[^/]+\/status$/.test(req.path)) {
        const body = JSON.parse(String(req.body)) as Record<string, unknown>;
        bodies.push(body);
        return answer(body);
      }
      return undefined;
    });
    return { bodies, listings: () => listings };
  };

  test('exchanging the first project sends only the projects and shows the new answer, and the listing is read again', async () => {
    const { user, api } = await openDocument('Body\n', { files: { [REF]: { bytes: enc('Body\n'), id: 'd1', status: shared() } } });
    await vi.waitFor(() => expect(projects()).toHaveTextContent(/^alpha, beta$/));
    const sent = posts(api, (body) => ({ status: 200, body: shared({ projects: body.projects as string[] }) }));
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    await user.click(within(panel()).getByRole('button', { name: 'Make beta first' }));
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    await vi.waitFor(() => expect(projects()).toHaveTextContent(/^beta, alpha$/));
    expect(sent.bodies).toEqual([{ projects: ['beta', 'alpha'] }]);
    await vi.waitFor(() => expect(sent.listings()).toBeGreaterThan(0));
    expect(within(panel()).queryByRole('button', { name: 'Save projects' })).toBeNull();
    expect(within(panel()).queryByRole('alert')).toBeNull();
  });

  test('a refusal PROJECT_IN_USE shows Core\'s message in the panel and keeps the choice and the projects', async () => {
    const { user, api } = await openDocument('Body\n', { files: { [REF]: { bytes: enc('Body\n'), id: 'd1', status: shared() } } });
    await vi.waitFor(() => expect(projects()).toHaveTextContent(/^alpha, beta$/));
    const message = 'beta is in use by the specifications "Search", "Export".';
    const sent = posts(api, () => ({ status: 409, body: { error: 'PROJECT_IN_USE', message } }));
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'beta' }));
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    expect(await within(panel()).findByRole('alert')).toHaveTextContent(message);
    expect(sent.bodies).toEqual([{ projects: ['alpha'] }]);
    expect(within(panel()).getByRole('checkbox', { name: 'alpha' })).toBeChecked();
    expect(within(panel()).getByRole('checkbox', { name: 'beta' })).not.toBeChecked();
    expect(projects()).toHaveTextContent(/^alpha, beta$/);
  });

  test('with one project the open document shows no project and no control', async () => {
    await openDocument('Body\n', { files: { [REF]: { bytes: enc('Body\n'), id: 'd1', status: shared({ severalProjects: false, projects: ['alpha'], projectChoices: ['alpha'] }) } } });
    await vi.waitFor(() => expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('Draft'));
    expect(projects()).toBeNull();
    expect(within(panel()).queryByRole('button', { name: 'Change projects' })).toBeNull();
    expect(panel().textContent).not.toMatch(/alpha|project/i);
  });
});

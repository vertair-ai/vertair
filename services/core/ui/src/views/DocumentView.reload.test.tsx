import { configure, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument, type MockApi } from '../testing/mockApi';
import { at, caretAt, docText, editorView, selectText, type as typeText } from '../testing/editor';
import { createCommentThread, editThreadMessage, formatCommentMarker, serializeCommentThread } from '../comment-threads';
import type { DocumentStatus } from '../platform/library';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const REF = 'git/library/docs/a.md';
const DOC_PATH = '/api/documents/git/library/docs/a.md';
const enc = (s: string) => new TextEncoder().encode(s);
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const registered = (text: string) => ({ [REF]: { bytes: enc(text), id: 'd1', status: status() } });

const reloadButton = () => screen.getByRole('button', { name: /^(Reload|Reloading…)$/ });
const reads = (api: MockApi, path = DOC_PATH) => api.requests.filter((r) => r.method === 'GET' && r.path === path).length;
const unsaved = () => screen.queryByLabelText('unsaved changes');
const caret = () => editorView().state.selection.main.head;

/** Holds back the answers of matching calls until `release` is called; `fail` makes them a refusal. */
function hold(api: MockApi, matches: (r: { method: string; path: string }) => boolean) {
  let release!: (fail?: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = (fail = false) => resolve(fail);
  });
  api.on(async (req) => {
    if (!matches(req)) return undefined;
    const fail = await gate;
    return fail ? { status: 500, body: { error: 'no room' } } : undefined;
  });
  return { release };
}

describe('Reload (Document UI Improvement REQ-08)', () => {
  test('the button stands directly after Save', async () => {
    await openDocument('Alpha\n');
    const save = screen.getByRole('button', { name: 'Save document' });
    expect(save.nextElementSibling).toBe(reloadButton());
    expect(reloadButton()).toHaveTextContent(/^Reload$/);
  });

  test('8.1: a clean document that another session changed shows the new text and status, keeps the caret, and is clean', async () => {
    const { user, api } = await openDocument('', { files: registered('Alpha\nBeta\n') });
    caretAt('Beta', 2);
    const before = caret();
    api.changeBehind(REF, 'Alpha!\nBeta\n');
    api.files.get(REF)!.status = status({ status: 'WIP' });
    await user.click(reloadButton());
    // No question for a clean document.
    await vi.waitFor(() => expect(docText()).toBe('Alpha!\nBeta\n'));
    expect(screen.queryByRole('dialog')).toBeNull();
    // The caret stays at the same character, which moved one place on.
    expect(caret()).toBe(before + 1);
    expect(caret()).toBe(at('Beta') + 2);
    const panel = screen.getByRole('region', { name: 'Facts in Vertair' });
    await vi.waitFor(() => expect(panel.querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
    expect(unsaved()).toBeNull();
    await vi.waitFor(() => expect(reloadButton()).toHaveTextContent(/^Reload$/));
    expect(reloadButton()).toBeEnabled();
    // The list "By status" is read again too.
    expect(api.requests.filter((r) => r.path === '/api/documents/by-status').length).toBeGreaterThanOrEqual(2);
  });

  test('8.2: one undo after the reload brings the earlier text back, unsaved, and a save writes it without a question', async () => {
    const { user, api, save } = await openDocument('Alpha\n');
    api.changeBehind(REF, 'Theirs\n');
    await user.click(reloadButton());
    await vi.waitFor(() => expect(docText()).toBe('Theirs\n'));
    expect(unsaved()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(docText()).toBe('Alpha\n');
    expect(unsaved()).toBeInTheDocument();
    expect(await save()).toBe('Alpha\n');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('8.3: with unsaved text the question opens with the focus on Cancel, and Enter changes nothing', async () => {
    const { user, api } = await openDocument('Mine\n');
    caretAt('Mine');
    typeText('!');
    api.changeBehind(REF, 'Theirs\n');
    const before = reads(api);
    await user.click(reloadButton());
    const dialog = await screen.findByRole('dialog', { name: 'Reload a.md?' });
    expect(dialog).toHaveTextContent('Your unsaved changes will be discarded and the file read again from its source.');
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Discard and reload']);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(unsaved()).toBeInTheDocument();
    expect(reads(api)).toBe(before);
    // Escape answers Cancel too; "Discard and reload" reads the file.
    await user.click(reloadButton());
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    await user.click(reloadButton());
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard and reload' }));
    await vi.waitFor(() => expect(docText()).toBe('Theirs\n'));
    expect(unsaved()).toBeNull();
  });

  test('8.4: a read that fails keeps the text, the caret and the unsaved sign, and shows the error', async () => {
    const { user, api } = await openDocument('Mine\n');
    caretAt('Mine');
    typeText('!');
    const before = caret();
    api.on((req) => (req.method === 'GET' && req.path === DOC_PATH ? { status: 500, body: { error: 'disk failed' } } : undefined));
    await user.click(reloadButton());
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard and reload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('disk failed');
    expect(docText()).toBe('Mine!\n');
    expect(caret()).toBe(before);
    expect(unsaved()).toBeInTheDocument();
    expect(reloadButton()).toHaveTextContent(/^Reload$/);
  });

  test('8.7: a reload that changes a comment block puts the new block in the text', async () => {
    const thread = createCommentThread('bob', 'First words', 'Alpha');
    const text = `${formatCommentMarker(thread.id)}Alpha\n\n${serializeCommentThread(thread)}\n`;
    const { user, api } = await openDocument(text);
    expect(docText()).toBe(text);
    const changed = editThreadMessage(text, { id: thread.id, ordinal: 0 }, 'Second words');
    expect(changed).not.toBe(text);
    api.changeBehind(REF, changed);
    await user.click(reloadButton());
    await vi.waitFor(() => expect(docText()).toBe(changed));
    expect(docText()).toContain('Second words');
    expect(unsaved()).toBeNull();
  });

  test.each([['Cancel', 'Alpha!\n', true], ['Discard and reload', 'Theirs\n', false]])(
    'text typed while the document is read asks the question, and "%s" is followed',
    async (answer, text, stays) => {
      const { user, api } = await openDocument('Alpha\n');
      api.changeBehind(REF, 'Theirs\n');
      const { release } = hold(api, (r) => r.method === 'GET' && r.path === DOC_PATH);
      await user.click(reloadButton());
      await vi.waitFor(() => expect(reloadButton()).toHaveTextContent('Reloading…'));
      caretAt('Alpha');
      typeText('!');
      release();
      const dialog = await screen.findByRole('dialog');
      expect(docText()).toBe('Alpha!\n');
      await user.click(within(dialog).getByRole('button', { name: answer }));
      await vi.waitFor(() => expect(reloadButton()).toHaveTextContent('Reload'));
      expect(docText()).toBe(text);
      expect(unsaved() !== null).toBe(stays);
    },
  );

  test('an answer that arrives after another document was opened is dropped', async () => {
    const { user, api } = await openDocument('Alpha\n', { files: { 'git/library/docs/b.md': 'Other\n' } });
    api.changeBehind(REF, 'Theirs\n');
    const { release } = hold(api, (r) => r.method === 'GET' && r.path === DOC_PATH);
    await user.click(reloadButton());
    await vi.waitFor(() => expect(reloadButton()).toHaveTextContent('Reloading…'));
    expect(reloadButton()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Folders' }));
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(docText()).toBe('Other\n');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(unsaved()).toBeNull();
  });

  test('a document that is gone is named, and the text stays', async () => {
    const { user, api } = await openDocument('Mine\n');
    api.files.delete(REF);
    await user.click(reloadButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('a.md is not in the library.');
    expect(docText()).toBe('Mine\n');
  });

  test('a reload during a save waits until the save has ended', async () => {
    const { user, api } = await openDocument('Mine\n');
    const { release } = hold(api, (r) => r.method === 'PUT');
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await vi.waitFor(() => expect(api.requests.some((r) => r.method === 'PUT')).toBe(true));
    const before = reads(api);
    await user.click(reloadButton());
    await new Promise((r) => setTimeout(r, 50));
    expect(reads(api)).toBe(before);
    expect(screen.queryByRole('dialog')).toBeNull();
    release();
    // The save made the text clean, so the reload asks nothing.
    await vi.waitFor(() => expect(reads(api)).toBe(before + 1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    await vi.waitFor(() => expect(unsaved()).toBeNull());
  });

  test('a comment being written stays, and sending it after the text changed gives the present refusal', async () => {
    const { user, api } = await openDocument('The estimate holds.\n');
    selectText('estimate');
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'Source?');
    api.changeBehind(REF, 'The estimate holds through Q3.\n');
    await user.click(reloadButton());
    await vi.waitFor(() => expect(docText()).toBe('The estimate holds through Q3.\n'));
    expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('Source?');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The document changed while you were writing; start the comment again.');
  });

  test('a file that is no longer text opens as it would from the library, with its size and the download', async () => {
    const { user, api } = await openDocument('Alpha\n');
    const f = api.files.get(REF)!;
    f.bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x81]);
    f.etag = 'changed';
    await user.click(reloadButton());
    expect(await screen.findByText(/a\.md is not UTF-8 text \(4 bytes\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download it' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor')).toBeNull();
  });
});

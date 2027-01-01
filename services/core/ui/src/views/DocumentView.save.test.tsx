import { configure, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument, type MockApi } from '../testing/mockApi';
import { docText, caretAt, type as typeText } from '../testing/editor';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const REF = 'git/library/docs/a.md';
const OTHER = { 'git/library/docs/b.md': 'Other\n' };

/** The PUTs the page sent to `ref`, answered or not. */
const puts = (api: MockApi, ref = REF) => api.requests.filter((r) => r.method === 'PUT' && r.path === `/api/documents/${ref.split('/').map(encodeURIComponent).join('/')}`);

/**
 * Holds back the answer of the first save until `release` is called; `fail` makes it a refusal instead of the save. Later
 * saves are answered at once.
 */
function holdFirstSave(api: MockApi) {
  let release!: (fail?: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = (fail = false) => resolve(fail);
  });
  let first = true;
  api.on(async (req) => {
    if (req.method !== 'PUT' || !first) return undefined;
    first = false;
    const fail = await gate;
    return fail ? { status: 500, body: { error: 'no room' } } : undefined;
  });
  return { release };
}

const saveButton = () => screen.getByRole('button', { name: 'Save document' });

describe('one save at a time (REQ-05)', () => {
  test('5.1: a letter typed and two saves during a save send exactly one more save after the answer, with the newest text and the new version mark', async () => {
    const { user, api } = await openDocument('Mine\n');
    const { release } = holdFirstSave(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await vi.waitFor(() => expect(puts(api)).toHaveLength(1));
    expect(saveButton()).toHaveTextContent('Saving…');
    typeText('?');
    await user.click(saveButton());
    await user.click(saveButton());
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(puts(api)).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(api.saves).toHaveLength(2));
    // Give a stray third save the time to go out.
    await new Promise((r) => setTimeout(r, 50));
    expect(puts(api)).toHaveLength(2);
    expect(api.saves.map((s) => s.text)).toEqual(['Mine!\n', 'Mine!?\n']);
    // The second save carries the version mark that Core returned for the first: Core accepted it.
    expect(api.saves[1].ifMatch).not.toBe(api.saves[0].ifMatch);
    expect(new TextDecoder().decode(api.files.get(REF)!.bytes)).toBe('Mine!?\n');
    await vi.waitFor(() => expect(saveButton()).toHaveTextContent(/^Saved$/));
  });

  test('5.2: the same steps open no question about a changed document', async () => {
    const { user, api } = await openDocument('Mine\n');
    const { release } = holdFirstSave(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await vi.waitFor(() => expect(puts(api)).toHaveLength(1));
    typeText('?');
    await user.click(saveButton());
    await user.click(saveButton());
    release();
    await vi.waitFor(() => expect(api.saves).toHaveLength(2));
    await vi.waitFor(() => expect(screen.queryByLabelText('unsaved changes')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('5.3: text typed during a save, with no second save, stays unsaved', async () => {
    const { user, api } = await openDocument('Mine\n');
    const { release } = holdFirstSave(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await vi.waitFor(() => expect(puts(api)).toHaveLength(1));
    typeText('?');
    release();
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
    await vi.waitFor(() => expect(saveButton()).toHaveTextContent(/^Save$/));
    expect(api.saves[0].text).toBe('Mine!\n');
    expect(docText()).toBe('Mine!?\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(puts(api)).toHaveLength(1);
  });

  test('5.4: when the first save fails, no second save goes out, the error shows and the text stays unsaved', async () => {
    const { user, api } = await openDocument('Mine\n');
    const { release } = holdFirstSave(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await vi.waitFor(() => expect(puts(api)).toHaveLength(1));
    typeText('?');
    await user.click(saveButton());
    release(true);
    expect(await screen.findByRole('alert')).toHaveTextContent('no room');
    await new Promise((r) => setTimeout(r, 50));
    expect(puts(api)).toHaveLength(1);
    expect(api.saves).toHaveLength(0);
    expect(docText()).toBe('Mine!?\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(saveButton()).toHaveTextContent(/^Save$/);
  });

  test('5.5: "Save" in the question about unsaved changes during a save opens the next document only after the newest text is saved', async () => {
    const { user, api } = await openDocument('Mine\n', { files: OTHER });
    const { release } = holdFirstSave(api);
    await user.click(screen.getByRole('button', { name: 'Folders' }));
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await vi.waitFor(() => expect(puts(api)).toHaveLength(1));
    typeText('?');
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    const question = await screen.findByRole('dialog');
    await user.click(within(question).getByRole('button', { name: 'Save' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(docText()).toBe('Mine!?\n');
    expect(puts(api)).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
    expect(api.saves.map((s) => s.text)).toEqual(['Mine!\n', 'Mine!?\n']);
    // b.md was read after the last save of a.md had its answer.
    const order = api.requests.map((r) => `${r.method} ${r.path}`);
    const lastPut = order.lastIndexOf(`PUT /api/documents/git/library/docs/a.md`);
    const readOther = order.lastIndexOf('GET /api/documents/git/library/docs/b.md');
    expect(readOther).toBeGreaterThan(lastPut);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the save of a deleted document (REQ-06)', () => {
  /** Core answers 409 without a version mark once the file is gone. */
  const deletedOnServer = (api: MockApi) => api.on((req) => (req.method === 'PUT' ? { status: 409, body: { error: 'the document is gone' } } : undefined));

  test('6.1: the dialog says the document was deleted and that the text is still here, with only the button Close, which has the focus', async () => {
    const { user, api } = await openDocument('Mine\n');
    deletedOnServer(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('a.md was deleted on the server since you opened it.');
    expect(dialog).toHaveTextContent('Your text is still on this page. Copy it if you want to keep it.');
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Close']);
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(within(dialog).queryByRole('button', { name: 'Overwrite' })).toBeNull();
    expect(screen.queryByText('the document is gone')).toBeNull();
  });

  test('6.2: after Close the whole text is in the editor, the unsaved sign stands, no error shows; Escape closes too, and a later save asks again', async () => {
    const { user, api } = await openDocument('Mine\n');
    deletedOnServer(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('editor')).toBeInTheDocument();
    // A later save shows the same dialog again; Escape does what Close does.
    await user.click(saveButton());
    const again = await screen.findByRole('dialog');
    expect(again).toHaveTextContent('a.md was deleted on the server since you opened it.');
    fireEvent.keyDown(within(again).getByRole('button', { name: 'Close' }), { key: 'Escape' });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.saves).toHaveLength(0);
  });

  test('6.3: "Save" in the question about unsaved changes shows the dialog and then stays on this document', async () => {
    const { user, api } = await openDocument('Mine\n', { files: OTHER });
    deletedOnServer(api);
    await user.click(screen.getByRole('button', { name: 'Folders' }));
    const before = window.location.hash;
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByText('a.md was deleted on the server since you opened it.');
    await user.click(within(dialog.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: 'Close' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(window.location.hash).toBe(before);
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(api.requests.some((r) => r.method === 'GET' && r.path === '/api/documents/git/library/docs/b.md')).toBe(false);
  });
});

import { act, configure, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import { docText, editorView } from '../testing/editor';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

/** The shown comment's marker is marked (REQ-15); a comment action moves the text only as far as needed (REQ-16). */
const A = 'c20260910143022a3f9c1';
const B = 'c20260910143022b4a0d2';
const block = (id: string, body: string) => `<!--\n@thread ${id}\n@status open\n\n[User | 2026-09-10T14:30:22+02:00]\n${body}\n-->`;
const DOC = `One [💬](#md-thread-${A}) two [💬](#md-thread-${B}).\n\n${block(A, 'First?')}\n\n${block(B, 'Second?')}\n`;

const markers = () => Array.from(editorView().contentDOM.querySelectorAll<HTMLElement>('.cm-thread-marker'));
const marked = () => markers().map((el) => el.classList.contains('cm-thread-active'));
const panel = () => screen.getByRole('complementary', { name: 'Comments' });
const press = (el: HTMLElement) => act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('The shown comment is marked in the text (REQ-15)', () => {
  test('opening a comment from its marker marks that marker only, and Close thread ends the mark', async () => {
    const { user } = await openDocument(DOC);
    expect(marked()).toEqual([false, false]);
    press(markers()[1]);
    await waitFor(() => expect(marked()).toEqual([false, true]));
    expect(markers()[1]).toHaveAttribute('aria-current', 'true');
    await user.click(screen.getByRole('button', { name: 'Close thread' }));
    await waitFor(() => expect(marked()).toEqual([false, false]));
    expect(markers().map((el) => el.getAttribute('aria-current'))).toEqual([null, null]);
  });

  test('closing the panel ends the mark; the text stays as it was and the document clean', async () => {
    const { user } = await openDocument(DOC);
    press(markers()[0]);
    await waitFor(() => expect(marked()).toEqual([true, false]));
    const closers = screen.getAllByRole('button', { name: 'Close comments' });
    await user.click(closers[closers.length - 1]);
    await waitFor(() => expect(marked()).toEqual([false, false]));
    expect(docText()).toBe(DOC);
    expect(screen.queryByLabelText('unsaved changes')).toBeNull();
  });

  test('the mark moves with Next', async () => {
    const { user } = await openDocument(DOC);
    press(markers()[0]);
    await waitFor(() => expect(marked()).toEqual([true, false]));
    await user.click(screen.getByRole('button', { name: 'Next open comment' }));
    await waitFor(() => expect(marked()).toEqual([false, true]));
  });
});

describe('The text does not jump after a comment action (REQ-16)', () => {
  test('opening a comment asks for the nearest edge, not the top', async () => {
    await openDocument(DOC);
    const spy = vi.spyOn(EditorView, 'scrollIntoView');
    press(markers()[1]);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    for (const call of spy.mock.calls) expect(call[1]).toMatchObject({ y: 'nearest' });
  });

  test('16.3: after a reply the focus is in the comments panel', async () => {
    const { user } = await openDocument(DOC);
    press(markers()[0]);
    const box = await screen.findByRole('textbox', { name: 'Reply' });
    await user.type(box, 'An answer');
    await user.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(docText()).toContain('An answer'));
    expect(panel().contains(document.activeElement)).toBe(true);
    expect(editorView().hasFocus).toBe(false);
    // The thread stays shown after the reply, and its marker stays marked.
    expect(marked()).toEqual([true, false]);
  });
});

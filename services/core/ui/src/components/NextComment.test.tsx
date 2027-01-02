import { render, screen, waitFor, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { EditorView } from '@codemirror/view';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import { CommentsSidebar } from './CommentsSidebar';
import { listThreads, openThreadsByMarker, stepThreadKey, threadKey } from './threads';

vi.setConfig({ testTimeout: 30000 });

const block = (id: string, status: string, body: string) =>
  ['<!--', `@thread ${id}`, `@status ${status}`, '', '[User | 2026-09-10T14:30:22+02:00]', body, '-->'].join('\n');

const A = 'c20260910143022a3f9a1';
const B = 'c20260910143022a3f9b2';
const C = 'c20260910143022a3f9c3';
const R = 'c20260910143022a3f9d4';
const O = 'c20260910143022a3f9e5';

// The blocks stand in another order than the markers: the order of the markers is the one that counts. O has no marker.
const DOC = `First [💬](#md-thread-${C}) para.

Second [💬](#md-thread-${A}) para.

Third [✅](#md-thread-${R}) para.

Fourth [💬](#md-thread-${B}) para.

${block(A, 'open', 'Body A')}

${block(B, 'open', 'Body B')}

${block(C, 'open', 'Body C')}

${block(R, 'resolved', 'Body R')}

${block(O, 'open', 'Body O')}
`;

type User = ReturnType<typeof userEvent.setup>;

const side = () => screen.getByRole('complementary', { name: 'Comments' });
const next = () => within(side()).getByRole('button', { name: 'Next open comment' });
const previous = () => within(side()).getByRole('button', { name: 'Previous open comment' });
const place = () => within(side()).getByRole('status');
/** The body of the thread on show, or null in the list. */
const shown = () => {
  if (within(side()).queryByRole('button', { name: 'Close thread' }) === null) return null;
  return within(side()).getByText(/^Body [A-Z]$/).textContent;
};

async function openPanel(text: string) {
  const { user } = await openDocument(text, { username: 'User' });
  await user.click(screen.getByRole('button', { name: 'Comments' }));
  return user;
}

const openRow = async (user: User, body: string) => {
  await user.click(within(within(side()).getByRole('list')).getByRole('button', { name: new RegExp(body) }));
};

describe('the order of the open comments', () => {
  test('follows the markers, and leaves out resolved comments and comments without a marker', () => {
    expect(openThreadsByMarker(DOC).map((t) => t.thread.id)).toEqual([C, A, B]);
  });

  test('a step from a resolved comment goes to the open one after or before its marker', () => {
    const r = threadKey(R, 0);
    expect(stepThreadKey(DOC, r, 'next')).toBe(threadKey(B, 0));
    expect(stepThreadKey(DOC, r, 'previous')).toBe(threadKey(A, 0));
  });

  test('a step from a comment without a marker, or from one that is gone, goes to the first or the last', () => {
    expect(stepThreadKey(DOC, threadKey(O, 0), 'next')).toBe(threadKey(C, 0));
    expect(stepThreadKey(DOC, threadKey(O, 0), 'previous')).toBe(threadKey(B, 0));
    expect(stepThreadKey(DOC, 'gone#0', 'next')).toBe(threadKey(C, 0));
  });

  test('two markers with one id are two places, each with its own block', () => {
    const twice = `One [💬](#md-thread-${A}) and two [💬](#md-thread-${A}).\n\n${block(A, 'open', 'Body 1')}\n\n${block(A, 'open', 'Body 2')}\n`;
    expect(openThreadsByMarker(twice).map((t) => t.key)).toEqual([threadKey(A, 0), threadKey(A, 1)]);
    expect(stepThreadKey(twice, threadKey(A, 0), 'next')).toBe(threadKey(A, 1));
    expect(stepThreadKey(twice, threadKey(A, 1), 'next')).toBe(threadKey(A, 0));
  });

  test('with no open comment there is no step', () => {
    expect(stepThreadKey(`Only [✅](#md-thread-${R}).\n\n${block(R, 'resolved', 'Body R')}\n`, null, 'next')).toBeNull();
  });
});

describe('Previous and Next in the comments panel', () => {
  test('14.1: Next from the list shows the first, the second, the third and the first open comment again', async () => {
    const user = await openPanel(DOC);
    expect(place()).toHaveTextContent('3 open comments');
    const seen: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      await user.click(next());
      seen.push(shown());
    }
    expect(seen).toEqual(['Body C', 'Body A', 'Body B', 'Body C']);
    expect(place()).toHaveTextContent('Open comment 1 of 3');
  });

  test('14.2: Previous on the first open comment shows the last one', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body C');
    expect(place()).toHaveTextContent('Open comment 1 of 3');
    await user.click(previous());
    expect(shown()).toBe('Body B');
    expect(place()).toHaveTextContent('Open comment 3 of 3');
  });

  test('Previous from the list shows the last open comment', async () => {
    const user = await openPanel(DOC);
    await user.click(previous());
    expect(shown()).toBe('Body B');
  });

  test('14.3: without an open comment both buttons are disabled', async () => {
    await openPanel(`Only [✅](#md-thread-${R}) here.\n\n${block(R, 'resolved', 'Body R')}\n\n${block(O, 'open', 'Body O')}\n`);
    expect(next()).toBeDisabled();
    expect(previous()).toBeDisabled();
    expect(place()).toHaveTextContent('No open comments');
  });

  test('with exactly one open comment a press shows that one', async () => {
    const user = await openPanel(`Only [💬](#md-thread-${A}) here.\n\n${block(A, 'open', 'Body A')}\n`);
    await user.click(next());
    expect(shown()).toBe('Body A');
    await user.click(next());
    expect(shown()).toBe('Body A');
    expect(place()).toHaveTextContent('Open comment 1 of 1');
  });

  test('14.4: Enter again and again on Next keeps the focus on the button', async () => {
    const user = await openPanel(DOC);
    next().focus();
    const seen: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      await user.keyboard('{Enter}');
      expect(next()).toHaveFocus();
      seen.push(shown());
    }
    expect(seen).toEqual(['Body C', 'Body A', 'Body B', 'Body C']);
  });

  test('14.5: the text of a reply stays in its box through Next and Previous', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body A');
    await user.type(within(side()).getByRole('textbox', { name: 'Reply' }), 'Half a thought');
    await user.click(next());
    expect(shown()).toBe('Body B');
    expect(within(side()).getByRole('textbox', { name: 'Reply' })).toHaveValue('');
    await user.click(previous());
    expect(shown()).toBe('Body A');
    expect(within(side()).getByRole('textbox', { name: 'Reply' })).toHaveValue('Half a thought');
  });

  test('a sent reply empties its entry', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body A');
    await user.type(within(side()).getByRole('textbox', { name: 'Reply' }), 'Sent');
    await user.click(within(side()).getByRole('button', { name: 'Reply' }));
    await user.click(next());
    await user.click(previous());
    expect(shown()).toBe('Body A');
    expect(within(side()).getByRole('textbox', { name: 'Reply' })).toHaveValue('');
  });

  test('a step from a resolved comment shows the open comment after its marker', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body R');
    expect(place()).toHaveTextContent('3 open comments');
    await user.click(next());
    expect(shown()).toBe('Body B');
  });

  test('an edit box with a change disables both buttons', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body A');
    await user.click(within(side()).getByRole('button', { name: 'Edit message 1' }));
    expect(next()).toBeEnabled();
    await user.type(within(side()).getByRole('textbox', { name: 'Edit comment' }), ' more');
    expect(next()).toBeDisabled();
    expect(previous()).toBeDisabled();
    await user.click(within(side()).getByRole('button', { name: 'Cancel' }));
    expect(next()).toBeEnabled();
  });

  test('a comment deleted while it is shown goes back to the list, and Next then starts at the first', async () => {
    const user = await openPanel(DOC);
    await openRow(user, 'Body A');
    await user.click(within(side()).getByRole('button', { name: 'Delete thread' }));
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(shown()).toBeNull());
    expect(place()).toHaveTextContent('2 open comments');
    await user.click(next());
    expect(shown()).toBe('Body C');
    await user.click(next());
    expect(shown()).toBe('Body B');
  });

  test('each step brings the marker into view', async () => {
    const user = await openPanel(DOC);
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    await user.click(next());
    expect(scroll).toHaveBeenCalledWith(DOC.indexOf(`[💬](#md-thread-${C})`), expect.anything());
    scroll.mockRestore();
  });

  test('the buttons are hidden while a new comment is written, and there in the list and in one comment', () => {
    const props = { threads: listThreads(DOC), onOpen: () => {}, onClose: () => {}, place: { total: 3, index: null }, onStep: () => {} };
    const { rerender } = render(<CommentsSidebar {...props} selectedKey={null} />);
    expect(next()).toBeInTheDocument();
    rerender(<CommentsSidebar {...props} selectedKey={threadKey(A, 0)} />);
    expect(next()).toBeInTheDocument();
    rerender(<CommentsSidebar {...props} selectedKey={null} draft={{}} />);
    expect(within(side()).queryByRole('button', { name: 'Next open comment' })).toBeNull();
    expect(within(side()).queryByRole('button', { name: 'Previous open comment' })).toBeNull();
    expect(within(side()).queryByRole('status')).toBeNull();
  });
});

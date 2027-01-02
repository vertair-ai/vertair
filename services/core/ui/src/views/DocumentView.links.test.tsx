import { act, configure, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import { caretAt, docText, editorView, type as typeText } from '../testing/editor';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const OTHER = { 'git/library/docs/b.md': 'Other\n', 'git/library/docs/c.md': 'Third\n' };

/** A press in the browser's order of mousedown, mouseup and click; returns whether the mousedown kept its default. */
function press(el: Element, init: MouseEventInit = {}) {
  const opts = { bubbles: true, cancelable: true, button: 0, ...init };
  let native = true;
  act(() => {
    native = el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
  });
  return native;
}

/** The shown link whose label is `label`. */
function linkNamed(label: string): HTMLElement {
  const found = Array.from(screen.getByTestId('editor').querySelectorAll<HTMLElement>('.cm-link')).find((l) => l.textContent === label);
  if (!found) throw new Error(`no link "${label}" is shown`);
  return found;
}

/** The anchors pressed to open a new tab, and the calls of `window.open`. */
function watchTabs() {
  const anchors: HTMLAnchorElement[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    anchors.push(this);
  });
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  return { anchors, open, done: () => (click.mockRestore(), open.mockRestore()) };
}

const editorShows = (text: string) => vi.waitFor(() => expect(docText()).toBe(text));

afterEach(() => {
  Reflect.deleteProperty(window, 'matchMedia');
});

describe('links in a document open (Document UI Improvement REQ-07)', () => {
  test('7.1: Ctrl+click on a link to another document opens it on the same page, and the address bar names it', async () => {
    await openDocument('See [b](b.md) here.\n', { files: OTHER });
    expect(press(linkNamed('b'), { ctrlKey: true })).toBe(false);
    await editorShows('Other\n');
    expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/b.md');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('7.1: Cmd+click does the same, and a path from the root of the repository with a part behind # opens at its top', async () => {
    await openDocument('See [b](/docs/b.md#part) here.\n', { files: OTHER });
    press(linkNamed('b'), { metaKey: true });
    await editorShows('Other\n');
    expect(editorView().state.selection.main.head).toBe(0);
  });

  test('7.2: with unsaved text, Cancel in the question keeps the page and the text', async () => {
    const { user } = await openDocument('See [b](b.md) here.\n', { files: OTHER });
    caretAt('here');
    typeText('!');
    press(linkNamed('b'), { ctrlKey: true });
    const dialog = await screen.findByRole('dialog');
    // Busy state: a second link while the first one opens is not followed.
    press(linkNamed('b'), { ctrlKey: true });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docText()).toBe('See [b](b.md) here!.\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/a.md');
    // The guard is lifted: the link can be followed again.
    press(linkNamed('b'), { ctrlKey: true });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  test('7.3: a web address opens one new tab with no opener and no referrer', async () => {
    await openDocument('See [web](https://example.org) here.\n');
    const tabs = watchTabs();
    try {
      press(linkNamed('web'), { ctrlKey: true });
      expect(tabs.anchors).toHaveLength(1);
      const [a] = tabs.anchors;
      expect(a.href).toBe('https://example.org/');
      expect(a.target).toBe('_blank');
      expect(a.rel).toBe('noopener noreferrer');
      expect(tabs.open).not.toHaveBeenCalled();
      expect(docText()).toBe('See [web](https://example.org) here.\n');
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      tabs.done();
    }
  });

  test.each(['javascript:alert(1)', 'JavaScript:alert(1)', ' data:text/html,x', '//example.org', '#part'])(
    '7.4: %j is refused with a message that names it; no tab opens',
    async (address) => {
      // A space at the start needs the pointy form to stay part of the address.
      const written = address.startsWith(' ') ? `<${address}>` : address;
      await openDocument(`See [bad](${written}) here.\n`);
      const tabs = watchTabs();
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
      try {
        press(linkNamed('bad'), { ctrlKey: true });
        expect(await screen.findByRole('alert')).toHaveTextContent(
          `${address.trim()} is not a web address, a mail address or a document in the library, so it is not opened.`,
        );
        expect(tabs.anchors).toHaveLength(0);
        expect(tabs.open).not.toHaveBeenCalled();
        expect(alert).not.toHaveBeenCalled();
        expect(window.location.hash).toContain(encodeURIComponent('git/library/docs/a.md'));
      } finally {
        tabs.done();
        alert.mockRestore();
      }
    },
  );

  test('7.5: a link to a missing document names it, and the open text and caret stay', async () => {
    await openDocument('See [gone](gone.md) here.\n');
    caretAt('here');
    typeText('!');
    const caret = editorView().state.selection.main.head;
    press(linkNamed('gone'), { ctrlKey: true });
    expect(await screen.findByRole('alert')).toHaveTextContent('git/library/docs/gone.md is not in the library.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('See [gone](gone.md) here!.\n');
    expect(editorView().state.selection.main.head).toBe(caret);
    expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/a.md');
  });

  test('a list that cannot be read calls no document missing, and the next link is still followed', async () => {
    const { api } = await openDocument('See [gone](gone.md) and [b](b.md).\n', { files: OTHER });
    api.on((req) => (req.method === 'GET' && req.path === '/api/documents' ? { status: 500, body: { error: 'the library is away' } } : undefined));
    press(linkNamed('gone'), { ctrlKey: true });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('the library is away');
    expect(alert).not.toHaveTextContent('is not in the library');
    press(linkNamed('b'), { ctrlKey: true });
    await editorShows('Other\n');
  });

  test('7.6: a plain click on a link opens nothing', async () => {
    await openDocument('See [b](b.md) and [web](https://example.org).\n', { files: OTHER });
    const tabs = watchTabs();
    try {
      press(linkNamed('b'));
      press(linkNamed('web'));
      await new Promise((r) => setTimeout(r, 50));
      expect(tabs.anchors).toHaveLength(0);
      expect(docText()).toBe('See [b](b.md) and [web](https://example.org).\n');
      expect(decodeURIComponent(window.location.hash)).toContain('ref=git/library/docs/a.md');
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      tabs.done();
    }
  });

  test('7.7: Ctrl+click on a link in a table cell opens it, and the cell text is unchanged', async () => {
    const text = '| a | b |\n|---|---|\n| see [doc](b.md) | d |\n';
    await openDocument(text, { files: OTHER });
    const td = await vi.waitFor(() => {
      const cell = screen.getByTestId('editor').querySelector<HTMLElement>('.cm-table-wrap [data-row="1"][data-col="0"]');
      if (!cell) throw new Error('no table yet');
      return cell;
    });
    expect(td.textContent).toBe('see [doc](b.md)');
    const d = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    d.caretRangeFromPoint = () => {
      const r = document.createRange();
      r.setStart(td.firstChild!, 6);
      return r;
    };
    try {
      press(td, { ctrlKey: true });
      expect(td.textContent).toBe('see [doc](b.md)');
      await editorShows('Other\n');
    } finally {
      Reflect.deleteProperty(d, 'caretRangeFromPoint');
    }
  });

  test('text typed in a table cell is unsaved text: a link asks first, and Ctrl+S saves it', async () => {
    const { api } = await openDocument('| a | b |\n|---|---|\n| c | d |\n\nsee [doc](b.md)\n', { files: OTHER });
    const cell = () => screen.getByTestId('editor').querySelector<HTMLElement>('.cm-table-wrap [data-row="1"][data-col="0"]')!;
    await vi.waitFor(() => expect(cell()).not.toBeNull());
    const typeCell = (text: string) =>
      act(() => {
        cell().focus();
        cell().textContent = text;
      });
    typeCell('first');
    expect(docText()).not.toContain('first');
    fireEvent.keyDown(cell(), { key: 's', ctrlKey: true });
    await vi.waitFor(() => expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(1));
    expect(docText()).toContain('| first | d |');
    // The person stays in the cell, which is drawn again.
    expect(document.activeElement).toBe(cell());
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Save document' })).toHaveTextContent('Saved'));
    typeCell('second');
    press(screen.getByTestId('editor').querySelector('.cm-link')!, { ctrlKey: true });
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(docText()).toContain('| second | d |');
  });

  test('7.8: on a touch screen, the caret in a link shows "Open link", and a tap on it opens the link', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({ matches: query === '(pointer: coarse)', media: query, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    const { user } = await openDocument('Plain. See [b](b.md) here.\n', { files: OTHER });
    caretAt('Plain');
    expect(screen.queryByRole('button', { name: 'Open link' })).toBeNull();
    caretAt('[b', 2);
    const button = await screen.findByRole('button', { name: 'Open link' });
    expect(screen.getByRole('group', { name: 'Link' })).toHaveTextContent('b.md');
    // The bar goes away when the caret leaves the link.
    caretAt('Plain');
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Open link' })).toBeNull());
    caretAt('[b', 2);
    await user.click(await screen.findByRole('button', { name: 'Open link' }));
    await editorShows('Other\n');
    expect(button).not.toBeInTheDocument();
  });

  test('with a mouse, the caret in a link shows no bar', async () => {
    await openDocument('See [b](b.md) here.\n', { files: OTHER });
    caretAt('[b', 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: 'Open link' })).toBeNull();
  });

  test('7.9: with the caret in a link, the keyboard menu has "Open link" first, and Enter opens the link', async () => {
    const { user } = await openDocument('See [b](b.md) here.\n', { files: OTHER });
    caretAt('[b', 2);
    const caret = editorView().state.selection.main.head;
    // The Menu key or Shift+F10: a context menu with no pointer press before it.
    fireEvent.contextMenu(editorView().contentDOM);
    const menu = await screen.findByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items[0]).toHaveAccessibleName('Open link');
    expect(items[0]).toHaveFocus();
    expect(editorView().state.selection.main.head).toBe(caret);
    await user.keyboard('{Enter}');
    await editorShows('Other\n');
  });

  test('with the caret outside a link, the menu has no "Open link"', async () => {
    await openDocument('See [b](b.md) here.\n', { files: OTHER });
    caretAt('See');
    fireEvent.contextMenu(editorView().contentDOM);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem')[0]).toHaveAccessibleName('Add Comment');
    expect(within(menu).queryByRole('menuitem', { name: 'Open link' })).toBeNull();
  });

  test('the Raw view opens no link', async () => {
    const { user } = await openDocument('See [b](b.md) here.\n', { files: OTHER });
    await user.click(screen.getByRole('switch', { name: 'Raw Markdown' }));
    caretAt('[b', 2);
    fireEvent.contextMenu(editorView().contentDOM);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem')[0]).toHaveAccessibleName('Add Comment');
    expect(within(menu).queryByRole('menuitem', { name: 'Open link' })).toBeNull();
  });
});

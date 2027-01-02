import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { formatCommentMarker } from '../comment-threads';
import { createEditorState, libraryMarkdown } from './extensions';
import { editorHost } from './host';
import { linkAt } from './linkAt';
import { MarkdownEditor, type EditorHandle } from './MarkdownEditor';
import { setLinkHandler } from './openLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stateOf = (doc: string) => EditorState.create({ doc, extensions: libraryMarkdown() });

describe('linkAt', () => {
  const text = 'a [b](https://x.test/p) c';
  const from = text.indexOf('[');
  const to = text.indexOf(')') + 1;

  test('an inline link gives its address, inside and on both edges', () => {
    const s = stateOf(text);
    for (const pos of [from, from + 1, text.indexOf('(') + 3, to - 1, to]) expect(linkAt(s, pos)).toBe('https://x.test/p');
  });

  test('outside the link gives null', () => {
    const s = stateOf(text);
    expect(linkAt(s, 0)).toBeNull();
    expect(linkAt(s, text.length)).toBeNull();
  });

  test('the address is decoded as the preview decodes it, and its scheme is not judged', () => {
    expect(linkAt(stateOf('[x](<a b.md>)'), 1)).toBe('a b.md');
    expect(linkAt(stateOf('[x](a\\_b&amp;c.md)'), 1)).toBe('a_b&c.md');
    expect(linkAt(stateOf('[x](javascript:alert(1))'), 1)).toBe('javascript:alert(1)');
    expect(linkAt(stateOf('[x](#part)'), 1)).toBe('#part');
  });

  test('an autolink, a reference link, a comment marker and plain text give null', () => {
    expect(linkAt(stateOf('a <https://x.test> c'), 5)).toBeNull();
    expect(linkAt(stateOf('a [b][r] c\n\n[r]: https://x.test\n'), 3)).toBeNull();
    expect(linkAt(stateOf(`a ${formatCommentMarker('t1')} c`), 3)).toBeNull();
    expect(linkAt(stateOf('just text'), 3)).toBeNull();
  });
});

function show(text: string, caret = 0) {
  const parent = document.body.appendChild(document.createElement('div'));
  const hostExt = editorHost.of({ docPath: () => 'git/library/d/doc.md', openThread: () => {} });
  const view = new EditorView({ state: createEditorState(text, false, hostExt), parent });
  view.dispatch({ selection: { anchor: caret } });
  const opened: string[] = [];
  const off = setLinkHandler((href) => opened.push(href));
  return {
    view,
    opened,
    cell: (r: number, c: number) => view.contentDOM.querySelector<HTMLElement>(`.cm-table-wrap [data-row="${r}"][data-col="${c}"]`)!,
    done: () => (off(), view.destroy(), parent.remove()),
  };
}

/** A press in the browser's order of mousedown, mouseup and click; returns whether the mousedown kept its default. */
function press(el: Element, init: MouseEventInit = {}) {
  const opts = { bubbles: true, cancelable: true, button: 0, ...init };
  const native = el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
  return native;
}

describe('a Ctrl or Cmd press on a link', () => {
  test.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
  ])('%s in the text passes the exact address once, whatever its scheme, and the caret stays', (_name, mods) => {
    const t = show('a [b](docs/x.md) and [c](javascript:alert(1)) end\nnext', 0);
    const links = Array.from(t.view.contentDOM.querySelectorAll('.cm-link'));
    expect(press(links[0], mods)).toBe(false);
    press(links[1], mods);
    expect(t.opened).toEqual(['docs/x.md', 'javascript:alert(1)']);
    expect(t.view.state.selection.main.head).toBe(0);
    t.done();
  });

  test('a plain press passes nothing', () => {
    const t = show('a [b](https://x.test) end', 0);
    press(t.view.contentDOM.querySelector('.cm-link')!);
    expect(t.opened).toEqual([]);
    t.done();
  });

  test('in a table cell, the address under the pointer is passed once and the cell is unchanged', () => {
    const text = '| a | b |\n|---|---|\n| see [doc](other.md) | d |\n';
    const t = show(text, text.length);
    const td = t.cell(1, 0);
    expect(td.textContent).toBe('see [doc](other.md)');
    const d = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    let at = 6;
    d.caretRangeFromPoint = () => {
      const r = document.createRange();
      r.setStart(td.firstChild!, at);
      return r;
    };
    try {
      expect(press(td, { ctrlKey: true })).toBe(false);
      expect(t.opened).toEqual(['other.md']);
      // A Ctrl press on the cell's plain text, and a plain press on its link, pass nothing.
      at = 1;
      press(td, { ctrlKey: true });
      at = 6;
      press(td);
      expect(t.opened).toEqual(['other.md']);
      expect(t.view.state.doc.toString()).toBe(text);
      expect(td.textContent).toBe('see [doc](other.md)');
    } finally {
      Reflect.deleteProperty(d, 'caretRangeFromPoint');
    }
    t.done();
  });
});

function mount(text: string, extra: { raw?: boolean; onContextMenu?: (x: number, y: number) => void } = {}) {
  const parent = document.body.appendChild(document.createElement('div'));
  const root = createRoot(parent);
  const links: (string | null)[] = [];
  const ref = createRef<EditorHandle>();
  const props = (raw: boolean) => ({
    ref,
    tabId: 1,
    text,
    raw,
    tabIds: [1],
    onChange: () => {},
    onSelection: () => {},
    docPath: 'git/library/d/doc.md',
    onOpenThread: () => {},
    onTable: () => {},
    onContextMenu: extra.onContextMenu ?? (() => {}),
    onLink: (a: string | null) => links.push(a),
  });
  act(() => root.render(createElement(MarkdownEditor, props(extra.raw ?? false))));
  const view = EditorView.findFromDOM(parent.querySelector('.cm-editor') as HTMLElement)!;
  return {
    links,
    ref,
    view,
    move: (pos: number) => act(() => view.dispatch({ selection: { anchor: pos } })),
    setRaw: (raw: boolean) => act(() => root.render(createElement(MarkdownEditor, props(raw)))),
    done: () => (act(() => root.unmount()), parent.remove()),
  };
}

describe('the editor reports the link at the caret', () => {
  test('once when the caret enters a link, and once with null when it leaves', () => {
    const e = mount('plain text then [b](docs/x.md) end');
    e.move(0);
    e.move(2);
    const before = e.links.length;
    e.move(18);
    e.move(20);
    e.move(0);
    expect(e.links.slice(before)).toEqual(['docs/x.md', null]);
    expect(e.links.filter((l) => l !== null)).toEqual(['docs/x.md']);
    e.done();
  });

  test('Raw reports null', () => {
    const e = mount('[b](docs/x.md) end');
    e.move(2);
    expect(e.links[e.links.length - 1]).toBe('docs/x.md');
    e.setRaw(true);
    expect(e.links[e.links.length - 1]).toBeNull();
    e.move(3);
    expect(e.links[e.links.length - 1]).toBeNull();
    e.done();
  });

  test('a menu that the keyboard opened leaves the caret where it is and opens at it', () => {
    const menus: [number, number][] = [];
    const e = mount('a [b](docs/x.md) end', { onContextMenu: (x, y) => menus.push([x, y]) });
    e.move(4);
    // The simulated browser has no layout: the caret's place is a stand-in.
    const spy = vi.spyOn(e.view, 'coordsAtPos').mockReturnValue({ left: 40, right: 41, top: 10, bottom: 30 });
    expect(e.ref.current!.caretRect()).toEqual({ left: 40, right: 41, top: 10, bottom: 30 });
    e.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    act(() => void e.view.contentDOM.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 })));
    expect(menus).toEqual([[40, 30]]);
    expect(e.view.state.selection.main.head).toBe(4);
    spy.mockRestore();
    e.done();
  });
});

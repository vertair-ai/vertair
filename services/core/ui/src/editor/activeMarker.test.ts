import { undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { threadKey } from '../components/threads';
import { MarkdownEditor, type EditorChange, type EditorHandle } from './MarkdownEditor';
import { activeThread } from './threads';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The marker of the comment the panel shows is marked (REQ-15), and a comment moves the text only as far as needed
 * (REQ-16). The simulated browser has no layout: a green test proves the classes, attributes and scroll requests,
 * not a place on the screen.
 */
const A = 'c20260910143022a3f9c1';
const B = 'c20260910143022b4a0d2';
const C = 'c20260910143022c5b1e3';
const block = (id: string) => `<!--\n@thread ${id}\n@status open\n\n[User | 2026-09-10T14:30:22+02:00]\nWhy?\n-->`;
const m = (id: string) => `[💬](#md-thread-${id})`;
const THREE = `One ${m(A)} two ${m(B)} three ${m(C)}.\n\n${block(A)}\n\n${block(B)}\n\n${block(C)}\n`;
const TWINS = `One ${m(A)} two ${m(A)}.\n\n${block(A)}\n\n${block(A)}\n`;

const mounted: (() => void)[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()!();
  vi.restoreAllMocks();
});

interface Extra {
  activeThreadKey?: string | null;
  tabId?: number;
  text?: string;
}

function mount(text: string, extra: Extra = {}) {
  const parent = document.body.appendChild(document.createElement('div'));
  const root = createRoot(parent);
  const ref = createRef<EditorHandle>();
  const changes: EditorChange[] = [];
  const base = {
    ref,
    tabId: 1,
    text,
    raw: false,
    tabIds: [1, 2],
    onChange: (_id: number, c: EditorChange) => changes.push(c),
    onSelection: () => {},
    docPath: 'git/library/d/doc.md',
    onOpenThread: () => {},
    onTable: () => {},
    onContextMenu: () => {},
  };
  const render = (next: Extra) => act(() => root.render(createElement(MarkdownEditor, { ...base, ...next })));
  render(extra);
  mounted.push(() => (act(() => root.unmount()), parent.remove()));
  const view = EditorView.findFromDOM(parent.querySelector('.cm-editor') as HTMLElement)!;
  const markers = () => Array.from(view.contentDOM.querySelectorAll<HTMLElement>('.cm-thread-marker'));
  return {
    view,
    ref,
    changes,
    render,
    markers,
    marked: () => markers().map((el) => el.classList.contains('cm-thread-active')),
    current: () => markers().map((el) => el.getAttribute('aria-current')),
  };
}

describe('the marker of the shown comment', () => {
  test('15.1: of three comments, only the second one shown has the mark and aria-current', () => {
    const e = mount(THREE, { activeThreadKey: threadKey(B, 0) });
    expect(e.markers()).toHaveLength(3);
    expect(e.marked()).toEqual([false, true, false]);
    expect(e.current()).toEqual([null, 'true', null]);
  });

  test('of two markers with one id, only the one that was opened is marked', () => {
    const e = mount(TWINS, { activeThreadKey: threadKey(A, 1) });
    expect(e.marked()).toEqual([false, true]);
    e.render({ activeThreadKey: threadKey(A, 0) });
    expect(e.marked()).toEqual([true, false]);
    expect(e.current()).toEqual(['true', null]);
  });

  test('the mark moves with the shown comment, as Previous and Next do', () => {
    const e = mount(THREE, { activeThreadKey: threadKey(A, 0) });
    expect(e.marked()).toEqual([true, false, false]);
    e.render({ activeThreadKey: threadKey(C, 0) });
    expect(e.marked()).toEqual([false, false, true]);
  });

  test('15.2: the mark ends when the key goes back to null (the panel closes or shows the list)', () => {
    const e = mount(THREE, { activeThreadKey: threadKey(B, 0) });
    e.render({ activeThreadKey: null });
    expect(e.marked()).toEqual([false, false, false]);
    expect(e.current()).toEqual([null, null, null]);
  });

  test('the mark ends when another document opens without a shown comment', () => {
    const e = mount(THREE, { activeThreadKey: threadKey(B, 0) });
    e.render({ tabId: 2, text: TWINS, activeThreadKey: null });
    expect(e.view.state.field(activeThread)).toBeNull();
    expect(e.marked()).toEqual([false, false]);
    e.render({ tabId: 1, text: THREE, activeThreadKey: null });
    expect(e.view.state.field(activeThread)).toBeNull();
    expect(e.marked()).toEqual([false, false, false]);
  });

  test('is no undo step, leaves the text as it is and the document clean', () => {
    const e = mount(THREE);
    const depth = undoDepth(e.view.state);
    e.render({ activeThreadKey: threadKey(A, 0) });
    e.render({ activeThreadKey: threadKey(B, 0) });
    e.render({ activeThreadKey: null });
    expect(undoDepth(e.view.state)).toBe(depth);
    expect(e.view.state.doc.toString()).toBe(THREE);
    expect(e.changes).toEqual([]);
  });

  test('15.3 (in part): the mark is classes alone; the marker keeps its text', () => {
    const e = mount(THREE);
    const before = e.markers().map((el) => el.textContent);
    e.render({ activeThreadKey: threadKey(B, 0) });
    expect(e.markers().map((el) => el.textContent)).toEqual(before);
    expect(e.markers()[1].className).toBe('cm-thread-marker cm-thread-open cm-thread-active');
  });
});

describe('reveal', () => {
  test('asks for the nearest edge for a comment, and the top for a heading', () => {
    const e = mount(THREE);
    const spy = vi.spyOn(EditorView, 'scrollIntoView');
    e.ref.current!.reveal(10);
    expect(spy).toHaveBeenLastCalledWith(10, { y: 'nearest', yMargin: 20 });
    e.ref.current!.reveal(4, true);
    expect(spy).toHaveBeenLastCalledWith(4, { y: 'start', yMargin: 20 });
    expect(e.view.state.selection.main.head).toBe(4);
  });

  test('a comment does not move the caret', () => {
    const e = mount(THREE);
    act(() => e.view.dispatch({ selection: { anchor: 2 } }));
    e.ref.current!.reveal(20);
    expect(e.view.state.selection.main.head).toBe(2);
  });
});

describe('scrollCaretIntoView', () => {
  const TABLE = '| Name | Role |\n| --- | --- |\n| Ann | lead |\n';
  const DOC = `Before the table.\n\n${TABLE}\nAfter the table.\n`;

  test('with the focus in the text, it scrolls to the caret', () => {
    const e = mount(DOC);
    act(() => e.view.dispatch({ selection: { anchor: 3 } }));
    e.view.focus();
    expect(e.view.hasFocus).toBe(true);
    const spy = vi.spyOn(EditorView, 'scrollIntoView');
    e.ref.current!.scrollCaretIntoView();
    expect(spy).toHaveBeenCalledWith(3, { y: 'nearest', yMargin: 16 });
  });

  test('with the focus in a table cell, it scrolls the cell', () => {
    const e = mount(DOC);
    const td = e.view.contentDOM.querySelector<HTMLElement>('.cm-table-editable [data-row="1"]')!;
    expect(td).not.toBeNull();
    // The simulated browser has no scrollIntoView on an element.
    const scrolled = vi.fn();
    td.scrollIntoView = scrolled;
    td.focus();
    expect(document.activeElement).toBe(td);
    const spy = vi.spyOn(EditorView, 'scrollIntoView');
    e.ref.current!.scrollCaretIntoView();
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    expect(spy).not.toHaveBeenCalled();
  });

  test('without the focus, it does nothing', () => {
    const e = mount(DOC);
    const other = document.body.appendChild(document.createElement('button'));
    mounted.push(() => other.remove());
    other.focus();
    expect(e.view.hasFocus).toBe(false);
    const spy = vi.spyOn(EditorView, 'scrollIntoView');
    const top = e.view.scrollDOM.scrollTop;
    e.ref.current!.scrollCaretIntoView();
    expect(spy).not.toHaveBeenCalled();
    expect(e.view.scrollDOM.scrollTop).toBe(top);
  });
});

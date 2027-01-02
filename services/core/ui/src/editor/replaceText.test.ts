import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MarkdownEditor, type EditorChange, type EditorHandle } from './MarkdownEditor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** `EditorHandle.replaceText`: a reload's new text as one change and one undo step (REQ-08). */

const BLOCK = (status: string) => `<!--\n@thread c20260910143022a3f9c1\n@status ${status}\n\n[User | 2026-09-10T14:30:22+02:00]\nWhy?\n-->`;

const mounted: (() => void)[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()!();
});

function mount(text: string, raw = false) {
  const parent = document.body.appendChild(document.createElement('div'));
  const root = createRoot(parent);
  const ref = createRef<EditorHandle>();
  const changes: EditorChange[] = [];
  act(() =>
    root.render(
      createElement(MarkdownEditor, {
        ref,
        tabId: 1,
        text,
        raw,
        tabIds: [1],
        onChange: (_id: number, c: EditorChange) => changes.push(c),
        onSelection: () => {},
        docPath: 'git/library/d/doc.md',
        onOpenThread: () => {},
        onTable: () => {},
        onContextMenu: () => {},
      }),
    ),
  );
  mounted.push(() => (act(() => root.unmount()), parent.remove()));
  const view = EditorView.findFromDOM(parent.querySelector('.cm-editor') as HTMLElement)!;
  return {
    view,
    changes,
    doc: () => view.state.doc.toString(),
    caret: () => view.state.selection.main.head,
    replace: (next: string) => act(() => ref.current!.replaceText(next)),
  };
}

describe.each([false, true])('replaceText (raw: %s)', (raw) => {
  test('the source is the new text, and one undo gives the old one', () => {
    const e = mount('# Plan\n\nfirst\nsecond\n', raw);
    e.replace('# Plan\n\nfirst, changed\nsecond\nthird\n');
    expect(e.doc()).toBe('# Plan\n\nfirst, changed\nsecond\nthird\n');
    undo(e.view);
    expect(e.doc()).toBe('# Plan\n\nfirst\nsecond\n');
  });

  test('typed text just before stays its own undo step', () => {
    const e = mount('one', raw);
    act(() => e.view.dispatch({ changes: { from: 3, insert: '!' }, selection: { anchor: 4 }, userEvent: 'input.type' }));
    // The new text touches the typed one, where the history would otherwise join the two.
    e.replace('one!?');
    undo(e.view);
    expect(e.doc()).toBe('one!');
    undo(e.view);
    expect(e.doc()).toBe('one');
  });

  test('typing just after stays its own undo step too', () => {
    const e = mount('one', raw);
    act(() => e.view.dispatch({ selection: { anchor: 3 } }));
    e.replace('one two');
    // Typed at once next to the new text, where the history would otherwise join the two.
    act(() => e.view.dispatch({ changes: { from: 3, insert: '!' }, selection: { anchor: 4 }, userEvent: 'input.type' }));
    expect(e.doc()).toBe('one! two');
    undo(e.view);
    expect(e.doc()).toBe('one two');
    undo(e.view);
    expect(e.doc()).toBe('one');
  });

  test('the caret stays at its character before and after the change', () => {
    const text = 'alpha\nbeta\ngamma\n';
    const e = mount(text, raw);
    const onG = text.indexOf('gamma') + 2;
    act(() => e.view.dispatch({ selection: { anchor: onG } }));
    // Text before the caret grows: the caret keeps its character ("m" of gamma).
    const next = 'alpha\nbeta, longer\ngamma\n';
    e.replace(next);
    expect(e.caret()).toBe(next.indexOf('gamma') + 2);
    // Text after the caret changes: the caret does not move.
    e.replace('alpha\nbeta, longer\ngamma\ndelta\n');
    expect(e.caret()).toBe(next.indexOf('gamma') + 2);
    undo(e.view);
    expect(e.caret()).toBe(next.indexOf('gamma') + 2);
  });

  test('a change inside a comment block passes', () => {
    const e = mount(`Text.\n\n${BLOCK('open')}\n`, raw);
    e.replace(`Text.\n\n${BLOCK('resolved')}\n`);
    expect(e.doc()).toBe(`Text.\n\n${BLOCK('resolved')}\n`);
    undo(e.view);
    expect(e.doc()).toBe(`Text.\n\n${BLOCK('open')}\n`);
  });

  test('line breaks are taken in the editor form', () => {
    const e = mount('a\nb\n', raw);
    e.replace('a\r\nb\r\nc\r\n');
    expect(e.doc()).toBe('a\nb\nc\n');
  });

  test('the new text is reported as after typing, and the same text is no change', () => {
    const e = mount('a\n', raw);
    e.replace('a\nb\n');
    expect(e.changes.at(-1)).toEqual({ text: 'a\nb\n', canUndo: true, canRedo: false });
    const count = e.changes.length;
    e.replace('a\nb\n');
    expect(e.changes).toHaveLength(count);
    expect(e.view.state.doc.toString()).toBe('a\nb\n');
  });

  test('the view stays as it was', () => {
    const e = mount('a\n', raw);
    const before = e.view.dom.querySelector('.cm-content')!.className;
    e.replace('a\nb\n');
    expect(e.view.dom.querySelector('.cm-content')!.className).toBe(before);
  });
});

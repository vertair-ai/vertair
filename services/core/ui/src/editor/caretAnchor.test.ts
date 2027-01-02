import { undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { caretOffset, EDGE_MARGIN, keepCaretVisible, scrollDelta, TABLE_TOOLBAR } from './caretAnchor';
import { MarkdownEditor, type EditorChange, type EditorHandle } from './MarkdownEditor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The switch between Raw and Formatted keeps the place (REQ-10). The simulated browser has no layout, so the tests
 * supply one: the editor's visible area starts at TOP and is HEIGHT pixels high. A green test here proves the
 * distances asked for, not a place on the screen (checks 10.1 and 10.2 need a real browser).
 */
const TOP = 100;
const HEIGHT = 600;

function layout(view: EditorView) {
  view.scrollDOM.getBoundingClientRect = () => ({ top: TOP, bottom: TOP + HEIGHT, left: 0, right: 800, width: 800, height: HEIGHT, x: 0, y: TOP, toJSON: () => ({}) });
  Object.defineProperty(view.scrollDOM, 'clientHeight', { configurable: true, value: HEIGHT });
}

/** What a scroll effect asks for: CodeMirror keeps it in the effect's value. */
const target = (e: ReturnType<typeof keepCaretVisible>) => e.value as { range: { head: number }; y: string; yMargin: number };

const mounted: (() => void)[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()!();
  vi.unstubAllGlobals();
});

describe('caretOffset', () => {
  test('the distance of the caret line below the top of the visible area', () => {
    const view = new EditorView({ doc: 'a' });
    layout(view);
    expect(caretOffset(view, TOP + 240)).toBe(240);
    expect(caretOffset(view, TOP)).toBe(0);
    view.destroy();
  });

  test('null when the caret line is out of view or not drawn', () => {
    const view = new EditorView({ doc: 'a' });
    layout(view);
    expect(caretOffset(view, TOP - 1)).toBeNull();
    expect(caretOffset(view, TOP + HEIGHT)).toBeNull();
    expect(caretOffset(view, null)).toBeNull();
    expect(caretOffset(view, undefined)).toBeNull();
    view.destroy();
  });
});

describe('keepCaretVisible', () => {
  test('the distance before is the distance asked for after', () => {
    const view = new EditorView({ doc: 'a' });
    layout(view);
    const before = caretOffset(view, TOP + 312);
    const t = target(keepCaretVisible(7, before));
    expect(t).toMatchObject({ y: 'start', yMargin: 312 });
    expect(t.range.head).toBe(7);
    view.destroy();
  });

  test('a caret that was out of view goes to the nearest edge with 20 px of room, not to the centre', () => {
    const t = target(keepCaretVisible(3, null));
    expect(t).toMatchObject({ y: 'nearest', yMargin: EDGE_MARGIN });
    expect(EDGE_MARGIN).toBe(20);
  });
});

describe('scrollDelta (a table cell after Raw -> Formatted)', () => {
  test("the cell's row is moved to the height the caret's line had", () => {
    // The row is drawn at 500 on screen; the caret's line stood 150 below the top (at 250): scroll down by 250.
    expect(scrollDelta(TOP + 400, TOP + 430, TOP, HEIGHT, 150)).toBe(250);
    // Drawn higher than before: scroll up.
    expect(scrollDelta(TOP + 50, TOP + 80, TOP, HEIGHT, 150)).toBe(-100);
    // Already in place.
    expect(scrollDelta(TOP + 150, TOP + 180, TOP, HEIGHT, 150)).toBe(0);
  });

  test('a cell that was out of view comes to the nearest edge with 20 px of room', () => {
    // Above the visible area: its top lands 20 below the top.
    expect(scrollDelta(TOP - 300, TOP - 270, TOP, HEIGHT, null)).toBe(-320);
    // Below: its bottom lands 20 above the toolbar's room.
    const bottom = TOP + HEIGHT + 200;
    expect(scrollDelta(bottom - 30, bottom, TOP, HEIGHT, null)).toBe(200 + EDGE_MARGIN + TABLE_TOOLBAR);
    // Visible: it stays.
    expect(scrollDelta(TOP + 200, TOP + 230, TOP, HEIGHT, null)).toBe(0);
  });
});

const TABLE = '| Name | Role |\n| --- | --- |\n| Ann | lead |\n| Bob | a \\| b |\n';
const DOC = `# Plan\n\nBefore the table.\n\n${TABLE}\nAfter the table.\n`;

function mount(text: string, raw: boolean) {
  const parent = document.body.appendChild(document.createElement('div'));
  const root = createRoot(parent);
  const ref = createRef<EditorHandle>();
  const changes: EditorChange[] = [];
  const props = {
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
  };
  act(() => root.render(createElement(MarkdownEditor, props)));
  mounted.push(() => (act(() => root.unmount()), parent.remove()));
  const view = EditorView.findFromDOM(parent.querySelector('.cm-editor') as HTMLElement)!;
  return {
    view,
    changes,
    switchTo: (next: boolean) => act(() => root.render(createElement(MarkdownEditor, { ...props, raw: next }))),
    activeCell: () => (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.cm-table-wrap [data-row]') ?? null,
  };
}

describe('the switch in the editor', () => {
  test('is no undo step and leaves the document clean, both ways', () => {
    const e = mount(DOC, false);
    e.view.dispatch({ selection: { anchor: DOC.indexOf('After') + 3 } });
    const depth = undoDepth(e.view.state);
    e.switchTo(true);
    e.switchTo(false);
    e.switchTo(true);
    expect(e.view.state.doc.toString()).toBe(DOC);
    expect(undoDepth(e.view.state)).toBe(depth);
    expect(e.changes).toEqual([]);
    expect(e.view.state.selection.main.head).toBe(DOC.indexOf('After') + 3);
  });

  test('10.3: the caret in a cell in Raw has that cell focused in Formatted', () => {
    const e = mount(DOC, true);
    e.view.dispatch({ selection: { anchor: DOC.indexOf('lead') + 2 } });
    e.switchTo(false);
    const td = e.activeCell();
    expect(td).not.toBeNull();
    expect([td!.dataset.row, td!.dataset.col]).toEqual(['1', '1']);
    expect(e.changes).toEqual([]);
  });

  test('the caret in a focused cell lands in the source of that cell in Raw, and nothing is written', () => {
    const e = mount(DOC, true);
    e.view.dispatch({ selection: { anchor: DOC.indexOf('a \\| b') } });
    e.switchTo(false);
    const td = e.activeCell()!;
    expect(td.textContent).toBe('a | b');
    // The caret after "a | " as drawn: five characters of source, as the escaped pipe takes two.
    document.getSelection()!.collapse(td.firstChild!, 4);
    e.switchTo(true);
    expect(e.view.state.selection.main.head).toBe(DOC.indexOf('a \\| b') + 5);
    expect(e.view.state.doc.toString()).toBe(DOC);
    expect(e.changes).toEqual([]);
  });

  test('on a touch screen the switch gives the focus to no text field (REQ-23)', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener() {}, removeEventListener() {} }));
    const e = mount(DOC, true);
    e.view.dispatch({ selection: { anchor: DOC.indexOf('lead') + 2 } });
    const button = document.body.appendChild(document.createElement('button'));
    button.focus();
    e.switchTo(false);
    expect(document.activeElement).toBe(button);
    e.switchTo(true);
    expect(document.activeElement).toBe(button);
    button.remove();
  });
});

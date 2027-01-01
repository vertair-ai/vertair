import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { vi } from 'vitest';
import { createEditorState } from './extensions';
import { editorHost } from './host';
import { focusCaretCell, tableAt } from './tables';

function show(text: string) {
  const parent = document.body.appendChild(document.createElement('div'));
  const hostExt = editorHost.of({ docPath: () => 'git/library/d/doc.md', openThread: () => {} });
  const view = new EditorView({ state: createEditorState(text, false, hostExt), parent });
  return {
    view,
    doc: () => view.state.doc.toString(),
    /** The cell (r, c) of the n-th table on the page, as drawn now. */
    cell: (r: number, c: number, n = 0) =>
      view.contentDOM.querySelectorAll('.cm-table-wrap')[n].querySelector<HTMLElement>(`[data-row="${r}"][data-col="${c}"]`)!,
    done: () => (view.destroy(), parent.remove()),
  };
}

const fire = (el: Element, type: string, init: MouseEventInit = {}) => {
  const focusType = type === 'blur' || type === 'focus';
  const ev = focusType ? new FocusEvent(type, { cancelable: true }) : new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  return el.dispatchEvent(ev);
};

/** Types into the focused cell: appends the text, as the browser's contenteditable does. */
function type(text: string) {
  const td = document.activeElement as HTMLElement;
  expect(td.matches('[data-row]')).toBe(true);
  td.textContent = (td.textContent ?? '') + text;
}

/**
 * A press in `to`, with the events in the browser's order: mousedown, blur, focus, mouseup, click. The blur and
 * focus follow only when the mousedown did not prevent them, as in a real browser.
 */
function press(to: HTMLElement) {
  const from = document.activeElement as HTMLElement;
  const native = fire(to, 'mousedown');
  if (native) {
    fire(from, 'blur');
    to.focus();
  }
  fire(to, 'mouseup');
  fire(to, 'click');
}

function key(el: Element, k: string, init: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
}

const count = (s: string, ch: string) => s.split(ch).length - 1;

const TWO = '| a | b |\n|---|---|\n| c | d |\n';

describe('typing in a second cell (REQ-02)', () => {
  test('2.1: "x" in the first cell, a click into the second, "y": both letters, each once, in its own cell', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    press(e.cell(1, 1));
    expect(document.activeElement).toBe(e.cell(1, 1));
    type('y');
    fire(e.cell(1, 1), 'blur');
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | dy |\n');
    expect([count(e.doc(), 'x'), count(e.doc(), 'y')]).toEqual([1, 1]);
    e.done();
  });

  test('2.2: the same in cells of two different tables, the first table moving the second', () => {
    const e = show(`${TWO}\ntext\n\n${TWO}`);
    e.cell(1, 0, 0).focus();
    type('xxxx');
    press(e.cell(0, 1, 1));
    expect(document.activeElement).toBe(e.cell(0, 1, 1));
    type('y');
    fire(e.cell(0, 1, 1), 'blur');
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cxxxx | d |\n\ntext\n\n| a | by |\n|---|---|\n| c | d |\n');
    expect([count(e.doc(), 'xxxx'), count(e.doc(), 'y')]).toEqual([1, 1]);
    e.done();
  });

  test('2.3: a click into the next row puts the caret in that cell, at the pressed character', () => {
    const e = show('| a | b |\n|---|---|\n| cell | d |\n| efgh | i |\n');
    const d = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    d.caretRangeFromPoint = () => {
      const r = document.createRange();
      r.setStart(e.cell(2, 0).firstChild!, 2);
      return r;
    };
    try {
      e.cell(1, 0).focus();
      type('x');
      press(e.cell(2, 0));
      const td = e.cell(2, 0);
      expect(document.activeElement).toBe(td);
      const sel = document.getSelection()!;
      expect(sel.anchorNode).toBe(td.firstChild);
      expect(sel.anchorOffset).toBe(2);
      // The letter typed at the caret goes into that cell.
      td.textContent = 'efygh';
      fire(td, 'blur');
      expect(e.doc()).toBe('| a | b |\n|---|---|\n| cellx | d |\n| efygh | i |\n');
    } finally {
      Reflect.deleteProperty(d, 'caretRangeFromPoint');
    }
    e.done();
  });

  test('without a pressed character the caret stands at the end of the cell', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    press(e.cell(0, 1));
    const sel = document.getSelection()!;
    expect(document.activeElement).toBe(e.cell(0, 1));
    expect(sel.anchorNode).toBe(e.cell(0, 1).firstChild);
    expect(sel.anchorOffset).toBe(1);
    e.done();
  });

  test('2.4: a cell that loses the focus while the table is drawn again writes once, with no error', () => {
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a));
    const e = show(TWO);
    const first = e.cell(1, 0);
    first.focus();
    type('x');
    press(e.cell(1, 1));
    // The removed cell blurs late; nothing is written a second time.
    fire(first, 'blur');
    expect(first.isConnected).toBe(false);
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    expect(errors).toEqual([]);
    spy.mockRestore();
    e.done();
  });

  test('a press with no pending change leaves the browser to place the caret', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    expect(fire(e.cell(1, 1), 'mousedown')).toBe(true);
    e.done();
  });

  test('Tab still moves between cells and writes the change once', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    key(e.cell(1, 0), 'Tab');
    expect(document.activeElement).toBe(e.cell(1, 1));
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    e.done();
  });
});

describe('undo and redo inside a table (REQ-03)', () => {
  test('3.1 and 3.2: undo twice takes back the second change, then the first; redo twice brings both back in order', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    press(e.cell(1, 1));
    type('y');
    key(e.cell(1, 1), 'z', { ctrlKey: true });
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    expect(document.activeElement).toBe(e.cell(1, 1));
    key(document.activeElement!, 'z', { ctrlKey: true });
    expect(e.doc()).toBe(TWO);
    expect(document.activeElement).toBe(e.cell(1, 0));
    key(document.activeElement!, 'y', { ctrlKey: true });
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    key(document.activeElement!, 'Z', { metaKey: true, shiftKey: true });
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | dy |\n');
    expect(document.activeElement).toBe(e.cell(1, 1));
    expect([count(e.doc(), 'x'), count(e.doc(), 'y')]).toEqual([1, 1]);
    e.done();
  });

  test('3.3: undo takes back only the text still being typed, and redo brings it back', () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    fire(e.cell(1, 0), 'blur');
    e.cell(1, 0).focus();
    type('y');
    key(e.cell(1, 0), 'z', { ctrlKey: true });
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    key(document.activeElement!, 'y', { ctrlKey: true });
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cxy | d |\n');
    e.done();
  });

  test('3.4: after one undo inside a table, a letter typed at once stands in a cell', () => {
    const e = show(`text\n\n${TWO}`);
    e.cell(1, 1).focus();
    type('x');
    key(e.cell(1, 1), 'z', { ctrlKey: true });
    const td = document.activeElement as HTMLElement;
    expect(td.closest('.cm-table-wrap')).not.toBeNull();
    type('q');
    fire(td, 'blur');
    expect(e.doc()).toBe('text\n\n| a | b |\n|---|---|\n| c | dq |\n');
    e.done();
  });

  test('a step outside the table is undone too, and the focus goes to the text there', () => {
    const e = show(`text\n\n${TWO}`);
    e.view.dispatch({ changes: { from: 4, insert: '!' }, userEvent: 'input.type' });
    e.cell(1, 0).focus();
    type('x');
    key(e.cell(1, 0), 'z', { ctrlKey: true });
    key(document.activeElement!, 'z', { ctrlKey: true });
    expect(e.doc()).toBe(`text\n\n${TWO}`);
    expect(e.view.hasFocus).toBe(true);
    expect(document.activeElement).toBe(e.view.contentDOM);
    e.done();
  });

  test('with nothing to undo, the key changes nothing and the focus stays in the cell', () => {
    const e = show(TWO);
    const td = e.cell(1, 0);
    td.focus();
    key(td, 'z', { ctrlKey: true });
    expect(e.doc()).toBe(TWO);
    expect(document.activeElement).toBe(td);
    e.done();
  });

  test("the toolbar's Undo and Redo: the blur writes the cell, then the page's undo and redo act on it", () => {
    const e = show(TWO);
    e.cell(1, 0).focus();
    type('x');
    fire(e.cell(1, 0), 'blur');
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    undo(e.view);
    expect(e.doc()).toBe(TWO);
    redo(e.view);
    expect(e.doc()).toBe('| a | b |\n|---|---|\n| cx | d |\n');
    e.done();
  });

  test('tableAt and focusCaretCell are exported for other tracks', () => {
    const e = show(`text\n\n${TWO}`);
    expect(tableAt(e.view, 8)).toEqual({ from: 6, to: 6 + TWO.length - 1 });
    e.view.dispatch({ selection: { anchor: 6 + TWO.indexOf('d') } });
    expect(focusCaretCell(e.view)).toBe(true);
    expect(document.activeElement).toBe(e.cell(1, 1));
    e.view.dispatch({ selection: { anchor: 1 } });
    expect(focusCaretCell(e.view)).toBe(false);
    e.done();
  });
});

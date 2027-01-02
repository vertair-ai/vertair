import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createEditorState } from './extensions';
import { editorHost } from './host';

/**
 * Arrow keys beside a table (REQ-09). The simulated browser has no layout, so `coordsAtPos` is replaced: the line
 * that starts with `wrapped` is drawn as visual lines of WIDTH characters, each LINE pixels below the one before;
 * every other line is one visual line of its own. A green test here proves the decision, not a place on the screen.
 */
const WIDTH = 10;
const LINE = 20;
const PARA = 'aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd eeeeeeeee'; // 50 characters: five visual lines

function show(text: string, head: number, wrapped = PARA, assoc: -1 | 1 = 1) {
  const parent = document.body.appendChild(document.createElement('div'));
  const hostExt = editorHost.of({ docPath: () => 'git/library/d/doc.md', openThread: () => {} });
  const view = new EditorView({ state: createEditorState(text, false, hostExt), parent });
  const start = text.indexOf(wrapped);
  view.coordsAtPos = (pos: number, side: -1 | 1 = 1) => {
    const line = view.state.doc.lineAt(pos);
    let top = line.number * 1000;
    if (line.from === start) {
      const at = pos - line.from;
      // At a wrap point the position ends the visual line before (side -1) or starts the next one (side 1).
      const row = at > 0 && at % WIDTH === 0 && side < 0 ? at / WIDTH - 1 : Math.floor(at / WIDTH);
      top += Math.min(row, Math.ceil(line.length / WIDTH) - 1) * LINE;
    }
    return { left: 0, right: 0, top, bottom: top + LINE };
  };
  view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(head, assoc)]) });
  view.contentDOM.focus();
  return {
    view,
    q: (sel: string) => Array.from(view.contentDOM.querySelectorAll<HTMLElement>(sel)),
    press: (key: string) => view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    inCell: () => !!(document.activeElement as HTMLElement | null)?.closest('.cm-table-wrap'),
    done: () => (view.destroy(), parent.remove()),
  };
}

const TABLE = '| h | i |\n| - | - |\n| a | b |\n| c | d |';

describe('Down from a wrapped paragraph before a table', () => {
  const src = `${PARA}\n${TABLE}\n\nafter`;

  test('9.1: from a visual line above the last one, Down is left to the native motion and the table is not entered', () => {
    for (const head of [0, 15, 25, 35]) {
      const e = show(src, head);
      e.press('ArrowDown');
      expect(e.inCell()).toBe(false);
      e.done();
    }
  });

  test('9.1: from the last visual line, Down enters the first cell of the first row', () => {
    for (const head of [41, 45, PARA.length]) {
      const e = show(src, head);
      e.press('ArrowDown');
      expect(document.activeElement).toBe(e.q('th')[0]);
      e.done();
    }
  });

  test('at a wrap point, the caret drawn at the end of the fourth visual line does not enter the table', () => {
    const e = show(src, 40, PARA, -1);
    e.press('ArrowDown');
    expect(e.inCell()).toBe(false);
    e.done();
  });

  test('at a wrap point, the caret drawn at the start of the fifth visual line enters the table', () => {
    const e = show(src, 40, PARA, 1);
    e.press('ArrowDown');
    expect(document.activeElement).toBe(e.q('th')[0]);
    e.done();
  });
});

describe('Up from a wrapped paragraph under a table', () => {
  const src = `before\n\n${TABLE}\n${PARA}`;
  const start = src.indexOf(PARA);

  test('9.2: from a visual line below the first one, Up is left to the native motion and the table is not entered', () => {
    for (const at of [12, 25, 35, PARA.length]) {
      const e = show(src, start + at);
      e.press('ArrowUp');
      expect(e.inCell()).toBe(false);
      e.done();
    }
  });

  test('9.2: from the first visual line, Up enters the first cell of the last row', () => {
    for (const at of [0, 5, 9]) {
      const e = show(src, start + at);
      e.press('ArrowUp');
      expect(document.activeElement).toBe(e.q('td')[2]);
      e.done();
    }
  });
});

describe('the empty line beside a table', () => {
  const src = `before\n\n${TABLE}\n\nafter`;

  test('9.3: Up from the empty line under a table enters the first cell of the last row', () => {
    const e = show(src, src.indexOf('\n\nafter') + 1);
    e.press('ArrowUp');
    expect(document.activeElement).toBe(e.q('td')[2]);
    e.done();
  });

  test('the empty line is a stop of its own: Down from "before" stops on it, the next Down enters the first row', () => {
    const e = show(src, 3);
    e.press('ArrowDown');
    expect(e.inCell()).toBe(false);
    expect(e.view.state.selection.main.head).toBe(src.indexOf('\n\n|') + 1);
    e.press('ArrowDown');
    expect(document.activeElement).toBe(e.q('th')[0]);
    e.done();
  });

  test('a selection that is not empty keeps the present behaviour: the table is not entered', () => {
    const e = show(src, 0);
    e.view.dispatch({ selection: { anchor: 0, head: 3 } });
    e.press('ArrowDown');
    expect(e.inCell()).toBe(false);
    e.done();
  });
});

describe('the space around a table', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../styles/editor.css'), 'utf8');
  const rule = css.match(/\.cm-table-wrap\s*\{([^}]*)\}/)?.[1] ?? '';

  test('the table wrapper has no margin, which the height map of the editor does not count', () => {
    expect(rule).not.toBe('');
    expect(rule).not.toMatch(/margin/);
  });

  test('the distance around the table stays 8 pixels, as padding', () => {
    expect(rule).toMatch(/padding:\s*8px 0\s*;/);
  });
});

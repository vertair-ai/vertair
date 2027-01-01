import { undo } from '@codemirror/commands';
import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { createEditorState } from './extensions';

function setup(doc: string, at: number, to = at, raw = false) {
  const view = new EditorView({ state: createEditorState(doc, raw) });
  view.dispatch({ selection: { anchor: at, head: to } });
  return view;
}
const press = (view: EditorView, shiftKey = false) =>
  runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true }), 'editor');
const text = (view: EditorView) => view.state.doc.toString();
/** The position of the start of line `n` (1-based) of `doc`. */
const lineStart = (doc: string, n: number) => doc.split('\n').slice(0, n - 1).reduce((p, l) => p + l.length + 1, 0);

/** The node names of the top-level blocks, and the number of rows of each table. */
function blocks(state: EditorState): string[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  const out: string[] = [];
  for (let c = tree.topNode.firstChild; c; c = c.nextSibling) {
    if (c.name === 'Table') out.push(`Table(${c.getChildren('TableHeader').length + c.getChildren('TableRow').length} rows)`);
    else out.push(c.name);
  }
  return out;
}
const nodeAt = (state: EditorState, line: number) => {
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  const names: string[] = [];
  for (let n: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(state.doc.line(line).to, -1); n; n = n.parent) names.push(n.name);
  return names;
};

/** Presses Tab (or Shift+Tab), checks the whole source, then checks that one undo restores the source before. */
function tabCase(doc: string, line: number, expected: string, shift = false, selectTo?: number) {
  const at = lineStart(doc, line) + doc.split('\n')[line - 1].length;
  const v = setup(doc, selectTo === undefined ? at : lineStart(doc, line), selectTo === undefined ? at : selectTo);
  expect(press(v, shift)).toBe(true);
  expect(text(v)).toBe(expected);
  if (expected !== doc) {
    undo(v);
    expect(text(v)).toBe(doc);
  }
  return v;
}

const TABLE = '| a | b |\n| - | - |\n| 1 | 2 |';

/** Types `chars` one by one at the caret, as the person would. */
function type(view: EditorView, chars: string) {
  for (const ch of chars) view.dispatch(view.state.replaceSelection(ch), { userEvent: 'input.type' });
}

describe('REQ-01: text under a table', () => {
  it('1.1 typing "hello" on the empty line under a table makes a paragraph; the table keeps its rows', () => {
    const doc = `${TABLE}\n`;
    const v = setup(doc, doc.length);
    expect(blocks(v.state)).toEqual(['Table(2 rows)']);
    type(v, 'hello');
    expect(text(v)).toBe(`${TABLE}\nhello`);
    expect(blocks(v.state)).toEqual(['Table(2 rows)', 'Paragraph']);
    // From the first character on.
    expect(blocks(createEditorState(`${TABLE}\nh`, false))).toEqual(['Table(2 rows)', 'Paragraph']);
  });
  it.each([
    ['- item', 'BulletList'],
    ['1. item', 'OrderedList'],
  ])('1.2 typing "%s" under a table starts a list and leaves the table as it was', (typed, list) => {
    const doc = `${TABLE}\n`;
    const v = setup(doc, doc.length);
    type(v, typed);
    expect(text(v)).toBe(`${TABLE}\n${typed}`);
    expect(blocks(v.state)).toEqual(['Table(2 rows)', list]);
    // A list marker ends the table even when the line holds a pipe.
    expect(blocks(createEditorState(`${TABLE}\n${typed} | x`, false))).toEqual(['Table(2 rows)', list]);
  });
  it('1.3 opening a document with a line directly under a table changes no byte', () => {
    const doc = `# T\n\n${TABLE}\nhello\nworld \\| not a pipe\n\nend\n`;
    for (const raw of [false, true]) {
      const state = createEditorState(doc, raw);
      expect(state.doc.toString()).toBe(doc);
      const v = new EditorView({ state });
      expect(text(v)).toBe(doc);
      expect(v.state.doc).toBe(state.doc);
      v.destroy();
    }
    expect(blocks(createEditorState(doc, false))).toEqual(['ATXHeading1', 'Table(2 rows)', 'Paragraph', 'Paragraph']);
  });
  it('1.4 a line with a pipe under a table is still a row', () => {
    expect(blocks(createEditorState(`${TABLE}\n| a | b |`, false))).toEqual(['Table(3 rows)']);
    expect(blocks(createEditorState(`${TABLE}\nx | y`, false))).toEqual(['Table(3 rows)']);
  });
  it('a --- line under a table leaves the table a table and becomes a thematic break', () => {
    expect(blocks(createEditorState(`${TABLE}\n---`, false))).toEqual(['Table(2 rows)', 'HorizontalRule']);
  });
  it('a line under a table can be a heading or a quote', () => {
    expect(blocks(createEditorState(`${TABLE}\n# h`, false))).toEqual(['Table(2 rows)', 'ATXHeading1']);
    expect(blocks(createEditorState(`${TABLE}\n> q`, false))).toEqual(['Table(2 rows)', 'Blockquote']);
  });
});

describe('REQ-04: Tab nests list items, and the numbers follow', () => {
  const ABC = '1. a\n2. b\n3. c';
  const NESTED = '1. a\n   1. b\n2. c';
  it('4.1 Tab on "b" nests it under "a" and renumbers both lists', () => {
    tabCase(ABC, 2, NESTED);
  });
  it('4.2 Shift+Tab on the nested "b" gives the first source again', () => {
    tabCase(NESTED, 2, ABC, true);
  });
  it('4.3 a task item with two items under it moves with them by the same step', () => {
    const doc = '- [ ] one\n- [x] two\n  - three\n  - four\n- five';
    tabCase(doc, 2, '- [ ] one\n  - [x] two\n    - three\n    - four\n- five');
  });
  it('4.4 the first item of a list stays a list item after four Tabs', () => {
    for (const doc of ['- a\n- b', '1. a\n2. b']) {
      const v = setup(doc, 1);
      for (let i = 0; i < 4; i++) expect(press(v)).toBe(true);
      expect(text(v)).toBe(`  ${doc}`);
      expect(nodeAt(v.state, 1)).toContain('ListItem');
      expect(nodeAt(v.state, 1)).not.toContain('CodeBlock');
    }
  });
  it('4.5 one undo takes back a Tab that changed three numbers', () => {
    const doc = '1. a\n2. b\n3. c\n4. d\n5. e';
    const v = setup(doc, lineStart(doc, 2), lineStart(doc, 3) + 4);
    press(v);
    expect(text(v)).toBe('1. a\n   1. b\n   2. c\n2. d\n3. e');
    undo(v);
    expect(text(v)).toBe(doc);
  });

  it.each([
    ['- ', '- a\n- b', 2, '- a\n  - b'],
    ['1. ', '1. a\n2. b', 2, '1. a\n   1. b'],
    ['10. ', '9. i\n10. j\n11. k', 3, '9. i\n10. j\n    1. k'],
    ['1)', '1) a\n2) b\n3) c', 2, '1) a\n   1) b\n2) c'],
  ])('the marker goes where the text of the item above begins (%s)', (_name, doc, line, expected) => {
    tabCase(doc, line, expected);
  });
  it('Shift+Tab puts the marker where the marker of the item around it stands', () => {
    tabCase('9. i\n10. j\n    1. k', 3, '9. i\n10. j\n11. k', true);
    tabCase('- a\n  - b\n    - c', 3, '- a\n  - b\n  - c', true);
  });
  it('an item with children moves out with them, and they keep their place under it', () => {
    tabCase('1. a\n   1. b\n      1. c\n   2. d', 2, '1. a\n2. b\n   1. c\n   2. d', true);
  });
  it('with two items selected, both move by the step of the first', () => {
    const doc = '- a\n- b\n- c';
    tabCase(doc, 2, '- a\n  - b\n  - c', false, doc.length);
  });
  it('a list in a quote keeps its quote marks', () => {
    tabCase('> 1. a\n> 2. b\n> 3. c', 2, '> 1. a\n>    1. b\n> 2. c');
    tabCase('> 1. a\n>    1. b\n> 2. c', 2, '> 1. a\n> 2. b\n> 3. c', true);
  });
  it('a list that begins with 5 counts on from 5', () => {
    tabCase('5. a\n6. b\n7. c\n8. d', 2, '5. a\n   1. b\n6. c\n7. d');
  });
  it('a document indented with two spaces', () => {
    tabCase('  - a\n  - b', 2, '  - a\n    - b');
    tabCase('  - a\n    - b', 2, '  - a\n  - b', true);
    tabCase('  - a\n  - b', 1, '  - a\n  - b');
  });
  it('Shift+Tab at the top level takes away only the spaces in front of the marker', () => {
    tabCase('  1. a\n  2. b', 1, '1. a\n  2. b', true);
    tabCase('1. a', 1, '1. a', true);
  });
  it('the first item of a nested list does not move', () => {
    tabCase('- a\n  - b\n  - c', 2, '- a\n  - b\n  - c');
  });
  it('tab characters in the indentation count to the next multiple of four and are written as spaces', () => {
    tabCase('1. a\n\t1. b\n\t2. c\n2. d', 3, '1. a\n\t1. b\n       1. c\n2. d');
  });
  it('numbers in code blocks and in other lists stay as they are', () => {
    const doc = '```\n1. x\n3. y\n```\n\n1. a\n2. b\n\n# h\n\n7. p\n9. q';
    tabCase(doc, 7, '```\n1. x\n3. y\n```\n\n1. a\n   1. b\n\n# h\n\n7. p\n9. q');
  });
  it('outside a list Tab is not handled, so the focus moves on', () => {
    const v = setup('plain text', 3);
    expect(press(v)).toBe(false);
    expect(text(v)).toBe('plain text');
  });
});

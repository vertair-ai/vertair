import { render } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { createElement } from 'react';
import { MarkdownView } from '../components/MarkdownView';
import { createEditorState } from './extensions';

/**
 * REQ-11: lists are laid out by depth. jsdom has no layout, so these tests check the classes and `--depth` that the CSS
 * turns into edges; the measured edges need a real browser.
 */

/** A live-preview editor over `text` with the caret at `caret`. */
function show(text: string, caret = text.length) {
  const parent = document.body.appendChild(document.createElement('div'));
  parent.className = 'doc-editor';
  const view = new EditorView({ state: createEditorState(text, false), parent });
  view.dispatch({ selection: { anchor: caret } });
  const q = (sel: string) => Array.from(view.contentDOM.querySelectorAll<HTMLElement>(sel));
  return { view, q, move: (to: number) => view.dispatch({ selection: { anchor: to } }), done: () => (view.destroy(), parent.remove()) };
}

/** Each shown line of `root`: its text, whether it is a list line, a first line, and its depth. */
function lines(root: ParentNode) {
  return Array.from(root.querySelectorAll<HTMLElement>('.cm-line')).map((l) => ({
    text: l.textContent,
    li: l.classList.contains('cm-li'),
    first: l.classList.contains('cm-li-first'),
    depth: l.style.getPropertyValue('--depth'),
  }));
}

const THREE = '- one\n  - two\n    - three\n\nafter';

describe('REQ-11: lists are laid out by depth', () => {
  test('three levels get the list classes and depths 0, 1 and 2; the source keeps its characters', () => {
    const e = show(THREE);
    expect(lines(e.view.contentDOM)).toEqual([
      { text: '•one', li: true, first: true, depth: '0' },
      { text: '•two', li: true, first: true, depth: '1' },
      { text: '•three', li: true, first: true, depth: '2' },
      // The empty line directly under the item takes its padding, so a caret there stands where typed text will go.
      { text: '', li: true, first: false, depth: '2' },
      { text: 'after', li: false, first: false, depth: '' },
    ]);
    // The indent of the source is drawn as padding, and each bullet stands in its marker box.
    expect(e.q('.cm-list-box > .cm-bullet')).toHaveLength(3);
    expect(e.view.state.doc.toString()).toBe(THREE);
    e.done();
  });

  test('a further line of an item is a list line of the same depth, not a first line, and shows without its indent', () => {
    const doc = '- one\n  - two\n    more of two\n\nafter';
    const e = show(doc);
    expect(lines(e.view.contentDOM).slice(0, 3)).toEqual([
      { text: '•one', li: true, first: true, depth: '0' },
      { text: '•two', li: true, first: true, depth: '1' },
      { text: 'more of two', li: true, first: false, depth: '1' },
    ]);
    expect(e.view.state.doc.toString()).toBe(doc);
    e.done();
  });

  test('a lazy further line, typed without indent, also lines up under the text', () => {
    const e = show('- one\nlazy\n\nafter');
    expect(lines(e.view.contentDOM)[1]).toEqual({ text: 'lazy', li: true, first: false, depth: '0' });
    e.done();
  });

  test('an item in a quote is a quote line and a list line; its marks and indent are hidden', () => {
    const doc = '> - one\n>   - two\n\nafter';
    const e = show(doc);
    const shown = Array.from(e.view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')).slice(0, 2);
    expect(shown.map((l) => l.classList.contains('cm-quote') && l.classList.contains('cm-li'))).toEqual([true, true]);
    expect(lines(e.view.contentDOM).slice(0, 2)).toEqual([
      { text: '•one', li: true, first: true, depth: '0' },
      { text: '•two', li: true, first: true, depth: '1' },
    ]);
    expect(e.view.state.doc.toString()).toBe(doc);
    e.done();
  });

  test('a task box, a bullet and a number at one level each take the marker box', () => {
    const doc = '- [ ] task\n- bullet\n1. number\n\nafter';
    const e = show(doc);
    const l = lines(e.view.contentDOM);
    expect(l.filter((x) => x.first).map((x) => [x.text, x.depth])).toEqual([
      [' task', '0'],
      ['•bullet', '0'],
      ['1. number', '0'],
    ]);
    expect(e.q('.cm-task-box')).toHaveLength(1);
    // The space after the box stays in the text and is drawn with no width.
    expect(e.q('.cm-task-gap').map((n) => n.textContent)).toEqual([' ']);
    expect(e.q('.cm-list-box > .cm-bullet')).toHaveLength(1);
    // The number and its space share one box.
    expect(e.q('.cm-list-box.cm-list-number').map((n) => n.textContent)).toEqual(['1. ']);
    e.done();
  });

  test('with the caret in a task line, its marker source takes no width beside the box', () => {
    const doc = '- [ ] task\n\nafter';
    const e = show(doc, 8);
    expect(e.q('.cm-task-src').map((n) => n.textContent)).toEqual(['- ']);
    expect(e.q('.cm-task-box')).toHaveLength(1);
    e.done();
  });

  test('with the caret in a bullet line, the source stands in the same marker box; the line keeps its classes', () => {
    const doc = '- one\n- two\n\nafter';
    const e = show(doc, doc.length);
    const before = lines(e.view.contentDOM);
    e.move(3);
    expect(e.q('.cm-list-box').map((n) => n.textContent)).toEqual(['- ', '•']);
    expect(lines(e.view.contentDOM).map(({ li, first, depth }) => ({ li, first, depth }))).toEqual(before.map(({ li, first, depth }) => ({ li, first, depth })));
    e.done();
  });

  test('the empty line directly under an item gets the item padding; a second one, and one under an empty item, do not', () => {
    const e = show('- one\n\n\nafter', 6);
    expect(lines(e.view.contentDOM).slice(0, 3)).toEqual([
      { text: '•one', li: true, first: true, depth: '0' },
      { text: '', li: true, first: false, depth: '0' },
      { text: '', li: false, first: false, depth: '' },
    ]);
    e.done();
    const empty = show('- \n\nafter', 0);
    expect(lines(empty.view.contentDOM)[1]).toEqual({ text: '', li: false, first: false, depth: '' });
    empty.done();
  });

  test('a list in MarkdownView has the same classes and depths', () => {
    const { container } = render(createElement(MarkdownView, { text: THREE }));
    expect(container.querySelector('.doc-editor')).not.toBeNull();
    expect(lines(container).slice(0, 3)).toEqual([
      { text: '•one', li: true, first: true, depth: '0' },
      { text: '•two', li: true, first: true, depth: '1' },
      { text: '•three', li: true, first: true, depth: '2' },
    ]);
  });
});

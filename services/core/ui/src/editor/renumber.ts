/**
 * Tab / Shift+Tab on list lines: nest an item under the item above it (or move it out a level), move the lines that
 * belong to it by the same step, and renumber the ordered lists that the move touches, all in one transaction, so a
 * single undo restores the old places and the old numbers together.
 */
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { ChangeSet, EditorSelection, EditorState, Transaction, type ChangeSpec, type TransactionSpec } from '@codemirror/state';
import type { Command, EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

/** The syntax tree of `state` parsed to its end (bounded at 5 s), so list structure is never read from a partial parse. */
const fullTree = (state: EditorState) => ensureSyntaxTree(state, state.doc.length, 5000) ?? syntaxTree(state);

/** The quote marks at the start of a line (`> `, `>> `, `> > `); list indentation is measured and written after them. */
const QUOTE_PREFIX = /^(?:[ \t]*>[ ]?)*/;
/** A list line, inside quotes or not: the marker is a bullet, or 1–9 digits and `.` or `)`. */
export const LIST_LINE = /^(?:[ \t]*>[ ]?)*[ \t]*([-*+]|\d{1,9}[.)])([ \t]|$)/;

/** The visual width of `text` starting at column `start`: a tab counts up to the next multiple of four. */
function width(text: string, start = 0): number {
  let col = start;
  for (const ch of text) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col - start;
}

/** The column of document position `pos` on its line. */
function columnAt(state: EditorState, pos: number): number {
  const line = state.doc.lineAt(pos);
  return width(line.text.slice(0, pos - line.from));
}

/** The column where the text of a list item begins: after its marker and the spaces that follow it (at most four). */
function textColumn(state: EditorState, item: SyntaxNode): number {
  const mark = item.getChild('ListMark');
  if (!mark) return columnAt(state, item.from);
  const line = state.doc.lineAt(mark.to);
  const rest = line.text.slice(mark.to - line.from);
  const spaces = /^[ \t]*/.exec(rest)![0];
  const markEnd = columnAt(state, mark.to);
  const gap = width(spaces, markEnd);
  // An empty item, or one whose text is an indented code block, has its content one column after the marker.
  return markEnd + (spaces.length === rest.length || gap > 4 || gap === 0 ? 1 : gap);
}

/** The outermost `ListItem` whose marker stands on `line`, or null when the parser sees no list item there. */
function itemOnLine(state: EditorState, line: { from: number; to: number }): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  fullTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (found) return false;
      if (node.name === 'ListItem' && node.from >= line.from && node.from <= line.to) {
        found = node.node;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

/** The first line of the selection that the parser reads as a list item, with that item. */
function firstListItem(state: EditorState): { line: { from: number; to: number; text: string }; item: SyntaxNode } | null {
  for (const r of state.selection.ranges) {
    const last = state.doc.lineAt(!r.empty && r.to === state.doc.lineAt(r.to).from ? r.to - 1 : r.to).number;
    for (let n = state.doc.lineAt(r.from).number; n <= last; n++) {
      const line = state.doc.line(n);
      if (!LIST_LINE.test(line.text)) continue;
      const item = itemOnLine(state, line);
      if (item) return { line, item };
    }
  }
  return null;
}

const listItemParent = (item: SyntaxNode): SyntaxNode | null => {
  const list = item.parent;
  return list?.parent?.name === 'ListItem' ? list.parent : null;
};

/** The column of the marker of a list item (the item's own range can start at the line's indentation). */
const markColumn = (state: EditorState, item: SyntaxNode) => columnAt(state, (item.getChild('ListMark') ?? item).from);

const previousItem = (item: SyntaxNode): SyntaxNode | null => {
  for (let s = item.prevSibling; s; s = s.prevSibling) if (s.name === 'ListItem') return s;
  return null;
};

/**
 * The number of columns to add (Tab) or take away (Shift+Tab, `out`) on the lines of the first selected list item, or
 * null when the selection holds no list item. Tab puts the marker where the text of the item above it begins; Shift+Tab
 * puts it where the marker of the item around it stands. The first item of a top-level list moves two columns once and
 * then no further, so it never becomes an indented code block.
 */
export function listShift(state: EditorState, out: boolean): number | null {
  const found = firstListItem(state);
  if (!found) return null;
  const { line, item } = found;
  const markCol = markColumn(state, item);
  const parent = listItemParent(item);
  if (out) {
    if (parent) return markColumn(state, parent) - markCol;
    const quote = QUOTE_PREFIX.exec(line.text)![0];
    const indent = /^[ \t]*/.exec(line.text.slice(quote.length))![0];
    return -width(indent, width(quote));
  }
  const sibling = previousItem(item);
  if (sibling) return Math.max(0, textColumn(state, sibling) - markCol);
  if (parent) return 0;
  const quote = QUOTE_PREFIX.exec(line.text)![0];
  return /^[ \t]/.test(line.text.slice(quote.length)) ? 0 : 2;
}

/** Changes that move every non-blank line of the selection by `step` columns, after any quote marks, as spaces. */
function shiftChanges(state: EditorState, step: number): ChangeSpec[] {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const last = state.doc.lineAt(!r.empty && r.to === state.doc.lineAt(r.to).from ? r.to - 1 : r.to).number;
    for (let n = state.doc.lineAt(r.from).number; n <= last; n++) lines.add(n);
  }
  const changes: ChangeSpec[] = [];
  for (const n of [...lines].sort((a, b) => a - b)) {
    const line = state.doc.line(n);
    if (!line.text.trim()) continue;
    const quote = QUOTE_PREFIX.exec(line.text)![0];
    const indent = /^[ \t]*/.exec(line.text.slice(quote.length))![0];
    const now = width(indent, width(quote));
    const next = Math.max(0, now + step);
    const insert = ' '.repeat(next);
    if (insert === indent) continue;
    const from = line.from + quote.length;
    changes.push({ from, to: from + indent.length, insert });
  }
  return changes;
}

/** The indent command itself: moves the selected list lines by the step of the first one. */
const shiftList = (out: boolean): Command => (view) => {
  const { state } = view;
  const step = listShift(state, out);
  if (step === null) return false;
  // A zero step still handles the key, so the focus stays in the editor.
  if (step === 0) return true;
  const changes = shiftChanges(state, step);
  if (!changes.length) return true;
  view.dispatch(state.update({ changes, userEvent: out ? 'delete.dedent' : 'input.indent' }));
  return true;
};

/**
 * Number edits that keep the ordered lists touched by `changed` (ranges of the new document) consecutive:
 * each list counts up from its first item, and a list that starts on a changed line, or sits under a changed
 * item, starts again at 1 (an item that was just nested, or the items it adopted when it moved out).
 * Only the digits are rewritten; the delimiter and everything else stay as typed.
 */
function renumberChanges(state: EditorState, changed: { from: number; to: number }[]): ChangeSpec[] {
  // Compared by whole lines: a list's range starts after its indent, but an indent edit lives in that indent.
  const hit = (from: number, to: number) => {
    const a = state.doc.lineAt(from).from;
    const b = state.doc.lineAt(to).to;
    return changed.some((c) => c.from <= b && c.to >= a);
  };
  const out: ChangeSpec[] = [];
  fullTree(state).iterate({
    enter(node) {
      if (node.name !== 'OrderedList') return;
      const list = node.node;
      const parent = list.parent;
      const underChanged = parent?.name === 'ListItem' && hit(state.doc.lineAt(parent.from).from, state.doc.lineAt(parent.from).to);
      if (!hit(list.from, list.to) && !underChanged) return;
      const items = [];
      for (let c = list.firstChild; c; c = c.nextSibling) if (c.name === 'ListItem') items.push(c);
      const marks = items.map((i) => i.getChild('ListMark')).filter((m) => m !== null);
      if (!marks.length) return;
      const firstLine = state.doc.lineAt(marks[0].from);
      const restart = parent !== null && parent.name === 'ListItem' && (underChanged || hit(firstLine.from, firstLine.to));
      const firstText = state.doc.sliceString(marks[0].from, marks[0].to);
      let n = restart ? 1 : parseInt(firstText, 10);
      for (const m of marks) {
        const text = state.doc.sliceString(m.from, m.to);
        const digits = /^\d+/.exec(text);
        if (digits && digits[0] !== String(n)) out.push({ from: m.from, to: m.from + digits[0].length, insert: String(n) });
        n++;
      }
    },
  });
  return out;
}

/** The selection widened to cover the whole of every list item that starts on a selected line, so its children move with it. */
function withChildren(state: EditorState): EditorSelection {
  return EditorSelection.create(
    state.selection.ranges.map((r) => {
      const first = state.doc.lineAt(r.from);
      // Like indentMore/indentLess: a non-empty range that ends at a line's start does not include that line.
      const last = state.doc.lineAt(!r.empty && r.to === state.doc.lineAt(r.to).from ? r.to - 1 : r.to);
      let to = r.to;
      fullTree(state).iterate({
        from: first.from,
        to: last.to,
        enter(node) {
          if (node.name === 'ListItem' && node.from >= first.from && node.from <= last.to) to = Math.max(to, node.to);
        },
      });
      return EditorSelection.range(r.from, to, r.goalColumn);
    }),
    state.selection.mainIndex,
  );
}

/** Wraps an indent command so the ordered lists it touches are renumbered in the same transaction (one undo step). */
export const renumberAfter = (command: Command): Command => (view) => {
  const { state } = view;
  const wide = withChildren(state);
  const probeState = wide.eq(state.selection) ? state : state.update({ selection: wide }).state;
  const got: { tr?: TransactionSpec | Transaction } = {};
  const probe = { state: probeState, dispatch: (tr: TransactionSpec | Transaction) => void (got.tr = tr) } as unknown as EditorView;
  if (!command(probe)) return false;
  if (!got.tr) return true;
  const tr1 = got.tr instanceof Transaction ? got.tr : probeState.update(got.tr);
  if (!tr1.docChanged) {
    if (probeState === state) view.dispatch(tr1);
    return true;
  }
  const selection = state.selection.map(tr1.changes, 1);
  const changed: { from: number; to: number }[] = [];
  tr1.changes.iterChangedRanges((_a, _b, from, to) => void changed.push({ from, to }));
  const specs = renumberChanges(tr1.state, changed);
  if (!specs.length) {
    view.dispatch({ changes: tr1.changes, selection, userEvent: tr1.annotation(Transaction.userEvent), scrollIntoView: true });
    return true;
  }
  const rc = ChangeSet.of(specs, tr1.newDoc.length);
  view.dispatch({
    changes: tr1.changes.compose(rc),
    selection: selection.map(rc, 1),
    userEvent: tr1.annotation(Transaction.userEvent),
    scrollIntoView: true,
  });
  return true;
};

/** Tab (`out` false) or Shift+Tab (`out` true) on list lines, with the touched ordered lists renumbered. */
export const indentList = (out: boolean): Command => renumberAfter(shiftList(out));

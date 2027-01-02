import { isolateHistory, redo, redoDepth, selectAll, undo, undoDepth } from '@codemirror/commands';
import { EditorState, Transaction, type Extension, type StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { caretOffset, keepCaretVisible, keepCellInPlace } from './caretAnchor';
import { linkAt } from './linkAt';
import { caretCell, cellLinkAt, cellSourcePos, focusTableCell, releaseTable, runTableOp, tableTargetListener, type TableOp, type TableTarget } from './tables';
import { type Format } from '../components/formatting';
import { diff, formatView } from './formatCommands';
import { createCommentThread, formatCommentMarker, normalizeAnchor, serializeCommentThread, effectiveCommentCreationPosition, AGENT_GUIDANCE, hasAgentGuidance } from '../comment-threads';
import { commentThreadCreationChanges } from '../comment-threads/editor/codemirror';
import { createEditorState, modeCompartment, modeExtension } from './extensions';
import { editorHost } from './host';
import { activeThread, setActiveThread, threadEdit } from './threads';
import { normalizeEol } from '../document/eol';

export interface EditorChange {
  text: string;
  canUndo: boolean;
  canRedo: boolean;
}

export interface EditorSelection {
  from: number;
  to: number;
  /** Viewport position just after the end of a non-empty selection (for the comment button). */
  x: number;
  y: number;
}

export interface EditorHandle {
  undo(): void;
  redo(): void;
  /** Applies a toolbar format to the selection as ordinary editor changes. */
  format(format: Format, url?: string): void;
  /** Replaces the document text (comment-thread operations) as one undoable change; only the differing middle is touched. */
  setText(next: string): void;
  /**
   * Puts a new text (a reload: the file as read again) in place of the present one as the smallest single change,
   * one undo step of its own. Line breaks are taken in the editor's form. The caret stays at its character when that
   * character is kept, and the line at the top of the window stays; the Formatted or Raw view is not touched.
   */
  replaceText(next: string): void;
  /**
   * Brings the text at `offset` into view. With `select` (a heading from the outline) it goes to the top of the canvas and
   * the caret goes there; without it (a comment's marker) the text moves only when the offset is out of sight, and then
   * only as far as needed, with 20 pixels of space.
   */
  reveal(offset: number, select?: boolean): void;
  /** Scrolls the caret into view: the focused table cell when one has the focus, else the editor's caret; nothing without the focus. */
  scrollCaretIntoView(): void;
  /**
   * Opens a thread on the selection `{from, to}` or at a caret offset: the marker goes where `safeMarkerPosition`
   * puts it and the block (with the agent note, once per file) at the end, as one undoable change.
   * Returns the new document text, or throws (e.g. an author name the format cannot hold).
   */
  createThread(target: { from: number; to: number } | number, author: string, body: string): string;
  /** Copies the selection to the clipboard (throws a clear error when the browser refuses). */
  copy(): Promise<void>;
  /** Copies the selection to the clipboard and deletes it. */
  cut(): Promise<void>;
  /** Replaces the selection with the clipboard text. */
  paste(): Promise<void>;
  selectAll(): void;
  /** Collapses the selection to its end. */
  collapse(): void;
  focus(): void;
  /** Runs a table toolbar action on the focused table cell. */
  tableAction(op: TableOp): void;
  /** Puts the focus back in the table cell the toolbar acts on. */
  focusTableCell(): void;
  /** The toolbar lost focus for good: the caret is no longer in a table. */
  releaseTable(): void;
  /** Where the caret is on the screen, in viewport pixels (in the focused table cell when one has it), or null. */
  caretRect(): CaretRect | null;
}

export interface CaretRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Props {
  /** The active tab; each tab keeps its own editor state (text, caret, undo history) and scroll. */
  tabId: number;
  /** The tab's text, used only to create its editor state the first time it is shown. */
  text: string;
  raw: boolean;
  /** Ids of every open tab; the state of a closed tab is dropped. */
  tabIds: number[];
  onChange: (id: number, change: EditorChange) => void;
  onSelection: (selection: EditorSelection | null, head: number) => void;
  /** Path of the document in the active tab; relative images are read from beside it. */
  docPath: string | null;
  /** A 💬 / ✅ marker was clicked. */
  onOpenThread: (id: string, ordinal: number) => void;
  /** The focused table cell changed: null when the caret is not in a table. */
  onTable: (target: TableTarget | null) => void;
  /** Right-click in the text; the caret has already moved there unless it hit the selection. */
  onContextMenu: (x: number, y: number) => void;
  /**
   * The address of the link at the caret, whenever it changes: null when the caret is in no link, and always null in Raw.
   * The address is passed as written, decoded; its scheme is not judged here.
   */
  onLink?: (address: string | null) => void;
  /** The key (`threadKey(id, ordinal)`) of the thread the Comments panel shows, or null: its marker is marked. */
  activeThreadKey?: string | null;
}

/** The focused table cell of `v` and the caret's offset into its text, or null when no cell has the focus. */
function focusedCell(v: EditorView): { td: HTMLElement; offset: number | null } | null {
  const td = document.activeElement;
  if (!(td instanceof HTMLElement) || !v.contentDOM.contains(td) || !td.matches('.cm-table-editable [data-row]')) return null;
  const sel = document.getSelection();
  if (!sel || sel.rangeCount === 0 || !td.contains(sel.focusNode)) return { td, offset: null };
  const range = document.createRange();
  range.setStart(td, 0);
  range.setEnd(sel.focusNode!, sel.focusOffset);
  return { td, offset: range.toString().length };
}

/** Where the caret of `v` is on the screen: in the focused table cell when one has the focus. */
function caretRectOf(v: EditorView): CaretRect | null {
  const cell = focusedCell(v);
  if (cell) {
    const sel = document.getSelection();
    const box = sel && sel.rangeCount > 0 && cell.offset !== null ? sel.getRangeAt(0).getBoundingClientRect() : null;
    // A collapsed range in an empty cell can have no box: the cell's start stands for it.
    if (box && (box.width || box.height)) return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    const td = cell.td.getBoundingClientRect();
    return { left: td.left, top: td.top, right: td.left, bottom: td.bottom };
  }
  let box: CaretRect | null = null;
  try {
    box = v.coordsAtPos(v.state.selection.main.head);
  } catch {
    /* no layout */
  }
  return box ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom } : null;
}

/** The address of the link at the caret of `v`: in the focused table cell when one has the focus. */
function linkAtCaret(v: EditorView, raw: boolean): string | null {
  if (raw) return null;
  const cell = focusedCell(v);
  if (cell) return cell.offset === null ? null : cellLinkAt(v, cell.td, cell.offset);
  return linkAt(v.state, v.state.selection.main.head);
}

interface Saved {
  state: EditorState;
  scroll: StateEffect<unknown>;
}

const summary = (state: EditorState): EditorChange => ({
  text: state.doc.toString(),
  canUndo: undoDepth(state) > 0,
  canRedo: redoDepth(state) > 0,
});

async function writeClipboard(text: string): Promise<void> {
  if (!navigator.clipboard?.writeText) throw new Error('This browser does not allow writing the clipboard; use Ctrl+C.');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    throw new Error('Clipboard access was denied; use Ctrl+C.');
  }
}

/**
 * The one editor for the document: a single CodeMirror view whose state is swapped when the active tab
 * changes. Everything about editing text is CodeMirror's; this component only hosts it.
 */
export const MarkdownEditor = forwardRef<EditorHandle, Props>(function MarkdownEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef(new Map<number, Saved>());
  const current = useRef<number | null>(null);
  const latest = useRef(props);
  latest.current = props;
  // The link last reported to `onLink`; undefined before the first report.
  const lastLink = useRef<string | null | undefined>(undefined);
  const reportLink = () => {
    const v = view.current;
    const next = v ? linkAtCaret(v, latest.current.raw) : null;
    if (next === lastLink.current) return;
    lastLink.current = next;
    latest.current.onLink?.(next);
  };
  // Whether a pointer press came before the next context menu: without one, the keyboard opened it.
  const pointerPressed = useRef(false);

  // One listener, part of every tab's state, reports changes of whichever tab is shown.
  const listener = useRef<Extension | null>(null);
  listener.current ??= EditorView.updateListener.of((u) => {
    const id = current.current;
    if (id === null) return;
    if (u.docChanged || u.transactions.some((t) => undoDepth(t.startState) !== undoDepth(t.state) || redoDepth(t.startState) !== redoDepth(t.state))) {
      latest.current.onChange(id, summary(u.state));
    }
    if (u.docChanged || u.selectionSet) {
      const r = u.state.selection.main;
      let sel: EditorSelection | null = null;
      if (!r.empty) {
        const box = u.view.coordsAtPos(r.to);
        sel = { from: r.from, to: r.to, x: (box?.right ?? 0) + 4, y: Math.max(0, (box?.top ?? 0) - 30) };
      }
      latest.current.onSelection(sel, r.head);
    }
    if (u.docChanged || u.selectionSet || u.focusChanged) reportLink();
  });

  const hostExt = useRef<Extension | null>(null);
  hostExt.current ??= editorHost.of({ docPath: () => latest.current.docPath, openThread: (id, ordinal) => latest.current.onOpenThread(id, ordinal) });
  const tableExt = useRef<Extension | null>(null);
  tableExt.current ??= tableTargetListener.of((t) => latest.current.onTable(t));
  const extras = () => [listener.current!, hostExt.current!, tableExt.current!];

  useLayoutEffect(() => {
    const { tabId, text, raw } = latest.current;
    const v = new EditorView({ state: createEditorState(text, raw, extras()), parent: host.current! });
    view.current = v;
    current.current = tabId;
    v.focus();
    // A table cell is its own small editor: its caret moves without a change of the editor's selection.
    const onEvent = () => reportLink();
    for (const type of ['focusin', 'pointerup', 'keyup'] as const) v.dom.addEventListener(type, onEvent);
    return () => {
      for (const type of ['focusin', 'pointerup', 'keyup'] as const) v.dom.removeEventListener(type, onEvent);
      v.destroy();
      view.current = null;
    };
  }, []);

  // Switching tabs: park the current state and scroll position, bring the other tab's back.
  useLayoutEffect(() => {
    const v = view.current;
    if (!v || current.current === props.tabId) return;
    if (current.current !== null) saved.current.set(current.current, { state: v.state, scroll: v.scrollSnapshot() });
    current.current = props.tabId;
    const back = saved.current.get(props.tabId);
    v.setState(back?.state ?? createEditorState(props.text, props.raw, extras()));
    if (back) v.dispatch({ effects: back.scroll });
    else v.scrollDOM.scrollTop = 0;
    saved.current.delete(props.tabId);
    v.focus();
    reportLink();
  }, [props.tabId, props.text, props.raw]);

  // The active thread's marker. After the tab swap: a restored state carries the value it was parked with.
  useLayoutEffect(() => {
    const v = view.current;
    const want = props.activeThreadKey ?? null;
    if (v && v.state.field(activeThread) !== want) v.dispatch({ effects: setActiveThread.of(want) });
  }, [props.activeThreadKey, props.tabId]);

  // Formatted / Raw: the same state, a different mode extension.
  useLayoutEffect(() => {
    const v = view.current;
    if (!v) return;
    const want = modeExtension(props.raw);
    if (modeCompartment.get(v.state) === want) return;
    // Before the switch: how far the caret's line is below the top of the visible area (null when out of view).
    const before = caretOffset(v, caretRectOf(v)?.top);
    // Formatted -> Raw from a focused cell: the caret goes to the same place in the cell's source.
    const cell = props.raw ? focusedCell(v) : null;
    const inSource = cell ? cellSourcePos(v, cell.td, cell.offset) : null;
    const head = inSource ?? v.state.selection.main.head;
    // Neither the mode nor the caret is a change of the text: no undo step, and the document stays as saved.
    v.dispatch({
      selection: inSource === null ? undefined : { anchor: inSource },
      effects: [modeCompartment.reconfigure(want), keepCaretVisible(head, before)],
    });
    // The switch button took focus with its click; give it back so the caret shows and keys edit. On a touch
    // screen that would open the keyboard (REQ-23): the focus stays where it is.
    const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (!touch) v.focus();
    // In Formatted the caret in a table is its cell: enter it, and put its row where the caret's line stood.
    if (!props.raw) {
      const td = caretCell(v);
      if (td) {
        if (!touch) td.focus({ preventScroll: true });
        keepCellInPlace(v, td, before);
      }
    }
    reportLink();
  }, [props.raw, props.tabId]);

  // Closed tabs release their state.
  useEffect(() => {
    for (const id of saved.current.keys()) if (!props.tabIds.includes(id)) saved.current.delete(id);
  }, [props.tabIds]);

  useImperativeHandle(
    ref,
    () => ({
      tableAction: (op) => view.current && runTableOp(view.current, op),
      focusTableCell: () => view.current && focusTableCell(view.current),
      releaseTable: () => view.current && releaseTable(view.current),
      undo: () => view.current && (undo(view.current), view.current.focus()),
      redo: () => view.current && (redo(view.current), view.current.focus()),
      format(format, url = '') {
        const v = view.current;
        if (!v) return;
        formatView(v, format, url);
        v.focus();
      },
      setText(next) {
        const v = view.current;
        if (!v) return;
        const change = diff(v.state.doc.toString(), next);
        if (change.from === change.to && change.insert === '') return;
        v.dispatch({ changes: change, userEvent: 'input.replace', annotations: threadEdit.of(true) });
      },
      replaceText(next) {
        const v = view.current;
        if (!v) return;
        const change = diff(v.state.doc.toString(), normalizeEol(next));
        if (change.from === change.to && change.insert === '') return;
        // The line at the top stays: the scroll snapshot is taken before the change and mapped through it.
        const changes = v.state.changes(change);
        const scroll = v.scrollSnapshot().map(changes);
        v.dispatch({
          changes,
          userEvent: 'input.replace',
          annotations: [Transaction.addToHistory.of(!v.state.readOnly), threadEdit.of(true), isolateHistory.of('full')],
          ...(scroll ? { effects: scroll } : {}),
        });
      },
      reveal(offset, select = false) {
        const v = view.current;
        if (!v) return;
        const at = Math.min(Math.max(offset, 0), v.state.doc.length);
        v.dispatch({
          ...(select ? { selection: { anchor: at } } : {}),
          effects: EditorView.scrollIntoView(at, { y: select ? 'start' : 'nearest', yMargin: 20 }),
        });
      },
      scrollCaretIntoView() {
        const v = view.current;
        if (!v) return;
        const focused = v.root.activeElement;
        // A table cell has its own focus and its own caret, so the editor does not know where the person writes.
        if (focused instanceof HTMLElement && focused !== v.contentDOM && v.contentDOM.contains(focused)) focused.scrollIntoView({ block: 'nearest' });
        else if (v.hasFocus) v.dispatch({ effects: EditorView.scrollIntoView(v.state.selection.main.head, { y: 'nearest', yMargin: 16 }) });
      },
      createThread(target, author, body) {
        const v = view.current;
        if (!v) throw new Error('No document is open.');
        const selected = typeof target === 'number' ? '' : v.state.sliceDoc(target.from, target.to);
        const thread = createCommentThread(author, body, normalizeAnchor(selected));
        const position =
          typeof target === 'number'
            ? target
            : effectiveCommentCreationPosition({ empty: target.from === target.to, head: target.from, to: target.to }, selected);
        // The note for agents goes just ahead of the first block, once per file.
        const block = `${hasAgentGuidance(v.state.doc.toString()) ? '' : `${AGENT_GUIDANCE}\n\n`}${serializeCommentThread(thread)}\n`;
        v.dispatch({
          changes: commentThreadCreationChanges(v.state, position, formatCommentMarker(thread.id), block),
          userEvent: 'input.thread',
          annotations: threadEdit.of(true),
        });
        return v.state.doc.toString();
      },
      async copy() {
        const v = view.current;
        if (!v) return;
        const { from, to } = v.state.selection.main;
        if (from === to) return;
        await writeClipboard(v.state.sliceDoc(from, to));
        v.focus();
      },
      async cut() {
        const v = view.current;
        if (!v) return;
        const { from, to } = v.state.selection.main;
        if (from === to) return;
        await writeClipboard(v.state.sliceDoc(from, to));
        v.dispatch({ changes: { from, to }, userEvent: 'delete.cut', scrollIntoView: true });
        v.focus();
      },
      async paste() {
        const v = view.current;
        if (!v) return;
        if (!navigator.clipboard?.readText) throw new Error('This browser does not allow reading the clipboard; use Ctrl+V.');
        let clip: string;
        try {
          clip = await navigator.clipboard.readText();
        } catch {
          throw new Error('Clipboard access was denied; use Ctrl+V to paste.');
        }
        v.dispatch(v.state.replaceSelection(clip.replace(/\r\n?/g, '\n')), { userEvent: 'input.paste', scrollIntoView: true });
        v.focus();
      },
      selectAll() {
        const v = view.current;
        if (!v) return;
        selectAll(v);
        v.focus();
      },
      collapse() {
        const v = view.current;
        if (v) v.dispatch({ selection: { anchor: v.state.selection.main.head } });
      },
      focus: () => view.current?.focus(),
      caretRect: () => (view.current ? caretRectOf(view.current) : null),
    }),
    [],
  );

  // A click anywhere on the canvas outside the text, below the last line included, puts the caret in the editor.
  const onMouseDown = (e: React.MouseEvent) => {
    const v = view.current;
    if (!v || (e.target instanceof Node && v.contentDOM.contains(e.target))) return;
    e.preventDefault();
    let at = v.state.doc.length;
    if (e.clientY < v.contentDOM.getBoundingClientRect().bottom) {
      try {
        at = v.posAtCoords({ x: e.clientX, y: e.clientY }, false);
      } catch {
        /* no layout: end of the document */
      }
    }
    v.focus();
    v.dispatch({ selection: { anchor: at }, scrollIntoView: true });
  };

  const onContextMenu = (e: React.MouseEvent) => {
    const pressed = pointerPressed.current;
    pointerPressed.current = false;
    const v = view.current;
    if (!v || !(e.target instanceof Node) || !v.contentDOM.contains(e.target)) return;
    e.preventDefault();
    if (!pressed) {
      // The keyboard opened the menu (the Menu key, Shift+F10, a screen reader's command): the caret stays, the menu
      // opens at it.
      const at = caretRectOf(v);
      const box = v.contentDOM.getBoundingClientRect();
      latest.current.onContextMenu(at?.left ?? box.left, at?.bottom ?? box.top);
      return;
    }
    let at: number | null = null;
    try {
      at = v.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    } catch {
      /* no layout: leave the selection as it is */
    }
    const { from, to } = v.state.selection.main;
    if (at !== null && (at < from || at > to || from === to)) v.dispatch({ selection: { anchor: at } });
    v.focus();
    latest.current.onContextMenu(e.clientX, e.clientY);
  };

  const onPointerDown = () => {
    pointerPressed.current = true;
  };
  // A left press that ended opens no menu (a long touch opens it before its end): a later menu without a press is the
  // keyboard's, such as one a screen reader opens without a key event.
  const onPointerUp = (e: React.PointerEvent) => {
    if (e.button === 0) pointerPressed.current = false;
  };
  const onKeyDown = () => {
    pointerPressed.current = false;
  };

  return <div ref={host} data-testid="editor" onPointerDownCapture={onPointerDown} onMouseDownCapture={onPointerDown} onPointerUpCapture={onPointerUp} onKeyDownCapture={onKeyDown} onMouseDown={onMouseDown} onContextMenu={onContextMenu} className="doc-editor min-h-0 flex-1" />;
});

/**
 * Keeps the caret's line at its height on the screen when Raw <-> Formatted changes the line heights (REQ-10):
 * `caretOffset` measures it before the switch, `keepCaretVisible` is the scroll effect that follows it, and
 * `keepCellInPlace` corrects the scroll once a table cell has taken the caret in Formatted.
 */
import { EditorView } from '@codemirror/view';

/** Room kept between a caret that was out of view and the nearest edge of the visible area. */
export const EDGE_MARGIN = 20;

/** Room kept below a focused table cell: the table toolbar appears once a cell has the focus. */
export const TABLE_TOOLBAR = 40;

/**
 * How far `top` (a screen coordinate, the caret line's top) is below the upper edge of the editor's visible area;
 * null when it is not known or lies outside the visible area.
 */
export function caretOffset(view: EditorView, top: number | null | undefined): number | null {
  if (top === null || top === undefined) return null;
  const offset = top - view.scrollDOM.getBoundingClientRect().top;
  return offset >= 0 && offset < view.scrollDOM.clientHeight ? offset : null;
}

/**
 * The effect that follows the caret after the switch: keep its line `offset` px below the top of the visible area,
 * or, when it was out of view (`offset` null), bring it to the nearest edge with EDGE_MARGIN of room. At the ends of
 * the document the browser stops the scroll where it can, and the line stays visible. CodeMirror applies it again
 * while the estimated line heights settle.
 */
export function keepCaretVisible(head: number, offset: number | null) {
  return offset === null
    ? EditorView.scrollIntoView(head, { y: 'nearest', yMargin: EDGE_MARGIN })
    : EditorView.scrollIntoView(head, { y: 'start', yMargin: offset });
}

/**
 * The change of scrollTop that puts the line `top`..`bottom` (screen coordinates, the focused cell's) `offset` px
 * below the top of the visible area `viewTop`..`viewTop + height`; with `offset` null (the caret was out of view) the
 * change that brings it to the nearest edge with EDGE_MARGIN of room, and the table toolbar's room below it.
 * 0 when nothing needs to move.
 */
export function scrollDelta(top: number, bottom: number, viewTop: number, height: number, offset: number | null): number {
  if (offset !== null) return top - viewTop - offset;
  if (top < viewTop + EDGE_MARGIN) return top - viewTop - EDGE_MARGIN;
  const low = viewTop + height - EDGE_MARGIN - TABLE_TOOLBAR;
  return bottom > low ? Math.min(bottom - low, top - viewTop - EDGE_MARGIN) : 0;
}

/**
 * After Raw -> Formatted with the caret in a table: the focused cell `td` is drawn lower than its source line was, so
 * its row is put back where the caret's line stood (`offset`), once CodeMirror's own scroll has been applied.
 */
export function keepCellInPlace(view: EditorView, td: HTMLElement, offset: number | null) {
  view.requestMeasure({
    read: () => {
      if (!td.isConnected) return 0;
      const box = td.getBoundingClientRect();
      const area = view.scrollDOM.getBoundingClientRect();
      return scrollDelta(box.top, box.bottom, area.top, view.scrollDOM.clientHeight, offset);
    },
    write: (delta) => {
      if (Math.abs(delta) > 0.5) view.scrollDOM.scrollTop += delta;
    },
  });
}

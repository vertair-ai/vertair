import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { parseCommentMarkerFragment } from '../comment-threads';
import { linkAddress } from './livePreview';

/**
 * The address of the inline link `[label](address)` that holds `pos`, or null. The edges of the link count as inside.
 * Only an inline link with an address counts: an autolink `<https://…>`, a reference link `[label][name]` and a comment
 * marker return null. The address is decoded as the preview decodes it (see `linkAddress`); no scheme is judged here.
 */
export function linkAt(state: EditorState, pos: number): string | null {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 50) ?? syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let n: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, side); n; n = n.parent) {
      if (n.name !== 'Link') continue;
      const url = n.getChild('URL');
      if (!url || n.getChildren('LinkMark').length < 2) break;
      const raw = state.sliceDoc(url.from, url.to);
      if (parseCommentMarkerFragment(raw) !== undefined) return null;
      return linkAddress(raw);
    }
  }
  return null;
}

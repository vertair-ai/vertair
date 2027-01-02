import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, Facet, type Range, RangeSet } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { OPEN_COMMENT_LABEL, RESOLVED_COMMENT_LABEL, parseCommentMarkerFragment, parseCommentMarkers } from '../comment-threads';
import { ImageWidget } from './images';
import { linkAt } from './linkAt';
import { tables } from './tables';
import { activeThread, hideThreadBlocks, markerOrdinal, ThreadMarker } from './threads';
import { threadKey } from '../components/threads';

/**
 * Live preview: styles the Markdown constructs in place and hides their syntax characters
 * until the caret or selection touches the construct. Decorations are built from the syntax
 * tree, for the visible part of the document only. Nothing here edits text except the task
 * checkbox, which toggles `[ ]` / `[x]`.
 */

/** A bullet in the marker box, which has the same width as a number's box and a task box. */
class Bullet extends WidgetType {
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-list-box';
    const dot = el.appendChild(document.createElement('span'));
    dot.className = 'cm-bullet';
    dot.textContent = '•';
    return el;
  }
  eq() {
    return true;
  }
}

class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: Checkbox) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span');
    el.className = `cm-task-box${this.checked ? ' cm-task-box-checked' : ''}`;
    el.setAttribute('role', 'checkbox');
    el.setAttribute('aria-checked', String(this.checked));
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      // A reader shows the box; only the editor writes the text.
      if (view.state.readOnly) return;
      const at = view.posAtDOM(el);
      // The widget stands for `[ ]` / `[x]`: flip the character between the brackets.
      const mark = view.state.sliceDoc(at, at + 3);
      if (!/^\[[ xX]\]$/.test(mark)) return;
      view.dispatch({ changes: { from: at + 1, to: at + 2, insert: mark[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' });
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

const BULLET = Decoration.replace({ widget: new Bullet() });
const HIDDEN = Decoration.replace({});
const mark = (cls: string) => Decoration.mark({ class: cls });
const line = (cls: string) => Decoration.line({ class: cls });

const HEADING = /^(?:ATX|Setext)Heading(\d)$/;

/**
 * Whether the preview draws a link as a real `a` element that the browser opens. A reader such as the work item's
 * description sets it; the document editor does not, so there a click places the caret and Ctrl/Cmd+click calls the handler.
 */
export const realLinks = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });

/** A backslash before ASCII punctuation, or a named, decimal or hexadecimal character reference. */
const ESCAPE = /\\([!-/:-@[-`{-~])|&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g;

/** The character a named reference such as `amp` stands for, or undefined for a name HTML does not define. */
function namedReference(name: string): string | undefined {
  // The name is letters and digits only, so the parser can only make text of it; a textarea's content is never markup.
  // The browser also accepts some old names without their semicolon at the start of a longer name, so `&section;` becomes
  // `§ion;`. A name that HTML does not define is then decoded only in part, and the value still ends with the semicolon:
  // such a name is no reference and stays as it is. `semi` is the one name whose character is the semicolon itself.
  const el = document.createElement('textarea');
  el.innerHTML = `&${name};`;
  if (el.value === `&${name};`) return undefined;
  return el.value.endsWith(';') && name !== 'semi' ? undefined : el.value;
}

/**
 * A link destination as CommonMark reads it, decoded in one pass from left to right: a backslash before ASCII punctuation is
 * removed, and a character reference becomes its character. What one step produces is not read again, so `\&amp;` stays `&amp;`.
 */
export function decodeAddress(address: string): string {
  return address.replace(ESCAPE, (all, punct?: string, hex?: string, dec?: string, name?: string) => {
    if (punct !== undefined) return punct;
    if (name !== undefined) return namedReference(name) ?? all;
    const code = parseInt((hex ?? dec)!, hex !== undefined ? 16 : 10);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
  });
}

/** The address of a link as written in the source (`<…>` allowed), decoded: what a press on the link opens. */
export function linkAddress(address: string): string {
  return decodeAddress(address.replace(/^<(.*)>$/s, '$1'));
}

/**
 * The attributes of a real link to `address`, or null when it stays text: only `http:`, `https:`, `mailto:` and a view of
 * this interface (`#/…`) qualify. The address is decoded first (see `decodeAddress`) and then judged as the browser parses
 * it, so an escape, a character reference, white space or a control character cannot hide another scheme. A page of this
 * origin opens in the same tab; any other web page in a new one.
 */
export function linkAttributes(address: string): Record<string, string> | null {
  const raw = linkAddress(address);
  let url: URL;
  try {
    url = new URL(raw, window.location.href);
  } catch {
    return null;
  }
  const view = raw.startsWith('#/');
  if (!view && !['http:', 'https:', 'mailto:'].includes(url.protocol)) return null;
  if (!view && !/^(https?|mailto):/i.test(raw)) return null;
  const attrs: Record<string, string> = { href: url.href };
  if (url.protocol !== 'mailto:' && url.origin !== window.location.origin) {
    attrs.target = '_blank';
    attrs.rel = 'noopener noreferrer';
  }
  return attrs;
}

interface Built {
  all: DecorationSet;
  atomic: DecorationSet;
}

/** The key of the thread shown in the Comments panel; a preview without the field (chat answers, cards) has none. */
const activeOf = (state: EditorState): string | null => state.field(activeThread, false) ?? null;

function build(view: EditorView): Built {
  const { state } = view;
  const doc = state.doc;
  const shown = activeOf(state);
  const out: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const ranges = view.visibleRanges;
  if (ranges.length === 0) return { all: Decoration.none, atomic: Decoration.none };
  const from = ranges[0].from;
  const to = ranges[ranges.length - 1].to;

  // A read-only view has no caret to reveal anything.
  const editable = state.facet(EditorView.editable);
  const real = state.facet(realLinks);
  const touches = (a: number, b: number) => editable && state.selection.ranges.some((r) => r.from <= b && r.to >= a);
  const hide = (a: number, b: number, deco: Decoration = HIDDEN) => {
    // A replaced range may not contain a line break when it comes from a plugin.
    if (a >= b || doc.sliceString(a, b).includes('\n')) return;
    out.push(deco.range(a, b));
    atomic.push(deco.range(a, b));
  };
  const lineClass = (a: number, b: number, cls: string) => {
    const first = doc.lineAt(Math.max(a, from)).number;
    const last = doc.lineAt(Math.min(b, to)).number;
    for (let n = first; n <= last; n++) out.push(line(cls).range(doc.line(n).from));
  };
  const marks = (node: SyntaxNode, name: string, show: boolean) => {
    for (let c = node.firstChild; c; c = c.nextSibling) if (c.name === name && !show) hide(c.from, c.to);
  };
  const insTags: { from: number; to: number; open: boolean }[] = [];
  // The lines of the list items, by line number: their depth, and whether the line holds the item's marker.
  const listLines = new Map<number, { depth: number; first: boolean }>();

  syntaxTree(state).iterate({
    from,
    to,
    enter(n) {
      const name = n.name;
      const heading = HEADING.exec(name);
      if (heading) {
        lineClass(n.from, n.to, `cm-heading cm-heading-${heading[1]}`);
        const show = touches(n.from, n.to);
        for (let c = n.node.firstChild; c; c = c.nextSibling) {
          if (c.name !== 'HeaderMark' || show) continue;
          if (name.startsWith('Setext')) {
            hide(c.from, c.to);
            out.push(line('cm-hidden-line').range(doc.lineAt(c.from).from));
          } else {
            let end = c.to;
            while (end < doc.length && /[ \t]/.test(doc.sliceString(end, end + 1))) end++;
            hide(c.from, end);
          }
        }
        return;
      }
      switch (name) {
        case 'StrongEmphasis':
        case 'Emphasis':
        case 'Strikethrough':
        case 'InlineCode': {
          const cls = { StrongEmphasis: 'cm-strong', Emphasis: 'cm-em', Strikethrough: 'cm-strike', InlineCode: 'cm-code' }[name];
          out.push(mark(cls).range(n.from, n.to));
          const markName = { StrongEmphasis: 'EmphasisMark', Emphasis: 'EmphasisMark', Strikethrough: 'StrikethroughMark', InlineCode: 'CodeMark' }[name];
          marks(n.node, markName, touches(n.from, n.to));
          return;
        }
        case 'Image': {
          const url = n.node.getChild('URL');
          const marks = n.node.getChildren('LinkMark');
          if (!url || marks.length < 2) return false;
          const widget = new ImageWidget(doc.sliceString(url.from, url.to).replace(/^<|>$/g, ''), doc.sliceString(marks[0].to, marks[1].from));
          // The source shows while the caret is in it, with the image after it; otherwise the image stands for it.
          if (touches(n.from, n.to)) out.push(Decoration.widget({ widget, side: 1 }).range(n.to));
          else hide(n.from, n.to, Decoration.replace({ widget }));
          return false;
        }
        case 'Link': {
          const kids: SyntaxNode[] = [];
          for (let c = n.node.firstChild; c; c = c.nextSibling) kids.push(c);
          const url = kids.find((c) => c.name === 'URL');
          const lm = kids.filter((c) => c.name === 'LinkMark');
          if (!url || lm.length < 2) return false; // reference links stay as source
          if (parseCommentMarkerFragment(doc.sliceString(url.from, url.to)) !== undefined) {
            // A thread marker is a glyph; only Raw mode shows its source.
            const source = doc.sliceString(n.from, n.to);
            const found = [...parseCommentMarkers(source)];
            if (found.length === 1 && found[0][1][0].from === 0 && found[0][1][0].to === source.length) {
              const id = found[0][0];
              // Only the marker of the thread the Comments panel shows is marked, even when others share its id.
              const active = shown !== null && shown === threadKey(id, markerOrdinal(doc, id, n.from));
              hide(n.from, n.to, Decoration.replace({ widget: new ThreadMarker(id, found[0][1][0].status === 'resolved' ? RESOLVED_COMMENT_LABEL : OPEN_COMMENT_LABEL, active) }));
            }
            return false;
          }
          const address = doc.sliceString(url.from, url.to);
          const anchor = real ? linkAttributes(address) : null;
          out.push(
            (anchor === null
              ? Decoration.mark({ class: 'cm-link', attributes: { 'data-href': address } })
              : Decoration.mark({ tagName: 'a', class: 'cm-link', attributes: { ...anchor, 'data-href': address } })
            ).range(lm[0].to, lm[1].from),
          );
          if (!touches(n.from, n.to)) {
            hide(n.from, lm[0].to);
            hide(lm[1].from, n.to);
          }
          return;
        }
        case 'HTMLTag': {
          // A read-only view shows every tag as text; only the editor writes, and draws, insertion marks.
          if (!editable) return;
          const tag = doc.sliceString(n.from, n.to).toLowerCase();
          if (tag === '<ins>') insTags.push({ from: n.from, to: n.to, open: true });
          else if (tag === '</ins>') insTags.push({ from: n.from, to: n.to, open: false });
          return;
        }
        case 'Blockquote':
          lineClass(n.from, n.to, 'cm-quote');
          return;
        case 'QuoteMark': {
          const l = doc.lineAt(n.from);
          if (touches(l.from, l.to)) return;
          let end = n.to;
          if (doc.sliceString(end, end + 1) === ' ') end++;
          hide(n.from, end);
          return;
        }
        case 'HorizontalRule':
          lineClass(n.from, n.to, 'cm-hr');
          if (!touches(n.from, n.to)) hide(n.from, n.to);
          return;
        case 'FencedCode': {
          lineClass(n.from, n.to, 'cm-codeblock');
          const first = doc.lineAt(n.from);
          if (first.from >= from) out.push(line('cm-code-first').range(first.from));
          const fences: SyntaxNode[] = [];
          for (let c = n.node.firstChild; c; c = c.nextSibling) if (c.name === 'CodeMark' || c.name === 'CodeInfo') fences.push(c);
          const closing = n.node.lastChild?.name === 'CodeMark' && n.node.getChildren('CodeMark').length > 1;
          const last = doc.lineAt(n.to);
          if (closing && last.to <= to) out.push(line('cm-code-last').range(last.from));
          if (!touches(n.from, n.to)) {
            for (const f of fences) {
              hide(f.from, f.to);
              out.push(line('cm-hidden-line').range(doc.lineAt(f.from).from));
            }
          }
          return false;
        }
        case 'CodeBlock':
          lineClass(n.from, n.to, 'cm-codeblock');
          return false;
        case 'ListItem': {
          let depth = 0;
          for (let p = n.node.parent; p; p = p.parent) if (p.name === 'ListItem') depth++;
          const head = doc.lineAt(n.from);
          const at = n.node.getChild('ListMark')?.from ?? n.from;
          const lead = doc.sliceString(head.from, at);
          // In a quote the lead starts with the quote's marks, which the quote hides itself (`>` and one space).
          const quote = /^(?:[ \t]*>[ \t]?)*/.exec(lead)?.[0].length ?? 0;
          const indent = lead.slice(quote);
          // An indented top-level item (Tab on the first item of a list) still shows one step in.
          if (depth === 0 && /^[ \t]+$/.test(indent)) depth = 1;
          // The padding stands for the indent of the source.
          if (/^[ \t]*$/.test(indent)) hide(head.from + quote, at);
          const numbers = new Set<number>([head.number]);
          for (let c = n.node.firstChild; c; c = c.nextSibling) {
            if (c.name !== 'Paragraph' && c.name !== 'Task') continue;
            for (let no = doc.lineAt(c.from).number; no <= doc.lineAt(c.to).number; no++) numbers.add(no);
          }
          for (const no of numbers) {
            const l = doc.line(no);
            if (l.to < from || l.from > to) continue;
            listLines.set(no, { depth, first: no === head.number });
            if (no === head.number) continue;
            // Continuation lines are indented in the source; the padding replaces that. In a quote, after its marks.
            const q = /^(?:[ \t]*>[ \t]?)*/.exec(l.text)?.[0].length ?? 0;
            hide(l.from + q, l.from + q + (/^[ \t]*/.exec(l.text.slice(q))?.[0].length ?? 0));
          }
          return;
        }
        case 'ListMark': {
          const item = n.node.parent;
          const task = item?.getChild('Task');
          const l = doc.lineAt(n.from);
          const near = touches(l.from, l.to);
          const bullet = /^[-*+]$/.test(doc.sliceString(n.from, n.to));
          if (task) {
            const end = Math.min(task.from, n.to + 1);
            if (!near) hide(n.from, end);
            // Shown source takes no width, so the checkbox keeps the marker box and the text stays aligned.
            else out.push(mark('cm-task-src').range(n.from, end));
          } else {
            // Marker and its space share one box, so bullets and numbers have the same width and gap.
            const gap = /[ \t]/.test(doc.sliceString(n.to, n.to + 1)) ? 1 : 0;
            // The bullet widget stands for the marker and its space and is the box itself.
            if (bullet && !near) hide(n.from, n.to + gap, BULLET);
            else out.push(mark(bullet ? 'cm-list-box' : 'cm-list-box cm-list-number').range(n.from, n.to + gap));
          }
          return;
        }
        case 'TaskMarker': {
          const checked = doc.sliceString(n.from, n.to) !== '[ ]';
          hide(n.from, n.to, Decoration.replace({ widget: new Checkbox(checked) }));
          // The box and its 8px gap fill the marker box, so the space after `[ ]` is drawn with no width: the task's text then
          // begins at the same edge as a bullet's or a number's. The space stays in the text.
          if (/[ \t]/.test(doc.sliceString(n.to, n.to + 1))) out.push(mark('cm-task-gap').range(n.to, n.to + 1));
          if (checked && n.node.parent) out.push(mark('cm-task-done').range(n.to, n.node.parent.to));
          return;
        }
      }
    },
  });

  // An empty line directly under an item's text is where a lazy continuation would start: it gets the item's padding too,
  // so the caret is drawn at the text column the first typed character will use. A blank line between does not count.
  const itemEmpty = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]*(?:\[[ xX]\][ \t]*)?$/;
  for (const [no, info] of Array.from(listLines)) {
    if (no >= doc.lines || listLines.has(no + 1)) continue;
    const next = doc.line(no + 1);
    if (next.length === 0 && !itemEmpty.test(doc.line(no).text)) listLines.set(no + 1, { depth: info.depth, first: false });
  }
  for (const [no, { depth, first }] of listLines) {
    out.push(Decoration.line({ class: first ? 'cm-li cm-li-first' : 'cm-li', attributes: { style: `--depth: ${depth}` } }).range(doc.line(no).from));
  }

  // `<ins>…</ins>` pairs are underlined.
  const open: { from: number; to: number }[] = [];
  for (const t of insTags) {
    if (t.open) open.push(t);
    else {
      const o = open.pop();
      if (!o) continue;
      out.push(mark('cm-ins').range(o.from, t.to));
      if (!touches(o.from, t.to)) {
        hide(o.from, o.to);
        hide(t.from, t.to);
      }
    }
  }

  return { all: Decoration.set(out, true), atomic: RangeSet.of(atomic, true) };
}

const plugin = ViewPlugin.fromClass(
  class {
    built: Built;
    constructor(view: EditorView) {
      this.built = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.startState) !== syntaxTree(u.state) || activeOf(u.startState) !== activeOf(u.state)) this.built = build(u.view);
    }
  },
  {
    decorations: (v) => v.built.all,
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.built.atomic ?? Decoration.none),
  },
);

/** The address of the editor's link at the target of a mouse event, or null when the event is not on a link. */
function addressAt(view: EditorView, e: MouseEvent): string | null {
  if (!(e.target instanceof Element)) return null;
  const link = e.target.closest<HTMLElement>('.cm-link');
  // A real link is the browser's to open.
  if (link instanceof HTMLAnchorElement && link.hasAttribute('href')) return null;
  const href = link?.dataset.href;
  if (href !== undefined) return linkAddress(href);
  // The caret is in the link, so its source shows: the address itself is not inside the coloured label.
  let pos: number | null = null;
  try {
    pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
  } catch {
    /* no layout */
  }
  return pos === null ? null : linkAt(view.state, pos);
}

/**
 * Ctrl/Cmd+click on a link passes its address to `open`, whatever its scheme: the page judges it and names a refused one.
 * The address is taken at the press, and the press does not move the caret, because a moved caret would show the link's
 * source and move the text under the pointer. The click of the same press opens it. A plain click places the caret.
 */
function linkClicks(open: (href: string) => void): Extension {
  const pressed = new WeakMap<EditorView, string>();
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      pressed.delete(view);
      if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return false;
      const address = addressAt(view, e);
      if (address === null) return false;
      pressed.set(view, address);
      e.preventDefault();
      return true;
    },
    click(e, view) {
      const address = pressed.get(view) ?? (e.ctrlKey || e.metaKey ? addressAt(view, e) : null);
      pressed.delete(view);
      if (address === null || !(e.ctrlKey || e.metaKey)) return false;
      e.preventDefault();
      open(address);
      return true;
    },
  });
}

export function livePreview(open: (href: string) => void): Extension {
  return [plugin, tables, hideThreadBlocks, linkClicks(open)];
}

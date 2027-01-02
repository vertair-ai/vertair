import { defaultKeymap, history, historyKeymap, redo } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { commonmarkLanguage } from '@codemirror/lang-markdown';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, placeholder, type Command } from '@codemirror/view';
import { Strikethrough, Table, TaskList, type MarkdownConfig } from '@lezer/markdown';
import { formatKeymap } from './formatCommands';
import { livePreview } from './livePreview';
import { openLink } from './openLink';
import { indentList, LIST_LINE } from './renumber';
import { tocWidgets } from './toc';
import { activeThread, protectThreadBlocks, separateThreadBlocks } from './threads';

export const PLACEHOLDER = 'Click here to start writing.';

export interface MarkdownOptions {
  /**
   * Whether the Markdown package's own keys (Enter continues a list, Backspace removes its markup) are bound. They are by
   * default; a read-only view leaves them out, so that Enter on a link is the browser's and never edits the text.
   */
  addKeymap?: boolean;
}

const LIST_START = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** The open leaf (public `LeafBlock.content`) is a GFM table: a piped header row, then a delimiter row. lezer's own TableParser is not exported. */
function isTableLeaf(content: string): boolean {
  const [header, delimiter] = content.split('\n');
  return delimiter !== undefined && header.includes('|') && delimiter.includes('-') && TABLE_DELIMITER.test(delimiter);
}

/**
 * A list item, or a line without an unescaped pipe, right under a table ends the table. GFM would make such a line
 * another row (and `| 1 | 2 |` then `- ` would read as a Setext H2), so the text typed under a table would be swallowed by
 * it. Uses lezer's `endLeaf` block-parser hook, the same one its own Table, list and HR parsers use. The line that ends
 * the table is parsed as a new block: a paragraph, a list, a heading, a quote, or (`---`) a thematic break.
 */
const ListEndsTable: MarkdownConfig = {
  parseBlock: [
    {
      name: 'ListEndsTable',
      endLeaf(_cx, line, leaf) {
        if (!isTableLeaf(leaf.content)) return false;
        const text = line.text.slice(line.pos);
        return !text.replace(/\\./g, '').includes('|') || LIST_START.test(text);
      },
      before: 'SetextHeading',
    },
  ],
};

/** CommonMark plus the GFM pieces the editor supports: strikethrough, task lists and tables (ended by a line without `|`). */
export const libraryMarkdown = ({ addKeymap = true }: MarkdownOptions = {}) =>
  markdown({ base: commonmarkLanguage, extensions: [Strikethrough, TaskList, Table, ListEndsTable], addKeymap });

const LIVE: Extension = [livePreview(openLink), tocWidgets];
/** Raw: the same editor and document with no live-preview styling, in the monospace face. */
const RAW: Extension = EditorView.editorAttributes.of({ class: 'cm-raw' });

/** The one thing that differs between Formatted and Raw; swapped by reconfiguring this compartment. */
export const modeCompartment = new Compartment();
export const modeExtension = (raw: boolean): Extension => (raw ? RAW : LIVE);

/** Tab / Shift+Tab nest or un-nest list lines (marker-only ones too) and renumber; elsewhere Tab keeps moving focus. */
const listIndent = (out: boolean): Command => {
  const command = indentList(out);
  return (view) => {
    const { state } = view;
    const inList = state.selection.ranges.some((r) => {
      for (let pos = r.from; pos <= r.to; ) {
        const line = state.doc.lineAt(pos);
        if (LIST_LINE.test(line.text)) return true;
        pos = line.to + 1;
      }
      return false;
    });
    return inList && command(view);
  };
};

/** Every text-editing behaviour (typing, history, keys, list continuation) is CodeMirror's or lang-markdown's own. */
export function editorExtensions(raw: boolean, extra: Extension = [], options: MarkdownOptions = {}): Extension {
  return [
    history(),
    activeThread,
    protectThreadBlocks,
    separateThreadBlocks,
    formatKeymap,
    keymap.of([
      { key: 'Tab', run: listIndent(false), shift: listIndent(true) },
      // historyKeymap binds Ctrl+Shift+Z only on Linux; Windows would otherwise have just Ctrl+Y.
      { key: 'Mod-Shift-z', run: redo, preventDefault: true },
      ...searchKeymap,
      ...defaultKeymap,
      ...historyKeymap,
    ]),
    search({ top: true }),
    libraryMarkdown(options),
    EditorView.lineWrapping,
    placeholder(PLACEHOLDER),
    modeCompartment.of(modeExtension(raw)),
    extra,
  ];
}

export function createEditorState(text: string, raw: boolean, extra: Extension = [], options: MarkdownOptions = {}): EditorState {
  return EditorState.create({ doc: text, extensions: editorExtensions(raw, extra, options) });
}

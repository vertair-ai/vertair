import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { createEditorState } from '../editor/extensions';
import { realLinks } from '../editor/livePreview';

interface Props {
  /** The Markdown to show. HTML in it appears as characters. */
  text: string;
  /** Draw a link to a web page, an email address or a view of this interface as a real link that a click or Enter opens. */
  links?: boolean;
}

/** What makes the editor's view a reader: no editing, and no caret to reveal Markdown source. */
const READ_ONLY = [EditorView.editable.of(false), EditorState.readOnly.of(true)];
/** The Markdown package's Enter and Backspace edit lists; a reader leaves them out so that Enter on a link opens it. */
const READER_MARKDOWN = { addKeymap: false };

/**
 * The UI's one read-only Markdown rendering: the editor's Markdown language and live preview in a view that is not
 * editable. Tables show as plain tables and Markdown source is never revealed. Empty text shows nothing, not the editor's placeholder.
 */
export function MarkdownView({ text, links = false }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);

  useEffect(() => {
    if (text === '') return;
    const v = new EditorView({ state: createEditorState(text, false, links ? [READ_ONLY, realLinks.of(true)] : READ_ONLY, READER_MARKDOWN), parent: host.current! });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
  }, [text, links]);

  return <div ref={host} className="doc-editor markdown-view" data-testid="markdown-view" />;
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useReportOpen } from '../chat/openThing';
import { CHAT_SPACE } from '../chat/space';
import { GateError } from '../platform/api';
import { readDocument, refusalText } from '../platform/library';
import { formatRoute } from '../route';
import { MarkdownView } from './MarkdownView';
import { button } from './WorkItemModal';

/** What a document that is not text shows instead of its content. */
export const NOT_TEXT_TEXT = 'This document is not text, so it is not shown here.';

/** What a Ctrl/Cmd+click on a link inside the document shows: the document view's sentence, as that view opens nothing either. */
export const linkNotOpenedText = (href: string) => `${href} is not a document in the library, so it is not opened here.`;

type Read = { state: 'loading' } | { state: 'ok'; text: string } | { state: 'binary' } | { state: 'failed'; message: string };

/**
 * The control that opened the document modal: the document modal's own, apart from the feature modal's and the work item
 * modal's (Features View REQ-12). The modal stays mounted while `doc` changes, so the first opener is kept for the last close.
 */
let opener: HTMLElement | null = null;

/** A comment's marker, open or resolved, with the spaces or tabs in front of it (REQ-13): no title shows it. */
const MARKER = /[ \t]*\[(?:💬|✅)\]\(#md-thread-[^)\s]*\)/gu;

/**
 * The document's first `#` heading, as the Features view names a PRD; null when it has none. Each line drops its comment
 * markers first and nothing else, so a title without a marker stays as it was.
 */
function firstHeading(text: string): string | null {
  const m = /^# +(.+?)[ \t]*#*[ \t]*$/m.exec(text.split('\n').map((line) => line.replace(MARKER, '')).join('\n'));
  return m === null ? null : m[1];
}

function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The document modal (Features View REQ-12): one dialog over the Features view, and over the feature modal when there is one,
 * for the fragment's `doc`. It reads the document through `GET /api/documents/<id>`, the text that the document view shows, and
 * shows it with `MarkdownView`, with no edit control. It stays mounted while `doc` changes, and a late answer for an earlier
 * document never shows. `covered` is true while the search panel or the work item modal is open: it is then inert, ignores
 * Escape and takes no focus. It closes by its button and by Escape, never by a click outside.
 */
export function DocumentModal({ docId, covered, onClose }: { docId: string; covered: boolean; onClose: () => void }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const latest = useRef(0);
  const live = useRef(true);
  const coveredNow = useRef(covered);
  coveredNow.current = covered;

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const { bytes } = await readDocument(docId);
      if (!live.current || mine !== latest.current) return;
      const text = decode(bytes);
      setRead(text === null ? { state: 'binary' } : { state: 'ok', text });
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      setRead({ state: 'failed', message: refusalText(e) });
    }
  }, [docId]);

  // A new document starts from "Loading…", with the focus on the dialog.
  const shownId = useRef(docId);
  useEffect(() => {
    live.current = true;
    if (shownId.current !== docId) {
      shownId.current = docId;
      setRead({ state: 'loading' });
      setLinkMessage(null);
      if (!coveredNow.current) dialog.current?.focus();
    }
    void load();
    return () => {
      live.current = false;
    };
  }, [docId, load]);

  // A Ctrl/Cmd+click on a link goes to the editor's one link handler, which the document view registers: while that view is
  // mounted and hidden, the click would set that view's message. Here the click is caught before the editor sees it. It opens
  // nothing, as in the document view, and this modal shows the document view's sentence.
  useEffect(() => {
    const el = root.current;
    if (el === null) return;
    const onClick = (e: MouseEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !(e.target instanceof HTMLElement)) return;
      const href = e.target.closest<HTMLElement>('.cm-link')?.dataset.href;
      if (href === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      setLinkMessage(linkNotOpenedText(href));
    };
    el.addEventListener('click', onClick, true);
    return () => el.removeEventListener('click', onClick, true);
  }, []);

  // Below a layer the modal is out of reach; `inert` changes in a layout effect, before the passive cleanup of the layer above
  // gives the focus back to a control inside this modal.
  useLayoutEffect(() => {
    root.current?.toggleAttribute('inert', covered);
  }, [covered]);

  // Focus moves in when the modal opens, and the control that opened it is kept. An address that opens several layers at once
  // gives no opener.
  useLayoutEffect(() => {
    if (coveredNow.current) return;
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body ? active : null;
    dialog.current?.focus();
  }, []);
  // When the layer above closes and gives the focus to nothing inside this modal, the modal takes it.
  useEffect(() => {
    if (covered) return;
    if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, [covered]);
  // On close the focus goes back to the opener while the page still has it. Otherwise a feature modal below takes it itself,
  // and with no modal below it goes to the view's heading.
  useEffect(
    () => () => {
      const target = opener?.isConnected ? opener : document.getElementById('features-heading');
      opener = null;
      if (target !== null && target.closest('[inert]') === null) target.focus();
    },
    [],
  );

  // Escape closes the modal only while it is the top layer.
  useEffect(() => {
    if (covered) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [covered, onClose]);

  const title = (read.state === 'ok' ? firstHeading(read.text) : null) ?? 'Document';
  // The chat's page reference (Chat on every page, REQ-07): the document once it is read, by the title shown. This layer does not
  // edit, so it has no unsaved changes; a loading or failed document has no title.
  useReportOpen('document', read.state === 'ok' || read.state === 'binary' ? { kind: 'document', id: docId, title, unsaved: false } : null);

  return (
    // The layers from below: the view, the feature modal (z-30), this modal (z-35), the search panel (z-40), the work item modal (z-50).
    <div ref={root} className="fixed inset-0 z-[35] flex items-start justify-center overflow-y-auto bg-foreground/30 p-2 sm:p-6">
      <div
        ref={dialog}
        role="dialog"
        aria-labelledby="document-title"
        tabIndex={-1}
        className={`flex max-h-full w-full max-w-[860px] flex-col gap-4 overflow-y-auto rounded-container border border-border bg-surface px-4 pt-4 outline-none [box-shadow:var(--shadow-dialog)] sm:px-5 sm:pt-5 ${CHAT_SPACE}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <h2 id="document-title" className="score-title m-0 min-w-0 break-words">
            {title}
          </h2>
          <div className="flex shrink-0 items-center gap-3">
            {/* A plain link, so the document view opens with one history entry and Back returns here. */}
            <a href={formatRoute({ view: 'documents', ref: docId })} className="score-ui text-primary underline">
              Open in Documents
            </a>
            <button type="button" onClick={onClose} className={button}>
              Close
            </button>
          </div>
        </div>
        {read.state === 'loading' && <p className="m-0 text-muted-foreground">Loading…</p>}
        {read.state === 'failed' && (
          <p role="alert" className="m-0 text-destructive">
            {read.message}
          </p>
        )}
        {read.state === 'binary' && <p className="m-0 text-muted-foreground">{NOT_TEXT_TEXT}</p>}
        {linkMessage !== null && (
          <p role="status" className="m-0 text-[13px] text-muted-foreground">
            {linkMessage}
          </p>
        )}
        {read.state === 'ok' && <MarkdownView text={read.text} />}
      </div>
    </div>
  );
}

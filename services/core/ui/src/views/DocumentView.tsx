import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { EditToolbar } from '../components/EditToolbar';
import { EditorContextMenu } from '../components/EditorContextMenu';
import { TableToolbar } from '../components/TableToolbar';
import type { TableTarget } from '../editor/tables';
import { CommentsSidebar, type EditOutcome, type MessageSnapshot } from '../components/CommentsSidebar';
import { UnsavedChangesDialog, type UnsavedChoice } from '../components/UnsavedChangesDialog';
import { ConflictDialog, type ConflictChoice } from '../components/ConflictDialog';
import { ReloadDialog } from '../components/ReloadDialog';
import { ChangedNotice } from '../components/ChangedNotice';
import { useOpenQuestion } from '../chat/openQuestion';
import { useReportOpen } from '../chat/openThing';
import { FolderSidebar } from '../components/FolderSidebar';
import { StatusPanel } from '../components/StatusPanel';
import { StartBuild } from '../components/StartBuild';
import { ApprovalNotice } from '../components/ApprovalNotice';
import { LibraryTray, type TrayClose } from '../components/LibraryTray';
import { MergePanel, type RepoMergeState } from '../components/MergePanel';
import { DocumentsByStatus } from '../components/DocumentsByStatus';
import { useDocumentsByStatus } from '../platform/documentsByStatus';
import { listThreads, openThreadsByMarker, stepThreadKey, threadKey } from '../components/threads';
import { isCommentableAt, selectionRange, type ThreadTarget } from '../components/newThread';
import { parseCommentMarkers, appendToThread, deleteThread, editThreadMessage, normalizeAnchor, setThreadStatus } from '../comment-threads';
import { RawSwitch } from '../components/RawSwitch';
import { MarkdownEditor, type EditorHandle, type EditorSelection } from '../editor/MarkdownEditor';
import { setLinkHandler } from '../editor/openLink';
import { useDocument } from '../document/useDocument';
import { guardClose } from '../platform/lifecycle';
import { ApiError, GateError, NoAnswerError } from '../platform/api';
import { linkTarget, openWeb, refusedText } from '../platform/linkTarget';
import { OpenLinkBar } from '../components/OpenLinkBar';
import { useTouch } from '../components/useTouch';
import { AGENT_SKILL, AGENT_SKILL_FILENAME } from '../agent-skill/skill';
import {
  SaveConflictError,
  mergeToMain,
  readDocument,
  readListing,
  readStatus,
  refusalText,
  saveDocument,
  setStatus as setDocumentStatus,
  setFacts as setDocumentFacts,
  type FactsWrite,
  type DocumentStatus,
  type Listing,
  type TreeEntry,
} from '../platform/library';
import { formatRoute, itemHref, parseHash, type Route } from '../route';

/** What the error banner says when a save got no answer. */
const NO_ANSWER_TEXT = 'Vertair did not answer, so it is not known whether this save arrived. Your text is still on this page. Press Save again.';

/** The open document's place in the library: its ref, its record's id (null when it has none) and its repository. */
interface Opened {
  ref: string;
  id: string | null;
  repo: string | null;
  name: string;
}

/** A document that is not UTF-8 text is shown as its size and a download, not in the editor. */
interface Binary {
  ref: string;
  name: string;
  bytes: Uint8Array;
}

function findFile(tree: TreeEntry[], matches: (file: Extract<TreeEntry, { type: 'file' }>) => boolean): Extract<TreeEntry, { type: 'file' }> | null {
  for (const e of tree) {
    if (e.type === 'file' && matches(e)) return e;
    if (e.type === 'directory') {
      const hit = findFile(e.children, matches);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/**
 * Where `ref` lives in the listing; null when the listing does not hold it. A library file is found by its path first,
 * then by its id (the address a link to a document by id carries); the opened `ref` is then the file's path.
 */
function locate(listing: Listing, ref: string): Opened | null {
  for (const { repo, tree } of listing.git) {
    const file = findFile(tree, (f) => f.ref === ref);
    if (file !== null) return { ref, id: file.id, repo, name: file.name };
  }
  for (const { repo, tree } of listing.git) {
    const file = findFile(tree, (f) => f.id !== null && f.id === ref);
    if (file !== null) return { ref: file.ref, id: file.id, repo, name: file.name };
  }
  const other = listing.artifacts.find((a) => a.id === ref);
  return other === undefined ? null : { ref, id: other.id, repo: null, name: other.originalFilename };
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    // ignoreBOM keeps a leading BOM in the text so it is not silently dropped.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Offers a file the browser saves; a blob URL makes no request. */
function download(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** The document type whose page shows the start of a build (Reshape Features REQ-16). */
const BUILD_BRIEF = 'Build Brief';

/**
 * The document view (UI Core Views REQ-09 to REQ-13, REQ-15): Gonq's editor, comment threads, folder sidebar
 * and conflict dialog on Core's library API, with the status control, the content hint and Merge to main.
 */
export function DocumentView({
  username,
  openRef,
  go,
  list,
  active,
  shown = active,
  trayCloses = 0,
  documentLinks = { count: 0 },
}: {
  username: string;
  openRef: string | undefined;
  /** The list beside the document (Documents by Status REQ-11): `folders` for the folder tree, undefined for "By status". */
  list?: 'folders';
  go: (next: Route) => void;
  /** False while the search panel or the work item modal is over the view: its keyboard shortcuts then do nothing. */
  active: boolean;
  /**
   * True while the view shows with no work item modal over it (Documents by Status REQ-12). Its change to true reads the list
   * "By status" again; the search panel over the view does not count, so its open and close read nothing.
   */
  shown?: boolean;
  /**
   * Counts the document results followed from the search panel (Universal Search REQ-04). Each new count closes the library
   * tray, also when the result is the document already open, whose `openRef` does not change.
   */
  trayCloses?: number;
  /**
   * Counts the clicks on a link to the documents view, the menu link included, with the `ref` of the last one (Documents by
   * Status REQ-11, REQ-13). A click on the present address fires no `hashchange`, so this is how the view learns of it. Each
   * new count on a view that already shows reads the list again; a link that names a document closes the library tray, and
   * one that names none opens it, so a phone starts with the list.
   */
  documentLinks?: { count: number; ref?: string };
}) {
  const session = useDocument();
  const { meta, text } = session;
  const rawAll = session.raw;
  const activeId = session.activeId;
  const [listing, setListing] = useState<Listing | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  // The open document's id as of the last render, so that the answer of a facts save for another document changes nothing.
  const openedId = useRef<string | null>(null);
  openedId.current = opened?.id ?? null;
  const [binary, setBinary] = useState<Binary | null>(null);
  const [status, setStatus] = useState<DocumentStatus | null>(null);
  const [statusRefusal, setStatusRefusal] = useState<string | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  // The last status read for the open document, for its facts and its open approval requests (Facts about a Document REQ-11,
  // REQ-12). Unlike `status` it is kept while the status is read again for the same document, so that an open facts form and
  // the notice stay on the page; opening another document and a failed read clear it, as they clear the status.
  const [factsStatus, setFactsStatus] = useState<DocumentStatus | null>(null);
  const [factsBusy, setFactsBusy] = useState(false);
  const [factsRefusal, setFactsRefusal] = useState<string | null>(null);
  // The id of the open document when its last read status says it is a Build Brief (Reshape Features REQ-16). It is kept while
  // a status is read again, so that the start stays on the page, and an open confirmation with it.
  const [briefId, setBriefId] = useState<string | null>(null);
  // Each new value makes the start of the brief read again: the view became active again, a status was set, a merge ran.
  const [startReads, setStartReads] = useState(0);
  const [merges, setMerges] = useState<Record<string, RepoMergeState | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  // The library tray of a narrow window (BF-092): open at the start only when no document is named, since choosing one is then all there is to do.
  const [libraryOpen, setLibraryOpen] = useState(openRef === undefined);
  const libraryButton = useRef<HTMLButtonElement>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ target: ThreadTarget; text: string; anchor?: string } | null>(null);
  const [tableTarget, setTableTarget] = useState<TableTarget | null>(null);
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // The address of the link at the caret, as the editor reports it; null when the caret is in no link, and always in Raw.
  const [link, setLink] = useState<string | null>(null);
  const touch = useTouch();
  // True while a document opens from a link: a second link is not followed then (REQ-07). A ref, because two quick presses
  // come before a render.
  const following = useRef(false);
  const [asking, setAsking] = useState<{ name: string; resolve: (c: UnsavedChoice) => void } | null>(null);
  const [conflict, setConflict] = useState<{ name: string; deleted: boolean; resolve: (c: ConflictChoice) => void } | null>(null);
  // The question before a reload of unsaved text (Document UI Improvement REQ-08): true answers "Discard and reload".
  const [reloadAsk, setReloadAsk] = useState<{ name: string; resolve: (reload: boolean) => void } | null>(null);
  // Its two dialogs are blocking questions, drawn inside the view. The view stays mounted in a hidden element on another
  // page, so they count only while it is active (Chat on every page, REQ-01).
  useOpenQuestion(active && (asking !== null || conflict !== null || reloadAsk !== null));
  // True while any of the view's questions is open: the check on return (REQ-08) runs none then. A ref, read by the events.
  const questionOpen = useRef(false);
  questionOpen.current = asking !== null || conflict !== null || reloadAsk !== null;
  // The bar "This document has changed" (Document UI Improvement REQ-08): set by the check on return, when the version mark
  // of the document differs from the open text's or the document is gone. It stays until a reload, a save that succeeds, or
  // another document.
  const [changed, setChanged] = useState(false);
  // The chat's page reference (REQ-07): the document shown and whether it has unsaved changes. The view stays mounted while
  // hidden, so it reports only while it is active.
  useReportOpen('documents-view', active && opened !== null ? { kind: 'document', id: opened.id ?? opened.ref, title: opened.name, unsaved: session.dirty } : null);
  const editor = useRef<EditorHandle>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const messageArea = useRef<HTMLDivElement>(null);
  // Closing the error banner puts the focus back in the text; on a touch screen it goes to the title, so no keyboard opens.
  // With no document open there is neither, so the area that held the banner takes it.
  const closeError = () => {
    setError(null);
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (!coarse && editor.current !== null) editor.current.focus();
    else (titleRef.current ?? messageArea.current)?.focus();
  };
  const threads = useMemo(() => (meta === null ? [] : listThreads(text)), [meta, text]);
  // A thread a person writes carries the session's username as its author (REQ-15).
  const authorName = username;
  // The list "By status" (Documents by Status REQ-12): read when the view opens, when a modal over it closes, after a set
  // status, after a merge, and after a click on a link to the view that is already open.
  const byStatus = useDocumentsByStatus(shown);

  const failed = (e: unknown) => {
    if (!(e instanceof GateError)) setError(refusalText(e));
  };

  /**
   * Reads the listing again. A quiet read, the one when the person returns to the page (Document UI Improvement REQ-19),
   * shows no error when it fails: the counts become "?" and the lists of "Merge to main" go, and the tree stays.
   */
  const refreshListing = useCallback(async (quiet = false) => {
    try {
      const next = await readListing();
      setListing(next);
      return next;
    } catch (e) {
      if (!quiet) failed(e);
      else if (!(e instanceof GateError)) setListing((prev) => (prev === null ? prev : { ...prev, git: prev.git.map(({ unmerged: _n, unmergedDocuments: _d, ...rest }) => rest) }));
      return null;
    }
  }, []);

  /** Reads the status afresh; a failed read leaves no earlier hint on screen (REQ-11). */
  const refreshStatus = useCallback(async (id: string | null) => {
    setStatus(null);
    if (id === null) {
      setBriefId(null);
      setFactsStatus(null);
      return;
    }
    try {
      const read = await readStatus(id);
      setStatus(read);
      setFactsStatus(read);
      setBriefId(read.documentType === BUILD_BRIEF ? id : null);
    } catch (e) {
      setFactsStatus(null);
      failed(e);
    }
  }, []);

  useEffect(() => {
    void refreshListing();
  }, [refreshListing]);

  /** Reads `ref` and shows it in place of whatever was open. */
  const load = useCallback(
    async (ref: string) => {
      const current = (await refreshListing()) ?? listing;
      const where = current === null ? null : locate(current, ref);
      if (where === null) {
        setError(`${ref} is not in the library.`);
        return;
      }
      try {
        const { bytes, etag } = await readDocument(where.ref);
        const decoded = decodeText(bytes);
        if (activeId !== null) session.close(activeId);
        setError(null);
        setStatusRefusal(null);
        setFactsRefusal(null);
        setFactsStatus(null);
        setOpened(where);
        if (decoded === null) setBinary({ ref: where.ref, name: where.name, bytes });
        else {
          setBinary(null);
          session.open({ name: where.name, path: where.ref, etag, text: decoded });
        }
        await refreshStatus(where.id);
      } catch (e) {
        failed(e);
      }
    },
    [listing, activeId, session.close, session.open, refreshListing, refreshStatus],
  );

  const [saving, setSaving] = useState(false);
  // The document whose last save succeeded, so that the button says "Saved" until its next edit.
  const [savedId, setSavedId] = useState<number | null>(null);
  // The save that runs (REQ-05): at most one per document. A ref, not the state `saving`, because two presses can come
  // before a render. `again` is the one further save asked for while it runs, however many times it was asked.
  const saveRun = useRef<{ id: number; promise: Promise<boolean>; again: Promise<boolean> | null } | null>(null);
  // The open tab as of the last render, so that an answer for a document that is no longer open changes only the list.
  const activeRef = useRef(activeId);
  activeRef.current = activeId;

  /**
   * Writes tab `id` once; true when Core has it. A 409 with a version mark offers Overwrite or Cancel (REQ-13); a 409
   * without one means the file was deleted on the server, which the dialog says (REQ-06). `unlessSaved` sends nothing when
   * the text is the saved text already.
   */
  const writeOnce = useCallback(
    async (id: number, doc: Opened, unlessSaved: boolean): Promise<boolean> => {
      const tab = session.peek(id);
      if (tab === null) return true;
      if (unlessSaved && !tab.dirty) return true;
      const isOpen = () => activeRef.current === id && session.peek(id) !== null;
      // What is written is what is marked saved, even if typing continues meanwhile.
      const snapshot = tab.text;
      let etag = tab.meta.etag ?? '';
      for (;;) {
        try {
          etag = await saveDocument(doc.ref, snapshot, etag);
          break;
        } catch (e) {
          if (!(e instanceof SaveConflictError)) {
            // With no answer the save may or may not have arrived; the text stays unsaved and Save can be pressed again.
            if (isOpen()) {
              if (e instanceof NoAnswerError) setError(NO_ANSWER_TEXT);
              else failed(e);
            }
            return false;
          }
          if (!isOpen()) return false;
          const deleted = e.etag === null;
          setSaving(false);
          const choice = await new Promise<ConflictChoice>((resolve) => setConflict({ name: doc.name, deleted, resolve }));
          setConflict(null);
          // Cancel, and Close for a deleted file, leave the editor's text unsaved; Overwrite saves again with the present hash.
          if (e.etag === null || choice === 'cancel') return false;
          setSaving(true);
          etag = e.etag;
        }
      }
      if (!isOpen()) {
        await refreshListing();
        return true;
      }
      setError(null);
      // The tab's meta is read after the wait: the next save sends the version mark that Core returned now.
      session.saved(id, { ...(session.peek(id)?.meta ?? tab.meta), etag }, snapshot);
      setSavedId(id);
      setChanged(false);
      await refreshListing();
      if (isOpen()) await refreshStatus(doc.id);
      return true;
    },
    [session.peek, session.saved, refreshListing, refreshStatus],
  );

  /** Starts a save of tab `id` as the running one; the state `saving` holds while any run of the chain lasts. */
  const begin = useCallback(
    (id: number, doc: Opened, unlessSaved: boolean): Promise<boolean> => {
      const run: { id: number; promise: Promise<boolean>; again: Promise<boolean> | null } = { id, promise: Promise.resolve(true), again: null };
      saveRun.current = run;
      setSaving(true);
      run.promise = writeOnce(id, doc, unlessSaved).then((ok) => {
        // A remembered save keeps the run in place until it starts, so that no third request starts beside it.
        if (saveRun.current === run && (run.again === null || !ok)) {
          saveRun.current = null;
          setSaving(false);
        }
        return ok;
      });
      return run.promise;
    },
    [writeOnce],
  );

  /**
   * Writes the open document; resolves after the last save that this call asked for, true when Core has the text (REQ-05).
   * A request while a save of the same document runs is remembered, and runs once after it has ended well.
   */
  const save = useCallback((): Promise<boolean> => {
    if (activeId === null || opened === null) return Promise.resolve(true);
    // Text in a table cell reaches the document when the cell is left; Ctrl+S leaves it nowhere.
    editor.current?.writeCell();
    const id = activeId;
    const doc = opened;
    const running = saveRun.current;
    if (running === null || running.id !== id) return begin(id, doc, false);
    if (running.again === null) running.again = running.promise.then((ok) => (ok ? begin(id, doc, true) : false));
    return running.again;
  }, [activeId, opened, begin]);

  /** Resolves true when the open document may be replaced: clean, saved or discarded. */
  const confirmLeave = useCallback(async (): Promise<boolean> => {
    if (activeId === null) return true;
    editor.current?.writeCell();
    const tab = session.peek(activeId);
    if (tab === null || !tab.dirty) return true;
    const choice = await new Promise<UnsavedChoice>((resolve) => setAsking({ name: tab.meta.name, resolve }));
    setAsking(null);
    if (choice === 'save') return save();
    return choice === 'discard';
  }, [activeId, session.peek, save]);

  // The fragment names the document to show; a change of it with unsaved edits asks first.
  const shownRef = opened?.ref ?? null;
  useEffect(() => {
    if (openRef === undefined || openRef === shownRef) return;
    // An address by id of the document already open is that document, not a new one.
    if (shownRef !== null && listing !== null && locate(listing, openRef)?.ref === shownRef) return;
    let live = true;
    void (async () => {
      try {
        if (!(await confirmLeave())) {
          if (live) go({ view: 'documents', ref: shownRef ?? undefined, list });
          return;
        }
        if (live) await load(openRef);
      } finally {
        following.current = false;
      }
    })();
    return () => {
      live = false;
    };
    // Only a new ref in the fragment starts this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRef]);

  // An address that names a document shows the document, not the list, also when Back led to it.
  useEffect(() => {
    if (openRef !== undefined) setLibraryOpen(false);
  }, [openRef]);

  const openFile = useCallback((ref: string) => go({ view: 'documents', ref, list }), [go, list]);
  // The control "By status" and "Folders" (REQ-11) writes its choice into the address, and keeps the rest of it.
  const chooseList = useCallback(
    (next: 'folders' | undefined) => {
      const current = parseHash(window.location.hash);
      go(current.view === 'documents' ? { ...current, list: next } : { view: 'documents', ref: shownRef ?? undefined, list: next });
    },
    [go, shownRef],
  );
  const chooseFile = useCallback(
    (ref: string) => {
      setLibraryOpen(false);
      openFile(ref);
    },
    [openFile],
  );
  const seenTrayCloses = useRef(trayCloses);
  useEffect(() => {
    if (trayCloses === seenTrayCloses.current) return;
    seenTrayCloses.current = trayCloses;
    setLibraryOpen(false);
  }, [trayCloses]);
  const seenDocumentLinks = useRef(documentLinks.count);
  // What `shown` was at the last commit: a link that opens the view from elsewhere is read by the change of `shown` alone.
  const wasShown = useRef(shown);
  const { reload: reloadByStatus } = byStatus;
  useEffect(() => {
    if (documentLinks.count === seenDocumentLinks.current) return;
    seenDocumentLinks.current = documentLinks.count;
    setLibraryOpen(documentLinks.ref === undefined);
    if (wasShown.current) reloadByStatus();
  }, [documentLinks, reloadByStatus]);
  useEffect(() => {
    wasShown.current = shown;
  }, [shown]);
  const closeLibrary = useCallback((_how: TrayClose) => {
    setLibraryOpen(false);
    libraryButton.current?.focus();
  }, []);

  // The open document's ref as of the last render, so that a link's answer after another document was opened does nothing.
  const openedRefNow = useRef<string | null>(null);
  openedRefNow.current = opened?.ref ?? null;
  /**
   * Follows the link `address` of the open document (Document UI Improvement REQ-07): a web or mail address opens in a new
   * tab, a document of the library opens here after the question about unsaved changes, and anything else is refused with
   * a message. A missing document is named in a message, and the open document stays as it is.
   */
  const followLink = useCallback(
    async (address: string) => {
      if (following.current || rawAll) return;
      const doc = opened;
      const target = linkTarget(address, doc?.ref ?? null);
      if (target.kind === 'web') {
        openWeb(target.href);
        return;
      }
      if (target.kind === 'refused') {
        setError(refusedText(address));
        return;
      }
      following.current = true;
      let where = listing === null ? null : locate(listing, target.ref);
      if (where === null) {
        // The list can be older than the library: read it again before the document is called missing.
        const fresh = await refreshListing();
        // Another document was opened meanwhile: this link belongs to no open document any more.
        if (openedRefNow.current !== (doc?.ref ?? null)) {
          following.current = false;
          return;
        }
        // The list could not be read, and its message is shown: nothing says that the document is missing.
        if (fresh === null) {
          following.current = false;
          return;
        }
        where = locate(fresh, target.ref);
      }
      if (where === null) {
        following.current = false;
        setError(`${target.ref} is not in the library.`);
        return;
      }
      // The document that is open already, or is opening, is not opened again.
      if (where.ref === doc?.ref || where.ref === openRef) {
        following.current = false;
        return;
      }
      // The fragment's change asks the question about unsaved changes and opens the document; its end lifts the guard.
      openFile(where.ref);
    },
    [rawAll, opened, listing, refreshListing, openRef, openFile],
  );
  // True from the press of Reload until its end, question and wait for a save included: a second press does nothing then.
  // A ref, because two quick presses come before a render.
  const reloadRun = useRef(false);
  // True while the document is read again: the button says "Reloading…" and is disabled.
  const [reloading, setReloading] = useState(false);
  /**
   * Reads the open document, its status and the listing again (Document UI Improvement REQ-08). It waits for a running save,
   * asks first when the text is unsaved, and drops every answer that comes after another document was opened. The new text
   * replaces the old one as one undo step, and the document is then clean. A failed read of the text changes nothing and
   * shows the error; a failed read of the status or the listing keeps the new text and shows its error.
   */
  const reload = useCallback(async () => {
    const id = activeRef.current;
    const doc = opened;
    if (reloadRun.current || id === null || doc === null) return;
    reloadRun.current = true;
    const stillOpen = () => activeRef.current === id && openedRefNow.current === doc.ref;
    try {
      // A save that runs ends first, with any save remembered behind it.
      for (let run = saveRun.current; run !== null; run = saveRun.current) await (run.again ?? run.promise);
      if (!stillOpen()) return;
      const tab = session.peek(id);
      if (tab === null) return;
      const mayDiscard = async () => {
        const yes = await new Promise<boolean>((resolve) => setReloadAsk({ name: tab.meta.name, resolve }));
        setReloadAsk(null);
        return yes && stillOpen();
      };
      if (tab.dirty && !(await mayDiscard())) return;
      setReloading(true);
      const [read, readStat, readList] = await Promise.allSettled([
        readDocument(doc.ref),
        doc.id === null ? Promise.resolve(null) : readStatus(doc.id),
        readListing(),
      ]);
      if (!stillOpen()) return;
      if (readList.status === 'fulfilled') setListing(readList.value);
      const gone = (read.status === 'rejected' && read.reason instanceof ApiError && read.reason.status === 404) || (readList.status === 'fulfilled' && locate(readList.value, doc.ref) === null);
      if (gone) {
        setError(`${doc.name} is not in the library.`);
        return;
      }
      if (read.status === 'rejected') {
        failed(read.reason);
        return;
      }
      const decoded = decodeText(read.value.bytes);
      if (decoded === null) {
        // No longer text: it opens as it would from the library, with its size and the download.
        setReloading(false);
        await loadRef.current(doc.ref);
        return;
      }
      // Text typed while the document was read is unsaved text too: it is not discarded without the question.
      editor.current?.writeCell();
      if (!tab.dirty && session.peek(id)?.dirty && !(await mayDiscard())) return;
      if (editor.current === null) return;
      const before = session.peek(id)?.meta ?? tab.meta;
      setError(null);
      // In the same turn, so that the unsaved sign does not flash between the new text and its record.
      editor.current.replaceText(decoded);
      session.reloaded(id, { ...before, etag: read.value.etag }, decoded);
      setChanged(false);
      if (readStat.status === 'fulfilled' && readStat.value !== null) {
        setStatus(readStat.value);
        setFactsStatus(readStat.value);
        setBriefId(readStat.value.documentType === BUILD_BRIEF ? doc.id : null);
      } else if (readStat.status === 'rejected') failed(readStat.reason);
      if (readList.status === 'rejected') failed(readList.reason);
      reloadByStatus();
    } finally {
      reloadRun.current = false;
      setReloading(false);
    }
  }, [opened, session.peek, session.reloaded, reloadByStatus]);
  // Track B6's notice "This document has changed" calls the reload through this ref.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const loadRef = useRef(load);
  loadRef.current = load;

  // The check that runs, at most one at a time (REQ-08). A ref, because the focus and the visibility of the tab come in the
  // same moment, before a render.
  const checkRun = useRef(false);
  const activeNow = useRef(active);
  activeNow.current = active;
  /**
   * Reads the open document once and sets the bar "This document has changed" when its version mark is not the open text's,
   * or when it is gone (REQ-08). It touches no text. It runs no read when no text document is open, while the page is not
   * the active one, and during a save, a reload, a question or another check. Any other failure shows nothing.
   */
  const check = useCallback(async () => {
    const id = activeRef.current;
    const ref = openedRefNow.current;
    if (checkRun.current || !activeNow.current || id === null || ref === null) return;
    if (saveRun.current !== null || reloadRun.current || questionOpen.current) return;
    const tab = session.peek(id);
    if (tab === null) return;
    const etag = tab.meta.etag ?? '';
    checkRun.current = true;
    // A save or a reload in between gives the open text another version mark: the answer then says nothing about it.
    const same = () => activeRef.current === id && openedRefNow.current === ref && saveRun.current === null && !reloadRun.current && (session.peek(id)?.meta.etag ?? '') === etag;
    try {
      const read = await readDocument(ref);
      if (same() && read.etag !== etag) setChanged(true);
    } catch (e) {
      if (same() && e instanceof ApiError && e.status === 404) setChanged(true);
    } finally {
      checkRun.current = false;
    }
  }, [session.peek]);
  const checkRef = useRef(check);
  checkRef.current = check;
  // The list of "Merge to main" is read again when the person returns (REQ-19), once for each return, also with no document
  // open. A ref, because the focus and the visibility of the tab come in the same moment, before a render.
  const returnRead = useRef(false);
  const readOnReturn = useCallback(async () => {
    if (returnRead.current || !activeNow.current) return;
    returnRead.current = true;
    try {
      await refreshListing(true);
    } finally {
      returnRead.current = false;
    }
  }, [refreshListing]);
  const returnRef = useRef(readOnReturn);
  returnRef.current = readOnReturn;
  // The person returns: the tab becomes visible, or the window gets the focus. Each listener goes when the page goes.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void checkRef.current();
      void returnRef.current();
    };
    const onFocus = () => {
      void checkRef.current();
      void returnRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, []);
  // The person comes back to the document page from another page of Vertair: the view was hidden since it was last active.
  // The search panel over the view makes it inactive but not hidden, so its open and close check nothing.
  const wasActive = useRef(active);
  const hiddenSince = useRef(false);
  if (!shown) hiddenSince.current = true;
  useEffect(() => {
    if (active && !wasActive.current && hiddenSince.current) {
      void checkRef.current();
      void returnRef.current();
    }
    if (active) hiddenSince.current = false;
    wasActive.current = active;
  }, [active]);
  // Another document, or none, takes the bar away.
  useEffect(() => setChanged(false), [activeId, shownRef]);

  const followRef = useRef(followLink);
  followRef.current = followLink;
  // Ctrl/Cmd+click on a link in the text or in a table cell.
  useEffect(() => setLinkHandler((href) => void followRef.current(href)), []);

  const setDocStatus = useCallback(
    async (next: string) => {
      if (opened?.id == null) return;
      setStatusBusy(true);
      setStatusRefusal(null);
      try {
        await setDocumentStatus(opened.id, next);
      } catch (e) {
        if (!(e instanceof GateError)) setStatusRefusal(refusalText(e));
      } finally {
        setStatusBusy(false);
      }
      reloadByStatus();
      setStartReads((n) => n + 1);
      await refreshListing();
      await refreshStatus(opened.id);
    },
    [opened, refreshListing, refreshStatus, reloadByStatus],
  );

  /**
   * Saves the facts of the open document (Facts about a Document REQ-11) and shows Core's answer as its status; true when
   * Core took them. A refusal stays in the form. The facts are in no list, so nothing else is read again.
   */
  const saveFacts = useCallback(
    async (values: FactsWrite): Promise<boolean> => {
      if (opened?.id == null) return false;
      const id = opened.id;
      setFactsBusy(true);
      setFactsRefusal(null);
      try {
        const next = await setDocumentFacts(id, values);
        if (openedId.current === id) {
          // The answer of a write has no content hint; the text did not change, so the hint read before stays.
          const merged = (prev: DocumentStatus | null) => (next.contentHint === undefined && prev?.contentHint !== undefined ? { ...next, contentHint: prev.contentHint } : next);
          setStatus(merged);
          setFactsStatus(merged);
        }
        return true;
      } catch (e) {
        if (!(e instanceof GateError)) setFactsRefusal(refusalText(e));
        return false;
      } finally {
        setFactsBusy(false);
      }
    },
    [opened],
  );

  /**
   * Saves the projects of the open document with the status route (Shared Library REQ-05) and shows Core's answer; true when
   * Core took them. A refusal, such as `PROJECT_IN_USE`, shows where a refused status does, and the panel keeps the choice.
   * The library's row shows the projects, so the listing is read again.
   */
  const saveProjects = useCallback(
    async (projects: string[]): Promise<boolean> => {
      if (opened?.id == null) return false;
      const id = opened.id;
      setStatusBusy(true);
      setStatusRefusal(null);
      let next: DocumentStatus;
      try {
        next = await setDocumentStatus(id, undefined, projects);
      } catch (e) {
        if (!(e instanceof GateError)) setStatusRefusal(refusalText(e));
        return false;
      } finally {
        setStatusBusy(false);
      }
      if (openedId.current === id) {
        // The answer of a write has no content hint; the text did not change, so the hint read before stays.
        const merged = (prev: DocumentStatus | null) => (next.contentHint === undefined && prev?.contentHint !== undefined ? { ...next, contentHint: prev.contentHint } : next);
        setStatus(merged);
        setFactsStatus(merged);
      }
      await refreshListing();
      return true;
    },
    [opened, refreshListing],
  );

  const merge = useCallback(
    async (repo: string) => {
      setMerges((m) => ({ ...m, [repo]: { busy: true, outcome: null } }));
      let outcome;
      try {
        outcome = await mergeToMain(repo);
      } catch (e) {
        if (e instanceof GateError) return;
        // A 400 or 404 refusal names no paths; a 409 comes back as an outcome, with them.
        outcome = { ok: false as const, error: refusalText(e), paths: [] };
      }
      setMerges((m) => ({ ...m, [repo]: { busy: false, outcome } }));
      reloadByStatus();
      setStartReads((n) => n + 1);
      await refreshListing();
      if (opened !== null) await refreshStatus(opened.id);
    },
    [opened, refreshListing, refreshStatus, reloadByStatus],
  );

  // The view becomes active again, with no modal over it: the start of the brief reads again (REQ-16).
  const startShown = useRef(shown);
  useEffect(() => {
    if (shown && !startShown.current) setStartReads((n) => n + 1);
    startShown.current = shown;
  }, [shown]);

  // Switching documents: the comments sidebar goes back to All threads.
  useEffect(() => {
    setSelectedKey(null);
    setDraft(null);
    setSelection(null);
    setCaret(null);
  }, [activeId]);

  const textRef = useRef(text);
  textRef.current = text;
  const liveSelection = useMemo(() => {
    const range = selection === null ? null : selectionRange(text, selection.from, selection.to);
    return selection !== null && range !== null ? { ...range, x: selection.x, y: selection.y } : null;
  }, [selection, text]);
  const liveCaret = caret !== null && caret <= text.length ? caret : null;
  const canAddAtCursor = liveCaret !== null && isCommentableAt(text, liveCaret);

  /** Brings the marker of a thread into view; a thread with no marker has nothing to scroll to. */
  const revealThread = useCallback((doc: string, id: string, ordinal: number) => {
    const marker = parseCommentMarkers(doc).get(id)?.[ordinal];
    if (marker) editor.current?.reveal(marker.from);
  }, []);

  const startDraft = useCallback(
    (target: ThreadTarget) => {
      const anchor = typeof target === 'number' ? undefined : normalizeAnchor(text.slice(target.from, target.to));
      setSelectedKey(null);
      setCommentsOpen(true);
      setDraft({ target, text, ...(anchor === undefined ? {} : { anchor }) });
    },
    [text],
  );
  const addComment = useCallback(() => {
    if (liveSelection !== null) startDraft(liveSelection);
    else if (canAddAtCursor && liveCaret !== null) startDraft(liveCaret);
  }, [liveSelection, canAddAtCursor, liveCaret, startDraft]);

  const submitDraft = useCallback(
    (body: string) => {
      if (draft === null || body.trim() === '') return;
      if (draft.text !== text) {
        setDraft(null);
        return setError('The document changed while you were writing; start the comment again.');
      }
      try {
        if (editor.current === null) throw new Error('No document is open.');
        const before = new Set(listThreads(text).map((t) => t.thread.id));
        const next = editor.current.createThread(draft.target, authorName, body.trim());
        const created = listThreads(next).find((t) => !before.has(t.thread.id));
        setError(null);
        setDraft(null);
        setSelection(null);
        editor.current?.collapse();
        if (created) {
          setSelectedKey(created.key);
          revealThread(next, created.thread.id, created.ordinal);
        }
      } catch (e) {
        failed(e);
      }
    },
    [draft, text, authorName, revealThread],
  );

  /** Applies a comment-thread edit to the thread `key` names. */
  const threadOp = useCallback(
    (key: string, op: (doc: string, at: { id: string; ordinal: number }) => string) => {
      const item = threads.find((t) => t.key === key);
      if (item === undefined) return false;
      try {
        editor.current?.setText(op(text, { id: item.thread.id, ordinal: item.ordinal }));
        setError(null);
        return true;
      } catch (e) {
        failed(e);
        return false;
      }
    },
    [threads, text],
  );
  const reply = (key: string, body: string) => body.trim() !== '' && threadOp(key, (doc, at) => appendToThread(doc, at, authorName, body.trim()));
  const setThread = (key: string, s: 'open' | 'resolved') => threadOp(key, (doc, at) => setThreadStatus(doc, at, s));
  /**
   * Replaces the text of message `index` (the first is 0). The comment is read again from the text of the moment: when
   * the message's author, time or text differs from `was`, as it stood when the box opened, nothing is written (REQ-17).
   */
  const edit = (key: string, index: number, body: string, was: MessageSnapshot): EditOutcome => {
    if (body.trim() === '') return 'failed';
    const now = listThreads(text).find((t) => t.key === key)?.thread.messages[index];
    if (now === undefined || now.author !== was.author || now.timestamp !== was.timestamp || now.body !== was.body) return 'changed';
    return threadOp(key, (doc, at) => editThreadMessage(doc, at, body.trim(), index)) ? 'saved' : 'failed';
  };
  const remove = (key: string) => threadOp(key, (doc, at) => deleteThread(doc, at)) && setSelectedKey(null);

  const openThread = useCallback(
    (key: string) => {
      setSelectedKey(key);
      setCommentsOpen(true);
      const item = listThreads(textRef.current).find((t) => t.key === key);
      if (item) revealThread(textRef.current, item.thread.id, item.ordinal);
    },
    [revealThread],
  );

  // Previous and Next go through the open comments in the order of their markers (REQ-14). The shown key is a ref too, so
  // two presses before a render step twice.
  const openOrder = useMemo(() => (meta === null ? [] : openThreadsByMarker(text)), [meta, text]);
  const openAt = selectedKey === null ? -1 : openOrder.findIndex((t) => t.key === selectedKey);
  const openPlace = { total: openOrder.length, index: openAt >= 0 ? openAt : null };
  const shownKey = useRef(selectedKey);
  shownKey.current = selectedKey;
  const stepThread = useCallback(
    (direction: 'next' | 'previous') => {
      const next = stepThreadKey(textRef.current, shownKey.current, direction);
      if (next === null) return;
      shownKey.current = next;
      openThread(next);
    },
    [openThread],
  );

  // The marker of the comment shown in the panel is marked (REQ-15); none while the panel is closed or shows the list.
  const activeThreadKey = commentsOpen && selectedKey !== null && threads.some((t) => t.key === selectedKey) ? selectedKey : null;

  const undo = useCallback(() => editor.current?.undo(), []);
  const redo = useCallback(() => editor.current?.redo(), []);
  const clipboardOp = (op: 'cut' | 'copy' | 'paste') => () => {
    editor.current?.[op]().then(
      () => setError(null),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  };

  // While this view shows with no search panel and no work item modal over it: Ctrl/Cmd+S saves, and Ctrl/Cmd+Z and Y outside a text field undo and redo the editor.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      // Undo in the editor is CodeMirror's own, as it is in any other text field.
      const field = (e.target as HTMLElement | null)?.closest?.('input, textarea, select, .cm-editor') ?? null;
      let run: (() => unknown) | null = null;
      if (key === 's' && !e.shiftKey) run = () => saveRef.current();
      else if (field === null && key === 'z') run = e.shiftKey ? redo : undo;
      else if (field === null && key === 'y') run = redo;
      if (run === null) return;
      e.preventDefault();
      void run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, undo, redo]);

  // Leaving the page with unsaved changes asks first.
  const dirtyRef = useRef(session.dirtyIds);
  dirtyRef.current = session.dirtyIds;
  useEffect(
    () =>
      guardClose(() => {
        editor.current?.writeCell();
        return dirtyRef.current().length > 0;
      }),
    [],
  );

  return (
    <div className="relative flex h-full min-h-0 w-full">
      <LibraryTray id="library-tray" open={libraryOpen} onClose={closeLibrary}>
        {listing !== null && <MergePanel repos={listing.git} states={merges} onMerge={(repo) => void merge(repo)} onOpen={openFile} unsaved={session.dirty} />}
        <div role="group" aria-label="List" className="flex shrink-0 gap-1 px-4 pt-3">
          {([
            [undefined, 'By status'],
            ['folders', 'Folders'],
          ] as const).map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={list === value}
              onClick={() => chooseList(value)}
              className={`score-ui cursor-pointer rounded-control border px-3 py-1 ${list === value ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground hover:bg-surface'}`}
            >
              {label}
            </button>
          ))}
        </div>
        {/* Both lists stay mounted while the view is, one of them hidden, so the open groups and folders survive a change (REQ-11). */}
        <div hidden={list === 'folders'} className={`min-h-0 flex-1 flex-col ${list === 'folders' ? 'hidden' : 'flex'}`}>
          <DocumentsByStatus list={byStatus.list} failed={byStatus.failed} onRetry={byStatus.reload} onOpen={chooseFile} openRef={opened?.ref ?? null} />
        </div>
        <div hidden={list !== 'folders'} className={`min-h-0 flex-1 flex-col ${list === 'folders' ? 'flex' : 'hidden'}`}>
          {listing === null ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">Loading…</p>
          ) : (
            <FolderSidebar listing={listing} currentRef={opened?.ref ?? null} onOpenFile={chooseFile} />
          )}
        </div>
      </LibraryTray>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* With no document open the row holds only the Library button, so a wide window, which has no such button, shows no row. */}
        <div className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 md:flex-nowrap md:px-6 ${opened === null ? 'md:hidden' : ''}`}>
          <button
            ref={libraryButton}
            type="button"
            aria-expanded={libraryOpen}
            aria-controls="library-tray"
            onClick={() => setLibraryOpen(true)}
            className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground md:hidden"
          >
            Library
          </button>
          {opened !== null && (
            <>
              <h1 ref={titleRef} tabIndex={-1} className="score-subheading m-0 flex min-w-[10rem] flex-1 outline-none md:min-w-0" title={opened.ref}>
              <span className="truncate">{opened.name}</span>
              {session.dirty && <span aria-label="unsaved changes" title="Unsaved changes" className="ml-1.5 shrink-0 text-primary">●</span>}
            </h1>
            {meta !== null && (
              <button type="button" aria-label="Save document" title="Save (Ctrl+S)" onClick={() => void save()} className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground disabled:opacity-50">
                {saving ? 'Saving…' : !session.dirty && savedId !== null && savedId === activeId ? 'Saved' : 'Save'}
              </button>
            )}
            {meta !== null && (
              <button type="button" onClick={() => void reloadRef.current()} disabled={reloading} className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground disabled:cursor-default disabled:opacity-50">
                {reloading ? 'Reloading…' : 'Reload'}
              </button>
            )}
            {meta !== null && (
              <button type="button" aria-pressed={commentsOpen} onClick={() => { setSelectedKey(null); setDraft(null); setCommentsOpen((o) => !o); }} className={`score-ui cursor-pointer rounded-control border px-3 py-1 ${commentsOpen ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground hover:bg-surface'}`}>
                Comments
              </button>
            )}
            <button
              type="button"
              title="Download the comment-thread skill for AI agents"
              onClick={() => download(AGENT_SKILL_FILENAME, AGENT_SKILL, 'text/markdown;charset=utf-8')}
              className="score-ui cursor-pointer border-0 bg-transparent p-0 text-primary underline"
            >
              Agent skill
            </button>
            </>
          )}
        </div>
        {opened !== null && opened.id !== null && (
          <StatusPanel
            key={opened.ref}
            status={status}
            refusal={statusRefusal}
            busy={statusBusy}
            onSet={(s) => void setDocStatus(s)}
            facts={factsStatus}
            factsBusy={factsBusy}
            factsRefusal={factsRefusal}
            // Only a Core that sends the two facts takes them.
            onSaveFacts={factsStatus?.documentIdentifier === undefined ? undefined : saveFacts}
            onSaveProjects={saveProjects}
          />
        )}
        {opened !== null && opened.id !== null && (factsStatus?.openApprovals?.length ?? 0) > 0 && (
          <div className="score-ui min-w-0 px-6 py-2">
            <ApprovalNotice openApprovals={factsStatus?.openApprovals} />
          </div>
        )}
        {opened !== null && opened.id !== null && opened.id === briefId && (
          <StartBuild
            key={opened.id}
            briefId={opened.id}
            reads={startReads}
            itemLink={itemHref}
            featureLink={(key) => formatRoute({ view: 'features', open: key })}
          />
        )}
        {meta !== null && <EditToolbar canUndo={session.canUndo} canRedo={session.canRedo} onUndo={undo} onRedo={redo} onFormat={(f, url) => editor.current?.format(f, url)} />}
        {meta !== null && tableTarget !== null && (
          <TableToolbar target={tableTarget} onAction={(op) => editor.current?.tableAction(op)} onReturn={() => editor.current?.focusTableCell()} onLeave={() => editor.current?.releaseTable()} />
        )}
        {meta !== null && changed && (
          <div className="mx-auto box-border w-full max-w-[760px] shrink-0 px-4 pt-3 md:px-10">
            <ChangedNotice busy={reloading} onReload={() => void reloadRef.current()} />
          </div>
        )}
        {(error !== null || opened === null || binary !== null) && (
          <div ref={messageArea} tabIndex={-1} className="mx-auto box-border w-full max-w-[760px] shrink-0 px-4 pt-5 outline-none md:px-10">
            {error !== null && (
              <div role="alert" className="mb-5 flex items-start gap-2 rounded-control border border-destructive px-3 py-2 text-[13px] text-destructive">
                <span className="min-w-0 flex-1">{error}</span>
                <button
                  type="button"
                  aria-label="Close message"
                  title="Close message"
                  onClick={closeError}
                  className="-my-0.5 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-control border-0 bg-transparent p-0 text-destructive hover:bg-surface"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {opened === null && error === null && <p className="text-muted-foreground">Choose a document in the tree to open it.</p>}
            {binary !== null && (
              <p className="text-muted-foreground">
                {binary.name} is not UTF-8 text ({binary.bytes.length} bytes), so it is not shown in the editor.{' '}
                <button type="button" onClick={() => download(binary.name, binary.bytes as BlobPart, 'application/octet-stream')} className="cursor-pointer border-0 bg-transparent p-0 text-primary underline">
                  Download it
                </button>
              </p>
            )}
          </div>
        )}
        {meta !== null && activeId !== null && (
          <MarkdownEditor
            ref={editor}
            tabId={activeId}
            text={text}
            raw={rawAll}
            tabIds={session.tabIds}
            docPath={meta.path}
            onOpenThread={(id, ordinal) => {
              const key = threadKey(id, ordinal);
              if (!listThreads(textRef.current).some((t) => t.key === key)) return;
              setDraft(null);
              openThread(key);
            }}
            onTable={setTableTarget}
            onContextMenu={(x, y) => setMenu({ x, y })}
            onChange={session.edited}
            onSelection={(sel, head) => {
              setSelection(sel);
              setCaret(head);
            }}
            onLink={setLink}
            activeThreadKey={activeThreadKey}
          />
        )}
        {meta !== null && touch && !rawAll && link !== null && <OpenLinkBar address={link} onOpen={() => void followLink(link)} />}
        {meta !== null && <RawSwitch raw={rawAll} onChange={session.setRaw} />}
      </div>
      {commentsOpen && meta !== null && (
        <CommentsSidebar
          // Mounted afresh for each document, so replies being written stay with their own document.
          key={activeId ?? ''}
          threads={threads}
          selectedKey={selectedKey}
          onOpen={(key) => {
            setDraft(null);
            openThread(key);
          }}
          onClose={() => setSelectedKey(null)}
          onDismiss={() => setCommentsOpen(false)}
          draft={draft === null ? null : { anchor: draft.anchor }}
          canAdd={liveSelection !== null || canAddAtCursor}
          onAdd={addComment}
          onCancelDraft={() => setDraft(null)}
          onSubmitDraft={submitDraft}
          onReply={reply}
          onSetStatus={setThread}
          onEdit={edit}
          self={username}
          onDelete={remove}
          place={openPlace}
          onStep={stepThread}
        />
      )}
      {menu !== null && (
        <EditorContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            // While the caret is in a link, the menu's first item opens it (REQ-07).
            ...(link !== null && !rawAll ? [{ label: 'Open link', onSelect: () => void followLink(link) }] : []),
            { label: 'Add Comment', onSelect: addComment, disabled: liveSelection === null && !canAddAtCursor },
            { label: 'Cut', onSelect: clipboardOp('cut'), disabled: selection === null, divider: true },
            { label: 'Copy', onSelect: clipboardOp('copy'), disabled: selection === null },
            { label: 'Paste', onSelect: clipboardOp('paste') },
            { label: 'Select All', onSelect: () => editor.current?.selectAll(), divider: true },
            { label: 'Bold', onSelect: () => editor.current?.format('bold'), divider: true },
            { label: 'Italic', onSelect: () => editor.current?.format('italic') },
          ]}
        />
      )}
      {liveSelection !== null && draft === null && (
        <button
          type="button"
          aria-label="Comment on selection"
          title="Add comment"
          // Keep the text selected while the button is pressed.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => startDraft(liveSelection)}
          style={{ position: 'fixed', left: liveSelection.x, top: liveSelection.y }}
          className="z-10 cursor-pointer rounded-control border border-solid border-border bg-background px-1 py-0.5 text-sm leading-none shadow-sm"
        >
          💬
        </button>
      )}
      {conflict !== null && <ConflictDialog name={conflict.name} deleted={conflict.deleted} onChoose={conflict.resolve} />}
      {asking !== null && <UnsavedChangesDialog name={asking.name} onChoose={asking.resolve} />}
      {reloadAsk !== null && <ReloadDialog name={reloadAsk.name} onCancel={() => reloadAsk.resolve(false)} onReload={() => reloadAsk.resolve(true)} />}
    </div>
  );
}

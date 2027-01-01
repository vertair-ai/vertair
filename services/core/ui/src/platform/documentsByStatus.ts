// The reader of the list "By status" (Documents by Status REQ-06, REQ-12, REQ-14): Core's read of every specification by its
// status, with the documents that wait for the person, under /api/documents/by-status.
import { useCallback, useEffect, useRef, useState } from 'react';
import { GateError, getJson } from './api';

/** The kind of an open item of "Needs your attention" (REQ-06, REQ-08). */
export type AttentionKind = 'approval' | 'review' | 'decision';

/** A document as the list gives it. `ref` opens it in the document view; `type` is null for a document without a type. */
export interface ListedDocument {
  id: string;
  ref: string;
  title: string;
  type: string | null;
}

/** One entry of "Needs your attention": the document with all its open items, approvals first, then reviews, then decisions. */
export interface AttentionEntry {
  document: ListedDocument;
  items: { id: string; kind: AttentionKind; name: string }[];
}

/** A specification in its status group. `prdTitle` is the governing PRD's title for a feature specification, else null. */
export interface StatusDocument extends ListedDocument {
  prdTitle: string | null;
}

/** The status of a group; null for the last group, "No status". */
export type GroupStatus = 'Draft' | 'WIP' | 'Ready for Audit' | 'Audited' | 'In Progress' | 'Delivered' | null;

/** One status group. Core gives all seven, in the order of PRD §7.10, an empty one with an empty list. */
export interface StatusGroup {
  status: GroupStatus;
  documents: StatusDocument[];
}

/** A part Core could not read (REQ-14). `project` is null for the documents outside every project's repository. */
export interface ListFailure {
  part: 'attention' | 'specifications';
  project: string | null;
  reason: string;
}

/** The whole answer of `GET /api/documents/by-status` (REQ-06). `attention` is null when it could not be read. */
export interface DocumentsByStatusList {
  attention: AttentionEntry[] | null;
  groups: StatusGroup[];
  failures: ListFailure[];
}

/** Reads the whole list once. A 401 rejects with a GateError, as every call does. */
export function readDocumentsByStatus(): Promise<DocumentsByStatusList> {
  return getJson<DocumentsByStatusList>('/api/documents/by-status');
}

/** What the reader gives the view: the last good answer or null, whether the latest read failed, and a new read. */
export interface DocumentsByStatusReader {
  list: DocumentsByStatusList | null;
  failed: boolean;
  reload: () => void;
}

/**
 * The list "By status" (REQ-12, REQ-14). It reads when `on` becomes true and when `reload` is called, never by itself. `list`
 * keeps the last good answer when a later read fails, and `failed` then says so. A gate (401, a refused session) goes the way
 * of the other readers: the page shows the gate, and `failed` stays as it was. Only the latest read may change the state.
 */
export function useDocumentsByStatus(on: boolean): DocumentsByStatusReader {
  const [list, setList] = useState<DocumentsByStatusList | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const mounted = useRef(true);

  const read = useCallback(() => {
    const mine = ++seq.current;
    const current = () => mounted.current && mine === seq.current;
    readDocumentsByStatus().then(
      (answer) => {
        if (!current()) return;
        setList(answer);
        setFailed(false);
      },
      (e: unknown) => {
        if (!current() || e instanceof GateError) return;
        setFailed(true);
      },
    );
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (on) read();
  }, [on, read]);

  return { list, failed, reload: read };
}

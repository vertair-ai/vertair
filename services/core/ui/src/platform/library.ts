// The document view's platform layer: Gonq's file and folder access, rewritten to call Core's library API.
import { ApiError, call, getJson, postJson, setCsrfToken } from './api';

/** GET /api/me: the person Core's session names. */
export interface Me {
  username: string;
}

/** One entry of a repository's tree in GET /api/documents. */
export type TreeEntry =
  | { name: string; type: 'directory'; children: TreeEntry[] }
  | {
      name: string;
      type: 'file';
      /** `git/<repo>/<path>`: the record path, which is also the document's ref. */
      ref: string;
      /** The artifact record's id; null for a file with no record. */
      id: string | null;
      /** Only on a registered document (REQ-05). */
      documentType?: string | null;
      status?: string | null;
      /** Only on a PRD or a Feature Specification (Shared Library REQ-05): the names of its projects, the first first. */
      projects?: string[];
      /** True when a specification of a shared PRD has no stored project that the PRD has. */
      projectMissing?: boolean;
    };

export interface RepoListing {
  repo: string;
  tree: TreeEntry[];
  /** Paths whose content in the working tree differs from main (REQ-05); always the length of `unmergedDocuments`. */
  unmerged?: number;
  /**
   * Each of those paths, sorted by path (Document UI Improvement REQ-19): `path` is `git/<repo>/<path>`. "added" is a path
   * that main does not have, "removed" one that the working tree does not have, and every other difference is "changed".
   * An older Core does not send it.
   */
  unmergedDocuments?: UnmergedDocument[];
}

/** One document that "Merge to main" will take (Document UI Improvement REQ-19). */
export interface UnmergedDocument {
  path: string;
  change: 'added' | 'changed' | 'removed';
}

export interface OtherArtifact {
  id: string;
  originalFilename: string;
  source: string;
}

export interface Listing {
  git: RepoListing[];
  artifacts: OtherArtifact[];
  /** True when more than one project is registered (Shared Library REQ-05); an older Core does not send it. */
  severalProjects?: boolean;
}

export interface StatusChange {
  previousStatus: string | null;
  newStatus: string | null;
  actor: string;
  changedAt: string;
}

/** One change of a document's stored projects (Shared Library REQ-05). */
export interface ProjectsChange {
  previous: string[];
  new: string[];
  actor: string;
  changedAt: string;
}

/** The content hint of the status read: null when there is nothing to show. */
export type ContentHint =
  | null
  | { available: true; suggestedStatus: string; message: string; reasons: Record<string, unknown>[] }
  | { available: false; reason: string };

/** The facts a person sets through the status write (Facts about a Document). */
export type DocumentFact = 'documentIdentifier' | 'targetVersion';

/** One change of a fact; an unset or empty value is null. */
export interface FactChange {
  fact: DocumentFact | string;
  previousValue: string | null;
  newValue: string | null;
  actor: string;
  changedAt: string;
}

/** The last approval a person gave. `changed` is true when it was given for other bytes than those on main; `workItem` is the request. */
export interface DocumentApproval {
  workItem: string;
  person: string;
  at: string;
  changed: boolean;
}

/** An open approval request (REQ-12). `assignee` is a username or null; `changed` is true when the saved file or main differs from the request. */
export interface OpenApproval {
  workItem: string;
  assignee: string | null;
  changed: boolean;
}

/** The PRD that governs the document. */
export interface GoverningPrdDocument {
  id: string;
  title: string;
}

export interface DocumentStatus {
  id: string;
  documentType: string | null;
  status: string | null;
  statusHistory: StatusChange[];
  contentHint?: ContentHint;
  // The keys below are optional because an older Core does not send them yet. An unset fact is null.
  documentIdentifier?: string | null;
  targetVersion?: string | null;
  factHistory?: FactChange[];
  /** Null when no person approved any version. */
  approval?: DocumentApproval | null;
  /** The open approval requests, the oldest first; can be empty. */
  openApprovals?: OpenApproval[];
  /** Null without a governing PRD. */
  governingPrdDocument?: GoverningPrdDocument | null;
  // The projects (Shared Library REQ-05), also optional for an older Core.
  /** True when more than one project is registered. */
  severalProjects?: boolean;
  /** The names of the document's projects, the first first; empty for a document that has none. */
  projects?: string[];
  /** True when a specification of a shared PRD has no stored project that the PRD has. */
  projectMissing?: boolean;
  /** What a person may choose: for a PRD the projects it can have, for a specification of a shared PRD the PRD's projects in
   * their order. Null means that nobody can change the value. */
  projectChoices?: string[] | null;
  projectsHistory?: ProjectsChange[];
}

/** The facts `setFacts` writes. A key left out stays as it is; null or an empty text clears the fact. */
export interface FactsWrite {
  documentIdentifier?: string | null;
  targetVersion?: string | null;
}

/** A document's bytes and the ETag a save must send back in If-Match. */
export interface ReadDocument {
  bytes: Uint8Array;
  etag: string;
}

/** A save found the document changed since it was read; `etag` is the present one (REQ-13). */
export class SaveConflictError extends Error {
  constructor(
    public etag: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'SaveConflictError';
  }
}

export type MergeResult =
  | { ok: true; result: 'merged' | 'nothing to merge'; commit?: string }
  | { ok: false; error: string; paths: string[] };

/** The statuses Core lets a person set (`SETTABLE_BY_CALLER`, REQ-10). */
export const PERSON_STATUSES = ['Draft', 'WIP', 'Ready for Audit'] as const;

/** The name of the document type of a PRD, as Core sends it. */
export const PRD_TYPE = 'Major-version PRD';

/** The words that stand where a missing project's name would be (Shared Library REQ-05). */
export const PROJECT_MISSING = 'project missing';

/** The ladder, in its order (`STATUS_VALUES`, REQ-06). */
export const LADDER = ['Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered'] as const;

const documentPath = (ref: string) => `/api/documents/${ref.split('/').map(encodeURIComponent).join('/')}`;

/** Reads the session's person and keeps its CSRF token for the calls that change something. */
export async function readMe(): Promise<Me> {
  const body = await getJson<{ username: string; csrfToken: string }>('/api/me');
  setCsrfToken(body.csrfToken);
  return { username: body.username };
}

export function readListing(): Promise<Listing> {
  return getJson<Listing>('/api/documents');
}

export async function readDocument(ref: string): Promise<ReadDocument> {
  const response = await call(documentPath(ref));
  return { bytes: new Uint8Array(await response.arrayBuffer()), etag: response.headers.get('ETag') ?? '' };
}

/** Saves `text` over the version whose ETag is `etag`; resolves the new ETag. */
export async function saveDocument(ref: string, text: string, etag: string): Promise<string> {
  const response = await call(
    documentPath(ref),
    { method: 'PUT', headers: { 'If-Match': etag, 'Content-Type': 'application/octet-stream' }, body: new TextEncoder().encode(text) },
    [409],
  );
  const body = (await response.json()) as { etag?: string; error?: string };
  if (response.status === 409) throw new SaveConflictError(typeof body.etag === 'string' ? body.etag : null, body.error ?? 'The document changed.');
  return body.etag ?? response.headers.get('ETag') ?? '';
}

export function readStatus(id: string): Promise<DocumentStatus> {
  return getJson<DocumentStatus>(`/api/documents/${encodeURIComponent(id)}/status`);
}

/**
 * Sets a status, the projects or both as the session's person, and resolves the whole status answer; rejects with Core's
 * refusal (ApiError, whose message is Core's text) when Core refuses, such as a 409 `PROJECT_IN_USE`. A status left undefined
 * is not sent, which Core allows when `projects` is given (Shared Library REQ-05).
 */
export function setStatus(id: string, status: string | undefined, projects?: readonly string[]): Promise<DocumentStatus> {
  const body: { status?: string; projects?: string[] } = {};
  if (status !== undefined) body.status = status;
  if (projects !== undefined) body.projects = [...projects];
  return postJson<DocumentStatus>(`/api/documents/${encodeURIComponent(id)}/status`, body);
}

/**
 * Sets a document's facts as the session's person. Sends only the keys given, an empty text as null, and resolves the whole
 * status answer; rejects with Core's refusal (ApiError, whose message is Core's text) when Core refuses, such as a 409
 * `DOCUMENT_ID_IN_USE`.
 */
export function setFacts(id: string, facts: FactsWrite): Promise<DocumentStatus> {
  const body: Record<string, string | null> = {};
  for (const key of ['documentIdentifier', 'targetVersion'] as const) {
    if (!(key in facts) || facts[key] === undefined) continue;
    const value = facts[key];
    body[key] = value === null || value === '' ? null : value;
  }
  return postJson<DocumentStatus>(`/api/documents/${encodeURIComponent(id)}/status`, body);
}

/** Merge to main for one repository. A 409 is a refusal the view shows, with its paths when it has them. */
export async function mergeToMain(repo: string): Promise<MergeResult> {
  const response = await call(
    '/api/merge',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo }) },
    [409],
  );
  const body = (await response.json()) as { result?: string; commit?: string; error?: string; paths?: unknown };
  if (response.status === 409) {
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === 'string') : [];
    return { ok: false, error: body.error ?? 'The merge was refused.', paths };
  }
  return { ok: true, result: body.result === 'merged' ? 'merged' : 'nothing to merge', commit: body.commit };
}

/** The words of any refusal, for a view to show. */
export function refusalText(e: unknown): string {
  if (e instanceof ApiError || e instanceof Error) return e.message;
  return String(e);
}

// A person's request for a new PRD (New PRD REQ-01 to REQ-03, and REQ-06 of the shared library): the projects a request may
// name, the folder proposed for one, and the request itself, which can name several projects.
import { getJson, postJson } from './api';

/** Why Core would refuse a request for a project, in the form of a refusal: a fixed code and a sentence for the person. */
export interface PrdRequestReason {
  error: string;
  message: string;
}

/** One project as GET /api/prd-requests/projects gives it. */
export interface PrdRequestProject {
  project: string;
  /** The proposed parent folder, `<repository>/<path>`; null for a project that is not connected to a library. */
  folder: string | null;
  /** The library repository the project is connected to; null when it is not connected to a library. */
  repository: string | null;
  /** Why a request for this project would be refused, or null when it would not. */
  reason: PrdRequestReason | null;
}

/** What a request sends: the id the form chose, and the four fields as they were written. */
export interface PrdRequest {
  id: string;
  /** The projects in their order, the first one first. Their list and its order are part of the request's content. */
  projects: string[];
  title: string;
  folder: string;
  brief: string;
}

/** What Core answers to an accepted request, new (201) or repeated (200). */
export interface PrdRequestAnswer {
  stepItem: string;
  draftingTask: string;
}

/** Reads every project a person may name, with its proposed parent folder and the reason a request would be refused. */
export function readPrdRequestProjects(): Promise<PrdRequestProject[]> {
  return getJson<PrdRequestProject[]>('/api/prd-requests/projects');
}

/** Sends a request. The same id with the same values answers the same items, so a request sent again creates nothing new. */
export function requestPrd(request: PrdRequest): Promise<PrdRequestAnswer> {
  return postJson<PrdRequestAnswer>('/api/prd-requests', request);
}

/**
 * The title as a folder name: lower case, every run of characters other than `a` to `z` and `0` to `9` as one hyphen,
 * and no hyphen at either end. A title with nothing of those characters gives the empty string.
 */
export function slugOf(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The folder the form proposes: the parent folder, a slash and the title's slug, or the parent folder alone when the slug is empty. */
export function proposedFolder(parent: string, title: string): string {
  const slug = slugOf(title);
  return slug === '' ? parent : `${parent}/${slug}`;
}

/**
 * A new random UUID (version 4). `crypto.randomUUID` exists only in a secure context, and Core may be served without one,
 * so the bytes come from `getRandomValues`, which every browser has.
 */
export function newRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

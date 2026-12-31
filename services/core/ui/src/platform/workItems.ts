// The overview's and the task view's one read: GET /api/work-items (UI Core Views REQ-04).
import { call, getJson, postJson } from './api';
import type { NewStory } from './newWorkItem';

/** A work item as GET /api/work-items returns it (the fields the views use). */
export interface WorkItem {
  id: string;
  type: string;
  display_name: string;
  status: string;
  assignee_agent_id: string | null;
  assignee_user: string | null;
  priority: number;
  project: string;
  /** The specification and PRD that govern the item (Work Item Modal REQ-06); each is null or the document's id and label. */
  feature?: GoverningDocument | null;
  prd?: GoverningDocument | null;
  /**
   * The parked marker (Verdict Check and Rework REQ-09): null, or why the platform stopped working on the item until a person
   * acts. Core older than this release gives no field, which counts as null; `parkedOf` reads it that way.
   */
  parked?: Parked | null;
}

/** The causes this version knows. Core may send another; the UI then still shows its reason and offers Resume. */
export type ParkedCause = 'rework-exhausted' | 'no-verdict' | 'unreported-pull-request' | 'story-check';

/** The parked marker as the work-item reads give it. */
export interface Parked {
  cause: ParkedCause | (string & {});
  reason: string;
  parkedAt: string;
  /** The verification item, or null when there is none. */
  verification: { id: string; name: string } | null;
  /** The pull request's address, or null. */
  pullRequest: string | null;
}

/** The item's marker, null when it has none or when Core gives no `parked` field. */
export function parkedOf(item: WorkItem): Parked | null {
  return item.parked ?? null;
}

/** A governing document as the work-item reads name it: the artifact's id and its label. */
export interface GoverningDocument {
  id: string;
  name: string;
}

export interface WorkItemQuery {
  project?: string;
  type?: string;
  /** Only the value `me`: the session's person's items. */
  assignee?: 'me';
}

/** Reads the work items matching every parameter given; no parameter reads them all. */
export function readWorkItems(query: WorkItemQuery = {}): Promise<WorkItem[]> {
  const params = new URLSearchParams();
  if (query.project !== undefined) params.set('project', query.project);
  if (query.type !== undefined) params.set('type', query.type);
  if (query.assignee !== undefined) params.set('assignee', query.assignee);
  const search = params.toString();
  return getJson<WorkItem[]>(`/api/work-items${search === '' ? '' : `?${search}`}`);
}

/** A comment as `serialize_comment` gives it (Work Item Modal REQ-03). */
export interface WorkItemComment {
  id: string;
  work_item_id: string;
  author: string;
  body: string;
  reference_file: string | null;
  reference_function: string | null;
  source_message_id: string | null;
  /** The username that passed on an answer given in chat (Decision Card REQ-10), or null. */
  relayed_by: string | null;
  created_at: string;
}

/** One token total as Core gives it (Build Cost Telemetry): five whole numbers. */
export interface TokenTotal {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** How many steps did not report their counts. */
  unknownSteps: number;
}

/** The item's token totals (Build Cost Telemetry REQ-04). `sessions` is a list that the UI does not show. */
export interface WorkItemTokens {
  sessions: unknown[];
  item: TokenTotal;
  /** The total with the subtasks for a story, null for any other item. */
  story: TokenTotal | null;
}

/** One work item as GET /api/work-items/<id> returns it (Work Item Modal REQ-03). */
export interface WorkItemDetail extends WorkItem {
  /** Null when the item was written with none. */
  description: string | null;
  comments: WorkItemComment[];
  /** `open` or `closed` for a decision, null for any other item. */
  decision: 'open' | 'closed' | null;
  /** Whether a comment is accepted (REQ-05); false for an open decision and for a closed one whose record task is still proposed. */
  commentable: boolean;
  /**
   * The review of a requested PRD (New PRD REQ-05): set for a review task, null for any other item. Core older than this
   * release gives no field, which counts as null.
   */
  prdReview?: PrdReview | null;
  /**
   * The approval of one version of one document (Decision and Approval Types REQ-11): set for an approval, null for any other
   * item. Core older than this release gives no field, which counts as null.
   */
  approval?: Approval | null;
  /** The item's token totals (Build Cost Telemetry REQ-04). Core older than this release gives no field, and the modal then shows no line. */
  tokens?: WorkItemTokens;
  /**
   * The text of the item's last change, as Core gives it. A change request sends it back as it is, to the last digit
   * (Act on a Work Item REQ-04): a JavaScript `Date` loses digits, and Core then answers `ITEM_CHANGED`.
   */
  updated_at: string;
  /** The story's fields (Act REQ-01), or null for an item that is not a story or a story written without them. */
  storyDetail: StoryDetail | null;
  /**
   * The paths and the services the item declares it will change (Complete and File a Work Item REQ-06). Null when none were
   * declared; Core older than this release gives no field. Both count as an empty list.
   */
  writes_files?: string[] | null;
  writes_services?: string[] | null;
  /** Every link of the item in both directions; a link whose other end is deleted is left out. */
  links: WorkItemLink[];
  /** Every history row of the item, oldest first. */
  history: WorkItemHistoryRow[];
  /** What a person may choose for the item (Act REQ-02), or null for an open decision. */
  choices: WorkItemChoices | null;
}

/** The story's fields as `serialize_story_detail` gives them; each text can be empty. */
export interface StoryDetail {
  work_item_id: string;
  behavior: string;
  acceptance_criteria: string;
  constraints: string;
  edge_cases: string;
  out_of_scope: string;
  value_hypothesis: string;
  test_measurement: string;
}

/** One link of the item. `direction` is `from` when this item is at the link's `from` end, else `to`. */
export interface WorkItemLink {
  id: string;
  linkType: string;
  direction: 'from' | 'to';
  /** The item at the other end. */
  item: { id: string; display_name: string; status: string };
}

/**
 * One history row as `serialize_history` gives it; each value can be null. The row for a link is on the `to` item only,
 * with the value `<type>:<from id>`.
 */
export interface WorkItemHistoryRow {
  id: string;
  work_item_id: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  actor: string | null;
  occurred_at: string;
}

/**
 * The lists Core offers for the item (Act REQ-02); the interface holds no copy of any of them. A release has no status, and
 * the present status can be missing from `statuses`.
 */
export interface WorkItemChoices {
  statuses: string[];
  agents: string[];
  people: string[];
  linkTypes: string[];
}

/**
 * What a change request sends (Act REQ-03): `updatedAt` as the read gave it, and only the fields the person changed. An
 * absent key leaves its field, and null clears an assignee.
 */
export interface WorkItemChange {
  updatedAt: string;
  status?: string;
  assigneeAgentId?: string | null;
  assigneeUser?: string | null;
  /**
   * The story fields to change (Complete and File a Work Item REQ-01), in the request's keys; for a story only. An empty
   * text blanks its field.
   */
  story?: Partial<NewStory>;
  /** The declared paths and services: entries that are not blank. An empty list clears the field. */
  writesFiles?: string[];
  writesServices?: string[];
  /** The story's feature (Features View REQ-01): a Feature Specification's id, or null to remove the link; for a story only. */
  feature?: string | null;
}

/** A new link (Act REQ-06): its type, this item's end of it, and the other item's id. */
export interface WorkItemLinkWrite {
  linkType: string;
  direction: 'from' | 'to';
  item: string;
}

/** What Core says of a review task's draft (New PRD REQ-05). */
export interface PrdReview {
  /** `status` is the baseline of the drafting task's own status, so the panel chooses what it says by it. */
  draftingTask: { id: string; name: string; status: string };
  /** The drafting task's newest comment, or null when it has none. */
  lastComment: { author: string; body: string; createdAt: string } | null;
  /** Each document linked to the step item. `status` is null for a document that has none. */
  documents: { id: string; title: string; path: string; status: string | null }[];
  /** Whether the reader is the task's assignee, the task is open, and the draft is not running. */
  mayAct: boolean;
  /**
   * The request of a feature draft (Reshape Features REQ-07): null for the review of a PRD draft. Core older than this release
   * gives no field, which counts as null.
   */
  reshape?: ReshapeReview | null;
}

/** What Core says of a merge in its review (Reshape Features REQ-07). Paths are as the library shows them. */
export interface ReshapeReview {
  action: 'merge';
  /** Each feature of the request, in its order. `document` is null for a feature without a document. */
  features: { key: string; name: string; document: { id: string; path: string } | null }[];
  /** Each old specification without numbered requirements, which Core did not compare. `id` is null when Core knows none. */
  unnumbered: { id: string | null; path: string }[];
  /** Each old requirement that the draft leaves out: the specification's path, the number (`REQ-03`), the reason and the passage. */
  leftOut: { specification: string; requirement: string; reason: string; passage: string | null }[];
  /** True when the reader may act and Core's checks of the acceptance find no refusal. */
  mayAccept: boolean;
  /** The sentence of the first refusal for a draft that is `done`, or null. */
  problem: string | null;
}

/** The state of an approval (Decision and Approval Types REQ-11). */
export type ApprovalState = 'open' | 'changed' | 'approved' | 'sent-back' | 'closed';

/** What Core says of an approval (Decision and Approval Types REQ-11), word for word. */
export interface Approval {
  /** The artifact id, and the path at the request. */
  document: { id: string; path: string };
  /** Whether the document's file exists now. */
  documentExists: boolean;
  version: { commit: string; sha256: string };
  allows: string;
  doesNotAllow: string;
  requestedBy: string;
  requestedAt: string;
  state: ApprovalState;
  /** True only when the state is `open` and the caller is the assignee. */
  mayApprove: boolean;
  /** True only when the state is `open` or `changed` and the caller is the assignee. */
  maySendBack: boolean;
  answeredBy: string | null;
  answeredAt: string | null;
  sentence: string | null;
}

/** What the assignee answers to an approval (Decision and Approval Types REQ-08). */
export type ApprovalAction = { action: 'approve' } | { action: 'send-back'; text: string };

/**
 * Approves or sends back an approval: `POST /api/work-items/<id>/approval`. Resolves the item as `GET /api/work-items/<id>` gives
 * it. A refusal rejects with an ApiError whose message is Core's sentence.
 */
export function answerApproval(id: string, body: ApprovalAction): Promise<WorkItemDetail> {
  return postJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}/approval`, body);
}

/** What a person does with a review task (New PRD REQ-06; `accept` for a feature draft, Reshape Features REQ-07). */
export type ReviewAction = { action: 'finish' } | { action: 'send-back'; text: string } | { action: 'accept' };

/**
 * Finishes a review, sends the draft back or accepts a feature draft: `POST /api/work-items/<id>/review`. Resolves the review task as
 * `GET /api/work-items/<id>` gives it. A refusal rejects with an ApiError whose message is Core's reason.
 */
export function reviewWorkItem(id: string, body: ReviewAction): Promise<WorkItemDetail> {
  return postJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}/review`, body);
}

/** Reads one work item. A 404 (an unknown or a malformed id) rejects with an ApiError of status 404. */
export function readWorkItem(id: string): Promise<WorkItemDetail> {
  return getJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}`);
}

/**
 * Changes the status and the assignees: `POST /api/work-items/<id>/change`. Resolves the item as `GET /api/work-items/<id>`
 * gives it. A refusal rejects with an ApiError whose `body.error` is Core's code (`ITEM_CHANGED` for an older `updatedAt`).
 */
export function changeWorkItem(id: string, change: WorkItemChange): Promise<WorkItemDetail> {
  return postJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}/change`, change);
}

/** Adds a link: `POST /api/work-items/<id>/links`. Resolves the item as its read gives it; adding a link leaves `updated_at`. */
export function addWorkItemLink(id: string, link: WorkItemLinkWrite): Promise<WorkItemDetail> {
  return postJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}/links`, link);
}

/** Removes a link: `DELETE /api/work-items/<id>/links/<link id>`. Resolves the item as its read gives it. */
export async function removeWorkItemLink(id: string, linkId: string): Promise<WorkItemDetail> {
  const response = await call(`/api/work-items/${encodeURIComponent(id)}/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' });
  return (await response.json()) as WorkItemDetail;
}

/** Writes one comment under the session's username (REQ-05); resolves the stored comment. */
export function postComment(id: string, body: string): Promise<WorkItemComment> {
  return postJson<WorkItemComment>(`/api/work-items/${encodeURIComponent(id)}/comments`, { body });
}

/**
 * Resumes a parked item (REQ-10): `POST /api/work-items/<id>/resume` with an empty body. Resolves the item as
 * `GET /api/work-items` gives it, its marker cleared. A 409 rejects with an ApiError whose message is Core's reason.
 */
export async function resumeWorkItem(id: string): Promise<WorkItem> {
  const response = await call(`/api/work-items/${encodeURIComponent(id)}/resume`, { method: 'POST' });
  return (await response.json()) as WorkItem;
}

/** The page's event for a work item that a control in the page changed, so that a view showing it shows it changed. */
const CHANGED = 'vertair:work-item-changed';

/** Tells the page that `item` changed, as `GET /api/work-items` now gives it. */
export function announceWorkItem(item: WorkItem): void {
  window.dispatchEvent(new CustomEvent<WorkItem>(CHANGED, { detail: item }));
}

/** Calls `listener` with each item announced; returns the unsubscribe. */
export function onWorkItemChanged(listener: (item: WorkItem) => void): () => void {
  const handler = (e: Event) => listener((e as CustomEvent<WorkItem>).detail);
  window.addEventListener(CHANGED, handler);
  return () => window.removeEventListener(CHANGED, handler);
}

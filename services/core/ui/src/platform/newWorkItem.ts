// A person's new work item (Write a Story REQ-01 to REQ-03 for Core's side, REQ-04 to REQ-07 for the form): what the form
// offers, the request it sends, and the two calls to GET and POST /api/work-items/new.
import { getJson, postJson } from './api';
import type { WorkItemDetail } from './workItems';

/** Why Core would refuse every item in a project, in the form of a refusal: a fixed code and a sentence for the person. */
export interface NewWorkItemReason {
  error: string;
  message: string;
}

/** One project as GET /api/work-items/new gives it. */
export interface NewWorkItemProject {
  project: string;
  /** The statuses a new item may start at; Core leaves out every status that stands for `done`. */
  statuses: string[];
  agents: string[];
  people: string[];
  /** Why Core would refuse every item in this project, or null when it would not. */
  reason: NewWorkItemReason | null;
}

/** What GET /api/work-items/new answers. It has no `linkTypes`. */
export interface NewWorkItemOffer {
  /** `story`, `task` and `bug`, in this order. The form offers what Core sends. */
  types: string[];
  projects: NewWorkItemProject[];
}

/** The five story fields, in the request's keys. The read's `storyDetail` names three of them differently. */
export interface NewStory {
  behavior: string;
  acceptanceCriteria: string;
  constraints: string;
  edgeCases: string;
  outOfScope: string;
}

/**
 * What the create request sends. Null is allowed for the two assignees only; every other empty key is left out, `story`
 * for a task included, and Core refuses an empty entry of a list.
 */
export interface NewWorkItemRequest {
  id: string;
  project: string;
  type: string;
  status: string;
  name: string;
  description?: string;
  story?: NewStory;
  assigneeAgentId?: string | null;
  assigneeUser?: string | null;
  /** 1 to 4; absent is 0, "None", which sorts last. */
  priority?: number;
  writesFiles?: string[];
  writesServices?: string[];
  /** The story's feature (Features View REQ-03): a Feature Specification's id; absent for "No feature" and for any other type. */
  feature?: string;
}

/** Reads the types and, for each configured project, its statuses, agents, people and the reason Core would refuse it. */
export function readNewWorkItemOffer(): Promise<NewWorkItemOffer> {
  return getJson<NewWorkItemOffer>('/api/work-items/new');
}

/**
 * Creates the item. Core answers 201 with the new item, or 200 with the same item for a repeat of the same request, so a
 * request sent again after a lost answer creates nothing new.
 */
export function createWorkItem(request: NewWorkItemRequest): Promise<WorkItemDetail> {
  return postJson<WorkItemDetail>('/api/work-items/new', request);
}

/** The five story fields: the request's key and the form's label (Write a Story REQ-04). The item's editor uses them too. */
export const STORY_FIELDS: { key: keyof NewStory; label: string }[] = [
  { key: 'behavior', label: 'Behavior' },
  { key: 'acceptanceCriteria', label: 'Acceptance Criteria' },
  { key: 'constraints', label: 'Constraints' },
  { key: 'edgeCases', label: 'Edge Cases' },
  { key: 'outOfScope', label: 'Out of Scope' },
];

/** The label and the hint of the declared files, shared by the form and the item's editor. */
export const FILES_LABEL = 'Files it will change';
export const FILES_TEXT =
  'Paths from the root of the repository. An agent that writes code can work beside others only when their paths do not overlap. If you leave this empty, no other agent that writes code works in the project at the same time.';

/** The label and the hint of the declared services, shared by the form and the item's editor. */
export const SERVICES_LABEL = 'Services it will change';
export const SERVICES_TEXT = 'Names of services that this work changes. Two items that name the same service do not run at the same time.';

/** The entries of a text area that holds one on each line: each line trimmed, and blank lines dropped. */
export function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

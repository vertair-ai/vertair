// The Features view's platform layer (Features View REQ-08's list, REQ-11): Core's read of a project's features under /api/.
import { getJson, postJson } from './api';
import type { TokenTotal } from './workItems';

/** A feature's group (REQ-09). */
export type FeatureState = 'planned' | 'in-progress' | 'delivered';

/** A PRD of the project's library repository, as `GET /api/features` gives it. */
export interface FeaturePrd {
  id: string;
  /** The label that the item's read uses. */
  name: string;
  /** The document's first `#` heading, or its `name` when it has none. */
  title: string;
}

/** The release that a feature shipped in (REQ-10). */
export interface FeatureShippedIn {
  version: string;
  releaseId: string;
  /** Whether this install runs that release; null when Core does not know its own version. */
  runsHere: boolean | null;
}

/** One feature: a Feature Specification, or a planned row of a capability table without a document. */
export interface Feature {
  key: string;
  name: string;
  /** Null for a planned row. */
  document: { id: string; name: string } | null;
  /** The id of the governing PRD, or null. */
  prd: string | null;
  /** Null for a feature in no group (REQ-09). */
  state: FeatureState | null;
  stories: { done: number; total: number };
  needsAttention: boolean;
  shippedIn: FeatureShippedIn | null;
  replaced: boolean;
}

/** A PRD whose capability table cannot be read. */
export interface UnreadableTable {
  prd: string;
  reason: string;
}

/** The whole answer of `GET /api/features` (REQ-08). */
export interface Features {
  projects: string[];
  /** Null when no project has a library repository. */
  project: string | null;
  prds: FeaturePrd[];
  features: Feature[];
  unreadable: UnreadableTable[];
  storiesWithoutFeature: number;
}

/** The features of `project`, or of the first project when none is named. */
export function readFeatures(project?: string): Promise<Features> {
  return getJson<Features>(`/api/features${project === undefined ? '' : `?project=${encodeURIComponent(project)}`}`);
}

/** A cause of "Needs attention" (REQ-08, REQ-10), with the item that it names. */
export interface FeatureCause {
  kind: 'open-decision' | 'blocked' | 'failed-check';
  item: { id: string; name: string };
}

/** A linked story in the task report (REQ-08's `storyList`). */
export interface FeatureStory {
  id: string;
  name: string;
  status: string;
  subtasks: { id: string; name: string; status: string }[];
  /** Each open decision of the story. */
  decisions: { id: string; name: string }[];
  /** Each pull request of the story and its subtasks, each address once. */
  pullRequests: { url: string }[];
  /** The story's last check, or null. */
  check: { id: string; verdict: string } | null;
}

/** Another feature that a supersession link names. */
export interface FeatureRef {
  key: string;
  name: string;
}

/** The answer of `GET /api/features/<key>` (REQ-08): the feature of the list, and what the single read adds. */
export interface FeatureDetail extends Feature {
  /** The sentence of REQ-09. */
  stateReason: string;
  causes: FeatureCause[];
  storyList: FeatureStory[];
  /** The total of REQ-13, or null for a feature without a document. */
  tokens: TokenTotal | null;
  replaces: FeatureRef[];
  replacedBy: FeatureRef[];
  /** Whether this reader can start the feature, and what the start would use (Reshape Features REQ-14). */
  start: FeatureStart;
}

/** A build brief, as `start` names it. */
export interface FeatureBrief {
  id: string;
  name: string;
}

/** The part `start` of `GET /api/features/<key>` (Reshape Features REQ-14), as Core's `feature_start.start_of` and `for_reader` give it. */
export interface FeatureStart {
  /** True when this reader can start the feature now. */
  offered: boolean;
  /** Why the feature cannot be started, or null when it is offered. */
  missing: string | null;
  /** The briefs that `missing` is about: the briefs not yet approved, or the approved ones when there is more than one. */
  links: FeatureBrief[];
  /** The one approved brief that covers the feature, or null. */
  brief: FeatureBrief | null;
  /** The text of the brief's approval, or null. */
  approval: string | null;
  /** Each feature that the brief covers and that is not replaced, in the order of the brief. */
  covers: FeatureRef[];
  /** The id of the story-writing task of this feature, or null. */
  task: string | null;
}

/** One feature by its key; a key that names no feature answers 404. */
export function readFeature(key: string): Promise<FeatureDetail> {
  return getJson<FeatureDetail>(`/api/features/${encodeURIComponent(key)}`);
}

/** What a person asks for (Reshape Features REQ-01): one new feature from several. A merge is the only action. */
export type ReshapeAction = 'merge';

/** The body of `POST /api/feature-requests` (Reshape Features REQ-01), with exactly these keys. */
export interface ReshapeRequest {
  /** A UUID that the interface makes. It becomes the id of the drafting task. */
  id: string;
  /** The name of a project. */
  project: string;
  action: ReshapeAction;
  /** The keys of the features: two or more different keys. */
  features: string[];
  /** What the person wants. It may be empty. */
  text: string;
}

/** What Core answers to an accepted request, new (201) or repeated (200), as a PRD request answers. */
export interface ReshapeAnswer {
  stepItem: string;
  draftingTask: string;
}

/** Sends a request for a merge. The same id with the same values answers the same items, so a request sent again creates nothing new. */
export function requestReshape(body: ReshapeRequest): Promise<ReshapeAnswer> {
  return postJson<ReshapeAnswer>('/api/feature-requests', body);
}

/** What Core answers to a start, new (201) or repeated (200): the story-writing task. */
export interface FeatureStartAnswer {
  task: string;
}

/**
 * Starts a feature (Reshape Features REQ-15): `POST /api/features/<key>/start` with exactly `{"brief": "<id>"}`. The same
 * brief answers the same task, so a start sent again creates nothing new; a brief that is no longer the right one is refused.
 */
export function startFeature(key: string, brief: string): Promise<FeatureStartAnswer> {
  return postJson<FeatureStartAnswer>(`/api/features/${encodeURIComponent(key)}/start`, { brief });
}

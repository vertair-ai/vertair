// The Features view's platform layer (Features View REQ-08's list, REQ-11): Core's read of a project's features under /api/.
// Every project shares the install's one library: Core gives the PRDs and specifications that belong to the chosen project
// (Shared Library REQ-12), and a shared PRD stands in the list of each of its projects.
import { getJson, postJson } from './api';
import type { TokenTotal } from './workItems';

/** A feature's group (REQ-09). */
export type FeatureState = 'planned' | 'in-progress' | 'delivered';

/** A PRD that belongs to the chosen project, as `GET /api/features` gives it. A shared PRD comes in the answer of each of its projects. */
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
  /** Every project connected to the library, sorted by name. */
  projects: string[];
  /** The project of this answer: the one of the address, else the one that Core chooses. Null when no project is connected to the library. */
  project: string | null;
  prds: FeaturePrd[];
  features: Feature[];
  unreadable: UnreadableTable[];
  storiesWithoutFeature: number;
}

/** The features of `project`, or of the project that Core chooses when none is named; the answer's `project` names it. */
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
  /** The build briefs that cover this feature, by their names (Reshape Features REQ-14). The start is on the page of a brief. */
  briefs: FeatureBrief[];
}

/** A build brief that covers a feature: the id of its document and its name. */
export interface FeatureBrief {
  id: string;
  name: string;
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

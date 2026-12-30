// The Features view's platform layer (Features View REQ-08's list, REQ-11): Core's read of a project's features under /api/.
import { getJson } from './api';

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

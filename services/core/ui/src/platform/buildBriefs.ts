// The start of a build from its build brief (Reshape Features REQ-14, REQ-15): Core's read and start under /api/build-briefs/.
import { getJson, postJson } from './api';
import type { FeatureState } from './features';

/** A feature that the brief covers, as `covers` of the read names it. */
export interface CoveredFeature {
  key: string;
  name: string;
  /** The feature's group, or null for a feature in no group. */
  state: FeatureState | null;
  /** The stored status of its specification, or null. */
  status: string | null;
}

/** The answer of `GET /api/build-briefs/<id>/start` (REQ-14), as Core's `feature_start.start_of` and `for_reader` give it. */
export interface BuildStart {
  /** True when this reader can start the build now. */
  offered: boolean;
  /** Why the build cannot be started, or null when it is offered. */
  missing: string | null;
  /** The text of the brief's approval, or null. */
  approval: string | null;
  /** Each feature that the brief covers, in the order of the brief. */
  covers: CoveredFeature[];
  /** The id of the story-writing task of this brief, or null. */
  task: string | null;
}

/** What Core answers to a start, new (201) or repeated (200): the story-writing task. */
export interface BuildStartAnswer {
  task: string;
}

const address = (id: string) => `/api/build-briefs/${encodeURIComponent(id)}/start`;

/** The read of the start of build brief `id`; an id that names no build brief answers 404. */
export function readBuildStart(id: string): Promise<BuildStart> {
  return getJson<BuildStart>(address(id));
}

/**
 * Starts the build of brief `id` (REQ-15): `POST /api/build-briefs/<id>/start` with exactly `{"features": [<key>, …]}`, the keys
 * that the person saw. The same brief answers the same task, so a start sent again creates nothing new; keys that are no longer
 * those of `covers` are refused with `BRIEF_CHANGED`.
 */
export function startBuild(id: string, features: string[]): Promise<BuildStartAnswer> {
  return postJson<BuildStartAnswer>(address(id), { features });
}

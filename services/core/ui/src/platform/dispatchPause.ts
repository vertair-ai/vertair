// The overview's read of a project's dispatch pause: GET /api/projects/<project>/dispatch-pause
// (Quota-Aware Dispatch REQ-07, the overview; the route is Core's, from track C2).
import { getJson } from './api';

/** The present pause: when it started and when the usage limit resets, each as the route gave it. */
export interface DispatchPause {
  startedAt: string;
  resetAt: string;
}

/** The route's answer: the present pause, or null when there is none, and the number of the project's held items. */
export interface DispatchPauseState {
  pause: DispatchPause | null;
  held: number;
}

/** Reads the project's pause. An answer whose `pause` is neither null nor an object, or whose `held` is not a count, rejects. */
export async function readDispatchPause(project: string): Promise<DispatchPauseState> {
  const body = await getJson<{ pause?: unknown; held?: unknown }>(`/api/projects/${encodeURIComponent(project)}/dispatch-pause`);
  if (body === null || typeof body !== 'object') throw new Error('Core answered the dispatch pause read without an answer.');
  const { pause, held } = body;
  if (typeof held !== 'number' || !Number.isInteger(held) || held < 0) throw new Error('Core answered the dispatch pause read without a held count.');
  if (pause === null) return { pause: null, held };
  if (pause === undefined || typeof pause !== 'object' || Array.isArray(pause)) throw new Error('Core answered the dispatch pause read without a pause or null.');
  const p = pause as Record<string, unknown>;
  return { pause: { startedAt: typeof p.startedAt === 'string' ? p.startedAt : '', resetAt: typeof p.resetAt === 'string' ? p.resetAt : '' }, held };
}

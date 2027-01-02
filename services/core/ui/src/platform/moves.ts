// The read of every move a work item can make (work-item paths REQ-12): Core's `GET /api/work-item-moves`, built by
// `services/core/workitems/move_paths.py` and served by `services/core/library/moves.py`.
import { getJson } from './api';

/** A kind of work item and the words for its items. */
export interface MoveKind {
  id: string;
  name: string;
}

/** One row of the table of moves. `from` and `to` are texts for a person. */
export interface MoveRow {
  id: string;
  kinds: string[];
  from: string;
  to: string;
  maker: string;
  sentence: string;
  /** One key per kind of the row; the sentences of what else is checked, empty when nothing is. */
  conditions: Record<string, string[]>;
  full_sentence: string;
}

/** Where items of some kinds start. */
export interface MoveStart {
  kinds: string[];
  sentence: string;
}

/** A move as a path shows it: `from` and `to` are statuses, or "any status" and "any open status". */
export interface PathMove {
  id: string;
  from: string;
  to: string;
}

/**
 * A place on a path where a person accepts or refuses a result (R19 to R22). It names only the move that passes it and
 * the move that fails it; their sentences are those of the rows with the same ids in `moves`. When a failure ends the
 * item, `ends_at` is the end status and `returns_to` the status at which the new item starts.
 */
export interface StatusGate {
  decides: string;
  pass: PathMove;
  fail: PathMove;
  returns_to: string;
  ends_at: string | null;
  /** Where a failure leads, in words, such as "Returns to in-progress." */
  words: string;
}

export interface StatusStep {
  type: 'status';
  statuses: string[];
  waits_for_person: boolean;
  /** The gate at this status; `null`, or no key, when it has none. */
  gate?: StatusGate | null;
}

export interface MovesStep {
  type: 'moves';
  moves: PathMove[];
}

export interface EventStep {
  type: 'event';
  name: string;
  text: string;
  /** The ids of the rows that belong to the event. */
  moves: string[];
}

export type PathStep = StatusStep | MovesStep | EventStep;

export type PathException = ({ type: 'move' } & PathMove) | EventStep;

export interface WorkItemPath {
  id: string;
  name: string;
  items: string;
  ends: string;
  note: string | null;
  steps: PathStep[];
  exceptions: PathException[];
}

/** A group of "What can happen on the way". */
export interface OnTheWayGroup {
  name: string;
  waits_for_person: boolean;
  moves: string[];
  starts: string[];
  way_back: string[];
  way_back_text: string | null;
}

export interface OnTheWay {
  sentence: string;
  groups: OnTheWayGroup[];
}

/** The answer of `GET /api/work-item-moves`. */
export interface WorkItemMoves {
  kinds: MoveKind[];
  moves: MoveRow[];
  starts: MoveStart[];
  paths: WorkItemPath[];
  on_the_way: OnTheWay;
}

/** REQ-12: one read gives the drawing. It takes no project. */
export function readMoves(): Promise<WorkItemMoves> {
  return getJson<WorkItemMoves>('/api/work-item-moves');
}

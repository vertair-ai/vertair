// The platform layer of a project's statuses and of the lifecycle (Workflow View REQ-01 … REQ-03): the statuses, which
// stand on Tasks, their writes, and Core's relay of the lifecycle read, which stands in Ontology, all under /api/.
import { call, getJson } from './api';

export interface CustomStatus {
  status: string;
  /** One of the ten minimum statuses. */
  baseline: string;
}

/** GET /api/projects/<project>/statuses (REQ-02). */
export interface ProjectStatuses {
  minimum: string[];
  custom: CustomStatus[];
}

const statusPath = (project: string, status?: string) =>
  `/api/projects/${encodeURIComponent(project)}/statuses${status === undefined ? '' : `/${encodeURIComponent(status)}`}`;

export function readStatuses(project: string): Promise<ProjectStatuses> {
  return getJson<ProjectStatuses>(statusPath(project));
}

/** Declares a custom status or changes its baseline (REQ-03); resolves whether it was created. */
export async function putStatus(project: string, status: string, baseline: string): Promise<boolean> {
  const response = await call(statusPath(project, status), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseline }),
  });
  return response.status === 201;
}

/** Removes a custom status (REQ-03). */
export async function deleteStatus(project: string, status: string): Promise<void> {
  await call(statusPath(project, status), { method: 'DELETE' });
}

/** A mechanical check at a lifecycle step, as GET /lifecycle returns it. */
export interface LifecycleCheck {
  iri: string | null;
  label: string | null;
  comment: string | null;
  invocation: string | null;
}

/** One way a gate is failed: how, the step where the work goes on, and Memory's words for where it leads. */
export interface LifecycleFailure {
  text: string;
  returnsTo: { iri: string | null; order: number; label: string | null };
  /** Such as "Returns to Draft the PRD.". */
  words: string;
}

/**
 * A gate of a lifecycle step: a place where a person approves or refuses the step's result. `failures` is never empty;
 * the gate's own failure stands first, and its further failures follow in the order the gate lists them.
 */
export interface LifecycleGate {
  name: string;
  decidedBy: string;
  passed: string;
  failures: LifecycleFailure[];
}

/** One lifecycle step, as memory-api's `GET /lifecycle` returns it (`services/memory/lifecycle/steps.py`). */
export interface LifecycleStep {
  iri: string | null;
  order: number;
  label: string | null;
  storiesPer: string;
  produces: string[];
  requiredSections: string[];
  work: string[];
  checks: LifecycleCheck[];
  model: string | null;
  /** The step's gates, empty for a step without one. Absent in the answer of a Memory older than its Core: read `step.gates ?? []`. */
  gates?: LifecycleGate[];
}

/** Core's relay of the lifecycle read (REQ-01): the bytes memory-api returns. */
export async function readLifecycle(): Promise<LifecycleStep[]> {
  return (await getJson<{ steps: LifecycleStep[] }>('/api/semantics/lifecycle')).steps;
}

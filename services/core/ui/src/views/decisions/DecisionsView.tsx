import { useEffect, useState } from 'react';
import { FilterPanel } from '../../components/FilterPanel';
import { GateError } from '../../platform/api';
import { decisionLabel, readDecisions, type Decision } from '../../platform/decisions';
import { refusalText } from '../../platform/library';
import { readWorkItems } from '../../platform/workItems';
import { itemHref, type Route } from '../../route';
import { projectsOf } from '../counts';
import { howLong, outcomeWords } from './DecisionCard';
import { AffectedItems } from './AffectedItems';
import { MarkDone } from './MarkDone';
import { readOptions, withoutMarkers, type Option } from './optionsTable';

type DecisionsRoute = Extract<Route, { view: 'decisions' }>;

interface Row {
  decision: Decision;
  outcome: string;
  /** Core's answer, as the open list gives it. */
  closed: boolean;
  /** The decision's table of options, read once for the outcome and for "Mark done". */
  options: Option[] | null;
}

/** Waiting decisions first, then the answers not yet recorded, then the rest; each group keeps Core's order, oldest first. */
const rank = ({ outcome }: Decision) => (outcome === 'open' ? 0 : outcome === 'answer-taken' ? 1 : 2);

/** Reads the list. Whether a listed decision is closed is Core's answer too: the open list, which knows custom statuses, does not hold it. */
async function readRows(project: string | undefined, mine: boolean, closed: boolean): Promise<Row[]> {
  const query = { project, assignee: mine ? ('me' as const) : undefined };
  const [open, all] = await Promise.all([readDecisions(query), closed ? readDecisions({ ...query, state: 'all' }) : null]);
  const openIds = new Set(open.map((d) => d.id));
  return [...(all ?? open)]
    .sort((a, b) => rank(a) - rank(b))
    .map((decision) => {
      const options = readOptions(withoutMarkers(decision.description ?? ''));
      const closed = !openIds.has(decision.id);
      return { decision, outcome: outcomeWords(decision, options, closed), closed, options };
    });
}

/**
 * The Decisions view (Decision Card REQ-03): the decisions put to the person, or to everyone, with what became of each.
 * Its filters live in the fragment. A row opens the decision's card in the modal. `answers` counts the answers sent
 * from this page; the list is read again after each.
 *
 * A row also shows the items its decision affects and, for its User Assignee, "Mark done" (REQ-05 and REQ-06 of the
 * affects brief). Both sit beside the row's link, never inside it, so that the keyboard and a screen reader reach each
 * one. After a close `onClosed` counts it as an answer, so that the list and the number of waiting decisions are read again.
 */
export function DecisionsView({
  route,
  go,
  answers,
  username,
  onClosed,
}: {
  route: DecisionsRoute;
  go: (next: Route) => void;
  answers: number;
  username: string;
  onClosed: () => void;
}) {
  const [projects, setProjects] = useState<string[]>([]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const { project, mine, closed } = route;

  useEffect(() => {
    let live = true;
    readWorkItems().then(
      (items) => live && setProjects(projectsOf(items)),
      (e) => live && !(e instanceof GateError) && setProjectsError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  // A change of filter clears the list; a read after an answer leaves it in place until the new one arrives.
  useEffect(() => setRows(null), [project, mine, closed]);
  useEffect(() => {
    let live = true;
    readRows(project, mine, closed).then(
      (next) => {
        if (!live) return;
        setRows(next);
        setError(null);
      },
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [project, mine, closed, answers]);

  const set = (patch: Partial<DecisionsRoute>) => go({ ...route, ...patch });
  // The filters set (BF-094): each one that differs from the view with no filter in the address (all projects, mine, open only).
  const setCount = [project !== undefined, !mine, closed].filter(Boolean).length;

  return (
    <div className="px-6 py-6">
      <FilterPanel
        title="Decisions"
        count={setCount}
        notices={
          <>
            {[error, projectsError].map(
              (message, i) =>
                message !== null && (
                  <p key={i} role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
                    {message}
                  </p>
                ),
            )}
          </>
        }
      >
        <label className="flex flex-col gap-1">
          Project
          <select value={project ?? ''} onChange={(e) => set({ project: e.target.value === '' ? undefined : e.target.value })} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
            <option value="">All</option>
            {[...new Set([...projects, ...(project === undefined ? [] : [project])])].sort().map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={mine} onChange={(e) => set({ mine: e.target.checked })} />
          Assigned to me
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={closed} onChange={(e) => set({ closed: e.target.checked })} />
          Include closed decisions
        </label>
      </FilterPanel>
      {rows === null && error === null && <p className="text-muted-foreground">Loading…</p>}
      {rows !== null && rows.length === 0 && <p className="text-muted-foreground">No decisions.</p>}
      {rows !== null && rows.length > 0 && (
        <ul aria-label="Decisions" className="m-0 flex max-w-[960px] list-none flex-col gap-2 p-0">
          {rows.map(({ decision, outcome, closed, options }) => (
            <li key={decision.id} data-decision={decision.id} className="flex min-w-0 flex-col gap-3 rounded-control border border-border bg-surface p-3 hover:border-primary">
              <a href={itemHref(decision.id)} data-slot="row-link" className="block min-w-0 text-foreground no-underline">
                {decisionLabel(decision) !== null && (
                  <>
                    <span className="block text-[13px] font-semibold text-muted-foreground" data-field="decision-number">
                      {decisionLabel(decision)}
                    </span>{' '}
                  </>
                )}
                <span className="score-ui block break-words" data-field="question">
                  {decision.display_name}
                </span>{' '}
                <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
                  <span className="text-foreground" data-field="outcome">
                    {outcome}
                  </span>{' '}
                  <span>
                    Project: <span data-field="project">{decision.project}</span>
                  </span>{' '}
                  <span>
                    Assignee: <span data-field="assignee">{decision.assignee_user}</span>
                  </span>{' '}
                  <span>
                    Created: <span data-field="age">{howLong(decision.created_at)} ago</span>
                  </span>
                </span>
              </a>
              <AffectedItems items={decision.affects} />
              <MarkDone decision={decision} username={username} closed={closed} options={options} onDone={onClosed} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

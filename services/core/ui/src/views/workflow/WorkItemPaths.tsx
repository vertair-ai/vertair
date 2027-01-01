import { useCallback, useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readMoves, type EventStep, type MoveRow, type PathMove, type PathStep, type WorkItemMoves, type WorkItemPath } from '../../platform/moves';
import { button } from '../../components/WorkItemModal';

/*
 * The second part of the Lifecycle tab (work-item paths REQ-13, REQ-14): the six paths of a work item, drawn from
 * Core's `GET /api/work-item-moves`. Every text of a path, a move, an event or a group comes from that answer; this
 * view holds none. It takes no project, so it is the same whichever project is chosen. Read-only.
 */

const mark = 'rounded-control border px-1.5 py-0.5 text-[12px] font-semibold';

function WaitsForPerson() {
  return (
    <span data-mark="waits-for-person" className={`${mark} border-primary text-primary`}>
      Waits for a person
    </span>
  );
}

function EventMark() {
  return (
    <span data-mark="event" className={`${mark} border-dashed border-accent-foreground text-muted-foreground`}>
      Event
    </span>
  );
}

function Move({ move, row }: { move: PathMove; row: MoveRow | undefined }) {
  return (
    <div data-move={move.id}>
      <p className="m-0">
        From <code>{move.from}</code> to <code>{move.to}</code>
      </p>
      {row !== undefined && <p className="m-0 text-muted-foreground">{row.sentence}</p>}
    </div>
  );
}

function Event({ step }: { step: EventStep }) {
  return (
    <div data-event={step.name} className="rounded-control border border-dashed border-border px-3 py-2">
      <p className="m-0 flex flex-wrap items-center gap-2">
        <EventMark />
        <span className="font-semibold">{step.name}</span>
      </p>
      <p className="m-0 mt-1 text-muted-foreground">{step.text}</p>
    </div>
  );
}

function Step({ step, rows }: { step: PathStep; rows: Map<string, MoveRow> }) {
  if (step.type === 'status') {
    return (
      <div data-status={step.statuses.join(' ')} className="flex flex-wrap items-center gap-2 rounded-control border border-border px-3 py-2">
        {step.statuses.map((s, i) => (
          <span key={s}>
            {i > 0 && <span className="text-muted-foreground">or </span>}
            <code className="font-semibold">{s}</code>
          </span>
        ))}
        {step.waits_for_person && <WaitsForPerson />}
      </div>
    );
  }
  if (step.type === 'event') return <Event step={step} />;
  return (
    <div className="ml-4 flex flex-col gap-1 border-l border-border pl-3">
      {step.moves.map((m) => (
        <Move key={m.id} move={m} row={rows.get(m.id)} />
      ))}
    </div>
  );
}

function PathDetail({ path, rows }: { path: WorkItemPath; rows: Map<string, MoveRow> }) {
  return (
    <div id={`path-${path.id}`} data-path-detail={path.id} className="mt-2">
      <ol data-testid={`path-steps-${path.id}`} className="m-0 flex list-none flex-col gap-2 p-0">
        {path.steps.map((step, i) => (
          <li key={i} data-step-type={step.type}>
            <Step step={step} rows={rows} />
          </li>
        ))}
      </ol>
      {path.note !== null && <p className="m-0 mt-3">{path.note}</p>}
      {path.exceptions.length > 0 && (
        <ul data-testid={`path-exceptions-${path.id}`} className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
          {path.exceptions.map((e) => (
            <li key={e.type === 'move' ? `move:${e.id}` : `event:${e.name}`} data-exception={e.type === 'move' ? e.id : e.name}>
              {e.type === 'move' ? <Move move={e} row={rows.get(e.id)} /> : <Event step={e} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The part "Build and release" of the Lifecycle tab, with its own read and its own error. */
export function WorkItemPaths() {
  const [answer, setAnswer] = useState<WorkItemMoves | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    readMoves().then(
      (a) => live && setAnswer(a),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const again = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  const rows = new Map((answer?.moves ?? []).map((r) => [r.id, r]));
  return (
    <section aria-labelledby="build-and-release" data-testid="work-item-paths">
      <h2 id="build-and-release" className="score-subheading m-0">
        Build and release
      </h2>
      <p className="m-0 mt-1">Vertair allows exactly the moves on this page. You can read them here, but not change them.</p>
      <p className="m-0 mb-3 text-muted-foreground">The drawing describes projects in which Vertair records the status.</p>
      {error !== null && (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          <span>{error}</span>
          <button type="button" onClick={again} className={`${button} shrink-0`}>
            Try again
          </button>
        </div>
      )}
      {answer === null ? (
        error === null && <p className="text-muted-foreground">Loading…</p>
      ) : (
        <ul data-testid="path-list" className="m-0 flex list-none flex-col gap-3 p-0">
          {answer.paths.map((p) => (
            <li key={p.id} data-path={p.id} className="rounded-control border border-border px-3 py-2">
              <button
                type="button"
                aria-expanded={open === p.id}
                aria-controls={open === p.id ? `path-${p.id}` : undefined}
                onClick={() => setOpen(open === p.id ? null : p.id)}
                className="score-ui bg-transparent p-0 text-left font-semibold"
              >
                {p.name}
              </button>
              <p className="m-0 text-muted-foreground" data-field="items">
                {p.items}
              </p>
              <p className="m-0" data-field="ends">
                {p.ends}
              </p>
              {open === p.id && <PathDetail path={p} rows={rows} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readMoves, type EventStep, type MoveRow, type PathMove, type PathStep, type WorkItemMoves, type WorkItemPath } from '../../platform/moves';
import { button } from '../../components/WorkItemModal';
import { SelectedEvent, SelectedMove } from './SelectedMove';

/*
 * The second part of the Lifecycle tab (work-item paths REQ-13, REQ-14): the six paths of a work item, drawn from
 * Core's `GET /api/work-item-moves`. Every text of a path, a move, an event or a group comes from that answer; this
 * view holds none. Each move, event and exception is a button whose text (SelectedMove, REQ-15) opens directly below
 * it; a status is plain text. It takes no project, so it is the same whichever project is chosen. Read-only.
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

/** The one selected move or event of the open path, and how to select another. */
interface Selection {
  selected: string | null;
  select: (key: string) => void;
}

const stepButton = 'score-ui block w-full min-w-0 bg-transparent p-0 text-left [overflow-wrap:anywhere]';

/** The sentence a screen reader names a move's button with: "From in-review to done. <the row's sentence>" */
function moveName(move: PathMove, row: MoveRow | undefined): string {
  const from = `From ${move.from} to ${move.to}.`;
  return row === undefined ? from : `${from} ${row.sentence}`;
}

function Move({ move, row, kind, detailId, sel, selKey }: { move: PathMove; row: MoveRow | undefined; kind: string; detailId: string; sel: Selection; selKey: string }) {
  const open = sel.selected === selKey;
  return (
    <div data-move={move.id}>
      <button
        type="button"
        aria-label={moveName(move, row)}
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={() => sel.select(selKey)}
        className={stepButton}
      >
        <span className="block">
          From <code>{move.from}</code> to <code>{move.to}</code>
        </span>
        {row !== undefined && <span className="block text-muted-foreground">{row.sentence}</span>}
      </button>
      {open && <SelectedMove id={detailId} row={row} kind={kind} />}
    </div>
  );
}

function Event({ step, rows, detailId, sel, selKey }: { step: EventStep; rows: Map<string, MoveRow>; detailId: string; sel: Selection; selKey: string }) {
  const open = sel.selected === selKey;
  return (
    <div data-event={step.name} className="min-w-0 rounded-control border border-dashed border-border px-3 py-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={() => sel.select(selKey)}
        className={`${stepButton} flex flex-wrap items-center gap-2`}
      >
        <EventMark />
        <span className="font-semibold">{step.name}</span>
      </button>
      {open && <SelectedEvent id={detailId} step={step} rows={rows} />}
    </div>
  );
}

function Step({ step, index, path, rows, sel }: { step: PathStep; index: number; path: WorkItemPath; rows: Map<string, MoveRow>; sel: Selection }) {
  if (step.type === 'status') {
    return (
      <div data-status={step.statuses.join(' ')} className="flex min-w-0 flex-wrap items-center gap-2 rounded-control border border-border px-3 py-2 [overflow-wrap:anywhere]">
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
  const key = `step-${index}`;
  if (step.type === 'event') return <Event step={step} rows={rows} detailId={`selected-${path.id}-${key}`} sel={sel} selKey={key} />;
  return (
    <div className="ml-4 flex min-w-0 gap-3">
      <span data-line="" aria-hidden="true" className="w-px shrink-0 bg-border" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {step.moves.map((m) => (
          <Move key={m.id} move={m} row={rows.get(m.id)} kind={path.id} detailId={`selected-${path.id}-${key}-${m.id}`} sel={sel} selKey={`${key}-${m.id}`} />
        ))}
      </div>
    </div>
  );
}

function PathDetail({ path, rows, sel }: { path: WorkItemPath; rows: Map<string, MoveRow>; sel: Selection }) {
  return (
    <div id={`path-${path.id}`} data-path-detail={path.id} className="mt-2 min-w-0">
      <ol data-testid={`path-steps-${path.id}`} className="m-0 flex list-none flex-col gap-2 p-0">
        {path.steps.map((step, i) => (
          <li key={i} data-step-type={step.type} className="min-w-0">
            <Step step={step} index={i} path={path} rows={rows} sel={sel} />
          </li>
        ))}
      </ol>
      {path.note !== null && <p className="m-0 mt-3">{path.note}</p>}
      {path.exceptions.length > 0 && (
        <ul data-testid={`path-exceptions-${path.id}`} className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
          {path.exceptions.map((e, i) => {
            const key = `exception-${i}`;
            const detailId = `selected-${path.id}-${key}`;
            return (
              <li key={e.type === 'move' ? `move:${e.id}` : `event:${e.name}`} data-exception={e.type === 'move' ? e.id : e.name} className="min-w-0">
                {e.type === 'move' ? (
                  <Move move={e} row={rows.get(e.id)} kind={path.id} detailId={detailId} sel={sel} selKey={key} />
                ) : (
                  <Event step={e} rows={rows} detailId={detailId} sel={sel} selKey={key} />
                )}
              </li>
            );
          })}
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
  const [selected, setSelected] = useState<string | null>(null);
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
  // Selecting the selected step again closes its text; selecting another replaces it.
  const sel: Selection = { selected, select: (key) => setSelected(selected === key ? null : key) };
  return (
    <section aria-labelledby="build-and-release" data-testid="work-item-paths" className="min-w-0 [overflow-wrap:anywhere]">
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
            <li key={p.id} data-path={p.id} className="min-w-0 rounded-control border border-border px-3 py-2">
              <button
                type="button"
                aria-expanded={open === p.id}
                aria-controls={open === p.id ? `path-${p.id}` : undefined}
                onClick={() => {
                  setOpen(open === p.id ? null : p.id);
                  setSelected(null);
                }}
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
              {open === p.id && <PathDetail path={p} rows={rows} sel={sel} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

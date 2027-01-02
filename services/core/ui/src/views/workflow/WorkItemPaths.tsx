import { useCallback, useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import {
  readMoves,
  type EventStep,
  type MoveRow,
  type OnTheWay as OnTheWayPart,
  type PathMove,
  type PathStep,
  type StatusGate,
  type WorkItemMoves,
  type WorkItemPath,
} from '../../platform/moves';
import { button } from '../../components/WorkItemModal';
import { AllMoves } from './AllMoves';
import { Gate, GateText, Loop } from './Gate';
import { SelectedEvent, SelectedMove } from './SelectedMove';

/*
 * The second part of the Lifecycle tab (work-item paths REQ-13, REQ-14): the six paths of a work item, drawn from
 * Core's `GET /api/work-item-moves`. Every text of a path, a move, an event or a group comes from that answer; this
 * view holds none. Each move, event and exception is a button whose text (SelectedMove, REQ-15) opens directly below
 * it; a status is plain text. A status with a gate (R19 to R23) has the gate directly below it, a button whose text
 * (GateText) opens below it, and the line of its failure at the side of the list, back to the step where the work goes
 * on. The gate, its sentences and where it leads come from the answer too. Below the paths stand "What can happen on the way" and "All moves" (REQ-16). It takes no
 * project, so it is the same whichever project is chosen. Read-only.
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

/**
 * The kind given to SelectedMove for a move outside a path, which belongs to no one kind: no row has it as a key, so
 * SelectedMove shows the conditions of all kinds of the row, each sentence once.
 */
const EVERY_KIND = '';

/**
 * A move's button and its text. In a path `from` and `to` are statuses and show as code; outside a path (`plain`) they
 * are the row's own texts for a person.
 */
function Move({
  move,
  row,
  kind,
  detailId,
  sel,
  selKey,
  plain = false,
}: {
  move: PathMove;
  row: MoveRow | undefined;
  kind: string;
  detailId: string;
  sel: Selection;
  selKey: string;
  plain?: boolean;
}) {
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
        {plain ? (
          <span className="block">
            From {move.from} to {move.to}
          </span>
        ) : (
          <span className="block">
            From <code>{move.from}</code> to <code>{move.to}</code>
          </span>
        )}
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

/** The gate of a status step, or null when it has none. */
function gateOf(step: PathStep): StatusGate | null {
  return step.type === 'status' ? (step.gate ?? null) : null;
}

/**
 * A gate below its status (R20): the button, the end status when a failure ends the item, and the open text. The two
 * sentences are those of the rows of the two moves, with their statuses, as a move's button is named.
 */
function GateBlock({ gate, rows, detailId, sel, selKey }: { gate: StatusGate; rows: Map<string, MoveRow>; detailId: string; sel: Selection; selKey: string }) {
  const open = sel.selected === selKey;
  return (
    <div data-gate-of={gate.fail.from} className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <Gate open={open} onToggle={() => sel.select(selKey)} detailId={detailId} leads={[gate.words]} />
        </div>
        {gate.ends_at !== null && (
          // The gate's words say that the item ends; this is where the line starts, so a screen reader skips it.
          <span data-field="ends-at" aria-hidden="true" className="min-w-0 self-center rounded-control border border-border px-2 py-1 [overflow-wrap:anywhere]">
            <code className="font-semibold">{gate.ends_at}</code>
          </span>
        )}
      </div>
      {open && (
        <GateText
          id={detailId}
          decides={gate.decides}
          passed={moveName(gate.pass, rows.get(gate.pass.id))}
          failures={[{ text: moveName(gate.fail, rows.get(gate.fail.id)), leads: gate.words }]}
        />
      )}
    </div>
  );
}

type LoopPart = { id: string; part: 'start' | 'middle' | 'end' | 'whole'; lane: number };

/**
 * The parts of the lines of the failures of a path's gates (R21), by the place beside which each stands: `<i>:top` is
 * the row of step i, `<i>:gate` the row of its gate, and `<i>:span` both rows of a gated step at once. A line runs from
 * its gate back to the first step that holds the status where the work goes on; a gate whose status no step before it
 * holds draws no line, and its words still say where a failure leads.
 */
function loopsOf(path: WorkItemPath): { parts: Map<string, LoopPart[]>; lanes: number } {
  const parts = new Map<string, LoopPart[]>();
  const add = (place: string, p: LoopPart) => parts.set(place, [...(parts.get(place) ?? []), p]);
  let lanes = 0;
  path.steps.forEach((step, at) => {
    const gate = gateOf(step);
    if (gate === null) return;
    const target = path.steps.findIndex((s) => s.type === 'status' && s.statuses.includes(gate.returns_to));
    if (target === -1 || target > at) return;
    const loop = { id: `${gate.fail.from}->${gate.returns_to}`, lane: lanes };
    lanes += 1;
    if (target === at) {
      add(`${at}:span`, { ...loop, part: 'whole' });
      return;
    }
    add(`${target}:top`, { ...loop, part: 'end' });
    if (gateOf(path.steps[target]) !== null) add(`${target}:gate`, { ...loop, part: 'middle' });
    for (let j = target + 1; j < at; j++) {
      add(`${j}:top`, { ...loop, part: 'middle' });
      if (gateOf(path.steps[j]) !== null) add(`${j}:gate`, { ...loop, part: 'middle' });
    }
    add(`${at}:top`, { ...loop, part: 'middle' });
    add(`${at}:gate`, { ...loop, part: 'start' });
  });
  return { parts, lanes };
}

/** The width of one lane of a loop in rem, as Gate.tsx draws it. */
const LANE = 0.75;

/** The place at the side of the list beside one row, which holds the parts of the lines that pass it. */
function Gutter({ parts, row, beside }: { parts: LoopPart[] | undefined; row: string; beside: 'step' | 'gate' | 'both' }) {
  return (
    <div data-gutter={beside} aria-hidden="true" className="relative" style={{ gridColumn: '1', gridRow: row }}>
      {(parts ?? []).map((p) => (
        <Loop key={`${p.id}:${p.lane}`} id={p.id} part={p.part} lane={p.lane} />
      ))}
    </div>
  );
}

function PathDetail({ path, rows, sel }: { path: WorkItemPath; rows: Map<string, MoveRow>; sel: Selection }) {
  const { parts, lanes } = loopsOf(path);
  const side = lanes > 0;
  // A gate shows its failure, so an exception that is the fail move of a gate of the path is not drawn again below it.
  const shown = new Set(path.steps.flatMap((s) => {
    const gate = gateOf(s);
    return gate === null ? [] : [gate.fail.id];
  }));
  const exceptions = path.exceptions.map((e, i) => ({ e, i })).filter(({ e }) => e.type !== 'move' || !shown.has(e.id));
  // With a line at the side, the rows stand without a gap between them, so each line runs on unbroken.
  const cell = side ? 'min-w-0 py-1' : 'min-w-0';
  return (
    <div id={`path-${path.id}`} data-path-detail={path.id} className="mt-2 min-w-0">
      <ol data-testid={`path-steps-${path.id}`} className={`m-0 flex list-none flex-col p-0 ${side ? '' : 'gap-2'}`}>
        {path.steps.map((step, i) => {
          const gate = gateOf(step);
          return (
            <li
              key={i}
              data-step-type={step.type}
              className={side ? 'grid min-w-0 gap-x-1' : 'flex min-w-0 flex-col gap-2'}
              style={side ? { gridTemplateColumns: `${(lanes + 1) * LANE}rem minmax(0, 1fr)` } : undefined}
            >
              {side && <Gutter parts={parts.get(`${i}:top`)} row="1" beside="step" />}
              <div className={cell} style={side ? { gridColumn: '2', gridRow: '1' } : undefined}>
                <Step step={step} index={i} path={path} rows={rows} sel={sel} />
              </div>
              {gate !== null && (
                <>
                  {side && <Gutter parts={parts.get(`${i}:gate`)} row="2" beside="gate" />}
                  <div className={cell} style={side ? { gridColumn: '2', gridRow: '2' } : undefined}>
                    <GateBlock gate={gate} rows={rows} detailId={`gate-${path.id}-step-${i}`} sel={sel} selKey={`gate-${i}`} />
                  </div>
                  {side && parts.has(`${i}:span`) && <Gutter parts={parts.get(`${i}:span`)} row="1 / span 2" beside="both" />}
                </>
              )}
            </li>
          );
        })}
      </ol>
      {path.note !== null && <p className="m-0 mt-3">{path.note}</p>}
      {exceptions.length > 0 && (
        <ul data-testid={`path-exceptions-${path.id}`} className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
          {exceptions.map(({ e, i }) => {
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

/** The moves of a group, as the same buttons as in a path, with the texts of their rows. An id without a row is left out. */
function GroupMoves({ ids, group, part, rows, sel }: { ids: string[]; group: number; part: string; rows: Map<string, MoveRow>; sel: Selection }) {
  const known = ids.flatMap((id) => {
    const row = rows.get(id);
    return row === undefined ? [] : [row];
  });
  if (known.length === 0) return null;
  return (
    <div className="ml-4 flex min-w-0 gap-3">
      <span data-line="" aria-hidden="true" className="w-px shrink-0 bg-border" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {known.map((row) => {
          const key = `on-the-way-${group}-${part}-${row.id}`;
          return <Move key={row.id} move={{ id: row.id, from: row.from, to: row.to }} row={row} kind={EVERY_KIND} detailId={`selected-${key}`} sel={sel} selKey={key} plain />;
        })}
      </div>
    </div>
  );
}

/** "What can happen on the way" (REQ-16): the sentence for which kinds, then the five groups, each with its moves and the way back. */
function OnTheWay({ part, rows, sel }: { part: OnTheWayPart; rows: Map<string, MoveRow>; sel: Selection }) {
  return (
    <section aria-labelledby="on-the-way" data-testid="on-the-way" className="mt-4 min-w-0 [overflow-wrap:anywhere]">
      <h3 id="on-the-way" className="score-subheading m-0">
        What can happen on the way
      </h3>
      <p className="m-0 mb-3 mt-1">{part.sentence}</p>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {part.groups.map((g, i) => (
          <li key={g.name} data-group={g.name} className="min-w-0 rounded-control border border-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="score-ui m-0 font-semibold">{g.name}</h4>
              {g.waits_for_person && <WaitsForPerson />}
            </div>
            {g.starts.map((s) => (
              <p key={s} data-field="start" className="m-0 mt-1">
                {s}
              </p>
            ))}
            <div data-field="moves" className="mt-1">
              <GroupMoves ids={g.moves} group={i} part="moves" rows={rows} sel={sel} />
            </div>
            {(g.way_back.length > 0 || g.way_back_text !== null) && (
              <div data-field="way-back" className="mt-2">
                <h5 className="score-ui m-0 font-semibold">The way back</h5>
                <GroupMoves ids={g.way_back} group={i} part="way-back" rows={rows} sel={sel} />
                {g.way_back_text !== null && <p className="m-0 mt-1">{g.way_back_text}</p>}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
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
  // The two parts of REQ-16 stand directly below the list of paths, once the answer is read.
  return (
    <>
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
      {answer !== null && (
        <>
          <OnTheWay part={answer.on_the_way} rows={rows} sel={sel} />
          <AllMoves answer={answer} />
        </>
      )}
    </>
  );
}

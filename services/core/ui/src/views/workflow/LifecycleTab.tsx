import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readLifecycle, type LifecycleGate, type LifecycleStep } from '../../platform/statuses';
import { button } from '../../components/WorkItemModal';
import { useWide } from '../../chat/wide';
import { WorkItemPaths } from './WorkItemPaths';
import { Gate, GateText, Loop } from './Gate';

function List({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3 className="score-ui m-0 mt-2">{title}</h3>
      {items.length === 0 ? <p className="m-0 text-muted-foreground">None.</p> : <ul className="m-0 pl-5">{items.map((i) => <li key={i}>{i}</li>)}</ul>}
    </div>
  );
}

/** The text of the selected definition step. It stands beside the list from 768 pixels, and below its button under that. */
function StepText({ step }: { step: LifecycleStep }) {
  return (
    <aside id="lifecycle-step" aria-label="Step" className="min-w-0 flex-1 rounded-control border border-border p-3 [overflow-wrap:anywhere]">
      <h2 className="score-subheading m-0">{step.label}</h2>
      <List title="Produces" items={step.produces} />
      <List title="Required sections" items={step.requiredSections} />
      <List title="Work" items={step.work} />
      <div>
        <h3 className="score-ui m-0 mt-2">Checks</h3>
        {step.checks.length === 0 ? (
          <p className="m-0 text-muted-foreground">None.</p>
        ) : (
          <ul className="m-0 pl-5">
            {step.checks.map((c) => (
              <li key={c.iri ?? c.label}>
                {c.label}
                {c.comment !== null && <span className="text-muted-foreground"> — {c.comment}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {step.model !== null && (
        <div>
          <h3 className="score-ui m-0 mt-2">Model</h3>
          <p className="m-0" data-field="model">{step.model}</p>
        </div>
      )}
    </aside>
  );
}

/** The text of the open gate. Like a step's, it stands beside the list from 768 pixels, and below its gate under that. */
function GatePanel({ gate }: { gate: LifecycleGate }) {
  return (
    <aside aria-label="Gate" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <h3 className="score-ui m-0">{gate.name}</h3>
      <GateText
        id="lifecycle-gate"
        decides={gate.decidedBy}
        passed={gate.passed}
        failures={gate.failures.map((f) => ({ text: f.text, leads: f.words }))}
      />
    </aside>
  );
}

type Part = 'start' | 'middle' | 'end' | 'whole';
interface Piece {
  id: string;
  part: Part;
  lane: number;
}

/** The gates of a step. An answer without the key, from a Memory older than its Core, has none. */
const gatesOf = (s: LifecycleStep) => s.gates ?? [];

/**
 * The lines of the failures (R21): one per failure, from its gate up to the step that `returnsTo.order` names, placed
 * as Loop parts beside the rows they pass. `rows` holds the keys of the rows in the order they stand. A failure whose
 * step is not in the list, or stands below its gate, keeps its words and draws no line. Lines that pass the same step
 * get different lanes, the longest outermost; a line to the gate's own step is one `whole` part beside that step.
 */
function loops(steps: LifecycleStep[], rows: string[]) {
  const index = new Map(steps.map((s, i) => [s.order, i]));
  const lines: { id: string; from: number; to: number; gate: string; target: number; lane: number }[] = [];
  steps.forEach((s, i) =>
    gatesOf(s).forEach((g, j) =>
      g.failures.forEach((f) => {
        const t = index.get(f.returnsTo.order);
        if (t !== undefined && t <= i) lines.push({ id: `${s.order}->${f.returnsTo.order}`, from: t, to: i, gate: `gate:${s.order}:${j}`, target: f.returnsTo.order, lane: -1 });
      }),
    ),
  );
  const placed: typeof lines = [];
  for (const line of [...lines].sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from)) {
    const taken = new Set(placed.filter((p) => p.from <= line.to && line.from <= p.to).map((p) => p.lane));
    let lane = 0;
    while (taken.has(lane)) lane++;
    line.lane = lane;
    placed.push(line);
  }
  const beside = new Map<string, Piece[]>();
  const add = (key: string, piece: Piece) => beside.set(key, [...(beside.get(key) ?? []), piece]);
  for (const line of lines) {
    if (line.from === line.to) {
      add(`whole:${steps[line.to].order}`, { id: line.id, part: 'whole', lane: line.lane });
      continue;
    }
    const top = rows.indexOf(`step:${line.target}`);
    const bottom = rows.indexOf(line.gate);
    for (let r = top; r <= bottom; r++) add(rows[r], { id: line.id, part: r === top ? 'end' : r === bottom ? 'start' : 'middle', lane: line.lane });
  }
  const lanes = lines.reduce((n, l) => Math.max(n, l.lane + 1), 0);
  return { beside, width: lanes === 0 ? 0 : (lanes + 1) * 0.75 };
}

/** The parts of the lines beside one row, in a gutter that the row keeps free of text. */
function Gutter({ pieces, width, whole = false }: { pieces: Piece[] | undefined; width: number; whole?: boolean }) {
  if (width === 0) return null;
  const place = whole ? 'absolute inset-y-0 left-0' : 'relative shrink-0';
  return (
    <div aria-hidden="true" className={place} style={{ width: `${width}rem` }}>
      {(pieces ?? []).map((p) => (
        <Loop key={`${p.id}:${p.lane}`} id={p.id} part={p.part} lane={p.lane} />
      ))}
    </div>
  );
}

/** One row of the list: the gutter with the lines that pass it, and its content. */
function Row({ pieces, width, children }: { pieces: Piece[] | undefined; width: number; children: ReactNode }) {
  return (
    <div className="flex min-w-0">
      <Gutter pieces={pieces} width={width} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/**
 * The lifecycle tab (Workflow View REQ-06, work-item paths REQ-13): the part "Define" with the steps in order, each
 * joined to the next, then a line from the last step to the part "Build and release" (WorkItemPaths). The two parts
 * come from two reads, and each shows its own error with "Try again". Read-only.
 *
 * Each gate of a step (R19 to R23) stands after its step and before the line to the next, with the words of each of
 * its failures, and a line for each failure leads back to the step where the work goes on. One step or one gate is open
 * at a time. Every gate and every text about one comes from the read; this file holds labels only.
 */
export function LifecycleTab() {
  const [steps, setSteps] = useState<LifecycleStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // `step:<order>` or `gate:<order>:<index>`: the one step or gate that is open.
  const [open, setOpen] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // One place for the open text, chosen by the window's width, so that a screen reader finds it once (REQ-17).
  const wide = useWide();

  useEffect(() => {
    let live = true;
    readLifecycle().then(
      (s) => live && setSteps([...s].sort((a, b) => a.order - b.order)),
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

  const toggle = (key: string) => setOpen(open === key ? null : key);
  const step = steps?.find((s) => open === `step:${s.order}`);
  const gate = steps?.flatMap((s) => gatesOf(s).map((g, j) => ({ g, key: `gate:${s.order}:${j}` }))).find((x) => x.key === open)?.g;

  // The rows in the order they stand, for the lines that pass them.
  const rows: string[] = [];
  steps?.forEach((s, i) => {
    if (i > 0) rows.push(`edge:${s.order}`);
    rows.push(`step:${s.order}`);
    if (!wide && open === `step:${s.order}`) rows.push(`step-text:${s.order}`);
    gatesOf(s).forEach((_, j) => {
      rows.push(`gate:${s.order}:${j}`);
      if (!wide && open === `gate:${s.order}:${j}`) rows.push(`gate-text:${s.order}:${j}`);
    });
  });
  const { beside, width } = loops(steps ?? [], rows);

  return (
    <section aria-label="Lifecycle" className="min-w-0 [overflow-wrap:anywhere]">
      <h2 className="score-subheading m-0 mb-1">Define</h2>
      <p className="m-0 mb-3 text-muted-foreground">The lifecycle ships with Vertair. It is shown here read-only.</p>
      {error !== null && (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          <span>{error}</span>
          <button type="button" onClick={again} className={`${button} shrink-0`}>
            Try again
          </button>
        </div>
      )}
      {steps === null ? (
        error === null && <p className="text-muted-foreground">Loading…</p>
      ) : (
        <div className="flex min-w-0 gap-6">
          <ol data-testid="lifecycle-graph" className="m-0 min-w-0 list-none p-0">
            {steps.map((s, i) => (
              <li key={s.order} data-step={s.order}>
                {i > 0 && (
                  <Row pieces={beside.get(`edge:${s.order}`)} width={width}>
                    <div data-edge={`${steps[i - 1].order}->${s.order}`} aria-hidden="true" className="ml-8 h-5 border-l border-border" />
                  </Row>
                )}
                <div className="relative">
                  <Gutter pieces={beside.get(`whole:${s.order}`)} width={width} whole />
                  <Row pieces={beside.get(`step:${s.order}`)} width={width}>
                    <button
                      type="button"
                      aria-expanded={open === `step:${s.order}`}
                      aria-controls={open === `step:${s.order}` ? 'lifecycle-step' : undefined}
                      onClick={() => toggle(`step:${s.order}`)}
                      className={`max-w-full rounded-control border px-3 py-2 text-left [overflow-wrap:anywhere] ${open === `step:${s.order}` ? 'border-primary' : 'border-border'}`}
                    >
                      {s.label ?? `Step ${s.order}`}
                    </button>
                  </Row>
                  {!wide && open === `step:${s.order}` && (
                    <Row pieces={beside.get(`step-text:${s.order}`)} width={width}>
                      <div className="mt-1">
                        <StepText step={s} />
                      </div>
                    </Row>
                  )}
                  {gatesOf(s).map((g, j) => {
                    const key = `gate:${s.order}:${j}`;
                    return (
                      <div key={key}>
                        <Row pieces={beside.get(key)} width={width}>
                          <div className="mt-2">
                            <Gate
                              name={g.name}
                              open={open === key}
                              onToggle={() => toggle(key)}
                              detailId="lifecycle-gate"
                              leads={g.failures.map((f) => f.words)}
                            />
                          </div>
                        </Row>
                        {!wide && open === key && (
                          <Row pieces={beside.get(`gate-text:${s.order}:${j}`)} width={width}>
                            <div className="mt-1">
                              <GatePanel gate={g} />
                            </div>
                          </Row>
                        )}
                      </div>
                    );
                  })}
                </div>
              </li>
            ))}
          </ol>
          {wide && step !== undefined && <StepText step={step} />}
          {wide && gate !== undefined && <GatePanel gate={gate} />}
        </div>
      )}
      {steps !== null && steps.length > 0 ? (
        <div
          data-edge={`${steps[steps.length - 1].order}->paths`}
          aria-hidden="true"
          style={{ marginLeft: `${width + 2}rem` }}
          className="h-8 border-l border-border"
        />
      ) : (
        <div className="h-6" />
      )}
      <WorkItemPaths />
    </section>
  );
}

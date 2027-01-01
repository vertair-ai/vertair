import { useCallback, useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readLifecycle, type LifecycleStep } from '../../platform/statuses';
import { button } from '../../components/WorkItemModal';
import { useWide } from '../../chat/wide';
import { WorkItemPaths } from './WorkItemPaths';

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

/**
 * The lifecycle tab (Workflow View REQ-06, work-item paths REQ-13): the part "Define" with the steps in order, each
 * joined to the next, then a line from the last step to the part "Build and release" (WorkItemPaths). The two parts
 * come from two reads, and each shows its own error with "Try again". Read-only.
 */
export function LifecycleTab() {
  const [steps, setSteps] = useState<LifecycleStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  // One place for the step's text, chosen by the window's width, so that a screen reader finds it once (REQ-17).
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

  const step = steps?.find((s) => s.order === selected);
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
                  <div data-edge={`${steps[i - 1].order}->${s.order}`} aria-hidden="true" className="ml-8 h-5 border-l border-border" />
                )}
                <button
                  type="button"
                  aria-expanded={selected === s.order}
                  aria-controls={selected === s.order ? 'lifecycle-step' : undefined}
                  onClick={() => setSelected(selected === s.order ? null : s.order)}
                  className={`max-w-full rounded-control border px-3 py-2 text-left [overflow-wrap:anywhere] ${selected === s.order ? 'border-primary' : 'border-border'}`}
                >
                  {s.label ?? `Step ${s.order}`}
                </button>
                {!wide && selected === s.order && (
                  <div className="mt-1">
                    <StepText step={s} />
                  </div>
                )}
              </li>
            ))}
          </ol>
          {wide && step !== undefined && <StepText step={step} />}
        </div>
      )}
      {steps !== null && steps.length > 0 ? (
        <div data-edge={`${steps[steps.length - 1].order}->paths`} aria-hidden="true" className="ml-8 h-8 border-l border-border" />
      ) : (
        <div className="h-6" />
      )}
      <WorkItemPaths />
    </section>
  );
}

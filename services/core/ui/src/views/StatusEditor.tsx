import { useCallback, useEffect, useRef, useState } from 'react';
import { GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { deleteStatus, putStatus, readStatuses, type ProjectStatuses } from '../platform/statuses';
import { formatRoute } from '../route';

export interface StatusEditorProps {
  project: string;
  /** Called after each write that Core accepted. */
  onChanged?: () => void;
}

/**
 * The editor of a project's own statuses, the editor of the Workflow page's statuses tab without its drawing: the
 * sentence with its link to the Lifecycle tab, Core's refusal text, the list of custom statuses with a baseline and
 * a removal each, and the form that adds one.
 */
export function StatusEditor({ project, onChanged }: StatusEditorProps) {
  const [statuses, setStatuses] = useState<ProjectStatuses | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseline, setBaseline] = useState('ready');

  const generation = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const current = useRef(project);
  current.current = project;

  /** Reads the project's statuses; an answer that a later read has overtaken (a quick project switch) is dropped. */
  const load = useCallback(async () => {
    const mine = ++generation.current;
    const s = await readStatuses(project);
    if (mine !== generation.current) return;
    setStatuses(s);
  }, [project]);

  useEffect(() => {
    let live = true;
    setStatuses(null);
    setError(null);
    load().catch((e) => live && !(e instanceof GateError) && setError(refusalText(e)));
    return () => {
      live = false;
    };
  }, [load]);

  /**
   * Runs one write, shows Core's refusal text when it is refused, and redraws from the read when it succeeds. A write
   * that ends after a switch to another project neither redraws nor shows its refusal there.
   */
  const write = async (act: () => Promise<unknown>) => {
    const at = project;
    setError(null);
    try {
      await act();
      changed.current?.();
      if (current.current !== at) return;
      await load();
    } catch (e) {
      if (current.current === at && !(e instanceof GateError)) setError(refusalText(e));
    }
  };

  return (
    <section aria-label="Statuses">
      <p className="m-0 mb-3 text-muted-foreground">
        <a href={formatRoute({ view: 'graph', tab: 'lifecycle' })} className="text-primary">
          The Lifecycle tab
        </a>{' '}
        shows how items move from one status to the next.
      </p>
      {error !== null && (
        <p role="alert" className="mb-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {statuses === null ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : (
        <>
          <h2 className="score-subheading m-0 mb-2">Custom statuses</h2>
          {statuses.custom.length === 0 && <p className="text-muted-foreground">This project declares no custom status.</p>}
          <ul className="m-0 mb-4 list-none p-0">
            {statuses.custom.map((c) => (
              <li key={c.status} data-custom={c.status} className="mb-2 flex flex-wrap items-center gap-3">
                <span className="score-ui min-w-0 break-words sm:w-48">{c.status}</span>
                <label className="flex items-center gap-1">
                  Baseline of {c.status}
                  <select
                    aria-label={`Baseline of ${c.status}`}
                    value={c.baseline}
                    onChange={(e) => void write(() => putStatus(project, c.status, e.target.value))}
                    className="rounded-control border border-border bg-surface-sunken px-2 py-1"
                  >
                    {statuses.minimum.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <button type="button" aria-label={`Remove ${c.status}`} onClick={() => void write(() => deleteStatus(project, c.status))} className="rounded-control border border-border px-2 py-1">
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form
            aria-label="Add a custom status"
            className="score-ui flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void write(async () => {
                await putStatus(project, name, baseline);
                setName('');
              });
            }}
          >
            <label className="flex min-w-0 flex-col gap-1">
              New status
              <input value={name} onChange={(e) => setName(e.target.value)} className="min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1" />
            </label>
            <label className="flex flex-col gap-1">
              Baseline
              <select value={baseline} onChange={(e) => setBaseline(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                {statuses.minimum.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <button type="submit" className="rounded-control border border-border px-3 py-1">
              Add status
            </button>
          </form>
        </>
      )}
    </section>
  );
}

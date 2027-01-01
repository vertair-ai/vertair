// The status strip on Tasks (Workflow moves into Tasks and Ontology, R1-R4 and R11). It replaces the Status checkboxes: one button
// per status, in the order given, with its number of items, and a press asks the page to hide or show that status's column. The
// page decides which statuses the strip gets, their numbers and what a press does; the strip makes no request and keeps no state.

export interface StripStatus {
  /** The status's name, as the board's column names it. */
  name: string;
  /** The number of cards in that column under the filters that are set. */
  count: number;
  /** Whether the column shows. */
  shown: boolean;
  /** For a project's own status, the built-in status it refines. */
  refines?: string;
}

export interface StatusStripProps {
  statuses: StripStatus[];
  /** The Parked filter is on: every status shows, so the buttons are disabled and the strip says why. */
  parked?: boolean;
  /** The buttons are disabled without a sentence, for example while the board loads again. */
  disabled?: boolean;
  onToggle: (name: string) => void;
}

export const PARKED_TEXT = 'Parked shows every status.';

export function StatusStrip({ statuses, parked = false, disabled = false, onToggle }: StatusStripProps) {
  const off = parked || disabled;
  return (
    <fieldset disabled={off} className="m-0 min-w-0 border-0 p-0" data-testid="status-strip">
      <legend className="mb-1 p-0">Status</legend>
      {parked && <p className="m-0 mb-1 text-[12px] text-muted-foreground">{PARKED_TEXT}</p>}
      <ul className="m-0 flex min-w-0 list-none flex-wrap gap-1.5 p-0">
        {statuses.map((s) => (
          <li key={s.name} className="min-w-0 max-w-full">
            <button
              type="button"
              aria-pressed={s.shown}
              disabled={off}
              onClick={() => onToggle(s.name)}
              data-status={s.name}
              className={`inline-flex max-w-full flex-wrap items-baseline gap-x-1.5 rounded-control border px-2 py-0.5 text-left text-[13px] disabled:cursor-not-allowed disabled:opacity-60 ${
                s.shown ? 'border-primary bg-surface text-foreground' : 'border-dashed border-border bg-surface-sunken text-muted-foreground'
              }`}
            >
              {/* The state without colour: a tick for a shown column, an empty circle and a struck-out name for a hidden one. */}
              <span aria-hidden="true" data-field="mark">
                {s.shown ? '✓' : '○'}
              </span>
              <span className={`break-all ${s.shown ? '' : 'line-through'}`}>{s.name}</span>
              <span className="tabular-nums" data-field="count">
                {s.count}
              </span>
              {s.refines !== undefined && (
                <span className="text-[12px] text-muted-foreground" data-field="refines">
                  refines {s.refines}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

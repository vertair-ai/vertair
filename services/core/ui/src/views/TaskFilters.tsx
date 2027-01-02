import { useRef, useState } from 'react';
import { Filter, X } from 'lucide-react';
import { Modal } from '../components/ui/Modal';

/** The filters of Tasks. A value that is absent means "all". */
export interface TaskFilterValues {
  project?: string;
  type?: string;
  prd?: string;
  feature?: string;
  mine: boolean;
  parked: boolean;
}

/** A choice of a select whose value is not the words a person reads. */
export interface TaskFilterChoice {
  value: string;
  label: string;
}

/** What each control offers, in the order the page gives. */
export interface TaskFilterChoices {
  projects: string[];
  types: string[];
  prds: TaskFilterChoice[];
  features: TaskFilterChoice[];
}

export interface TaskFiltersProps {
  values: TaskFilterValues;
  choices: TaskFilterChoices;
  /** The number of parked items, or `null` while it is not known. */
  parkedCount: number | null;
  /** One filter changed. `value` is `undefined` for "all". */
  onChange: <K extends keyof TaskFilterValues>(name: K, value: TaskFilterValues[K]) => void;
  /** The button "Clear filters". */
  onClear: () => void;
}

/** One active filter as the strip shows it: its words and the change that removes it. */
interface ActiveFilter {
  key: string;
  words: string;
  remove: () => void;
}

const select = 'max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1';
const control = 'flex min-w-0 max-w-full flex-col gap-1';
const chip = 'inline-flex min-w-0 max-w-full items-center gap-1 break-words rounded-control border border-border bg-surface px-2 py-0.5 text-[13px]';

/** The choices of a select, with the chosen value kept when the page no longer offers it. */
function withValue(options: TaskFilterChoice[], value: string | undefined): TaskFilterChoice[] {
  if (value === undefined || options.some((o) => o.value === value)) return options;
  return [...options, { value, label: value }];
}

const plain = (values: string[]): TaskFilterChoice[] => values.map((v) => ({ value: v, label: v }));
const labelOf = (options: TaskFilterChoice[], value: string) => options.find((o) => o.value === value)?.label ?? value;
const orAll = (value: string) => (value === '' ? undefined : value);

/**
 * The filters of Tasks (R7, R9, R10, R11): a button with a filter icon that opens a modal named "Filters" with Project,
 * Type, PRD, Feature, "Assigned to me" and "Parked". Beside the icon the strip names the chosen project and, while the
 * modal is closed, each active filter in words with a button that removes it, and "Clear filters" when one is set.
 * Project and Status do not count as set filters: the strip names the project, and the status strip shows the statuses.
 * Each choice calls `onChange` at once; which choices exist and what a change clears is the page's part. The component
 * keeps only whether the modal is open, and it is closed when the page opens.
 */
export function TaskFilters({ values, choices, parkedCount, onChange, onClear }: TaskFiltersProps) {
  const [open, setOpen] = useState(false);
  const icon = useRef<HTMLButtonElement>(null);

  const prds = withValue(choices.prds, values.prd);
  const features = withValue(choices.features, values.feature);
  const types = withValue(plain(choices.types), values.type);
  const projects = withValue(plain(choices.projects), values.project);

  const active: ActiveFilter[] = [];
  if (values.type !== undefined) active.push({ key: 'type', words: `Type: ${values.type}`, remove: () => onChange('type', undefined) });
  if (values.prd !== undefined) active.push({ key: 'prd', words: `PRD: ${labelOf(prds, values.prd)}`, remove: () => onChange('prd', undefined) });
  if (values.feature !== undefined) active.push({ key: 'feature', words: `Feature: ${labelOf(features, values.feature)}`, remove: () => onChange('feature', undefined) });
  if (values.mine) active.push({ key: 'mine', words: 'Assigned to me', remove: () => onChange('mine', false) });
  if (values.parked) active.push({ key: 'parked', words: 'Parked', remove: () => onChange('parked', false) });

  const count = active.length;
  const name = count === 0 ? 'Filters' : `Filters, ${count} set`;
  // The pressed button goes away with its filter, so the focus goes to the icon rather than to the page.
  const thenFocusIcon = (change: () => void) => () => {
    change();
    icon.current?.focus();
  };

  return (
    <div data-testid="task-filters" className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <button
        ref={icon}
        type="button"
        aria-label={name}
        onClick={() => setOpen(true)}
        className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface px-2 text-foreground outline-none hover:border-primary focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Filter aria-hidden="true" className="h-4 w-4" />
        <span>Filters</span>
        {count > 0 && (
          <span aria-hidden="true" className="rounded-control bg-primary px-1.5 text-[12px] tabular-nums text-primary-foreground">
            {count}
          </span>
        )}
      </button>
      {values.project !== undefined && (
        <span data-field="filters-project" className="min-w-0 max-w-full break-words">
          Project: {values.project}
        </span>
      )}
      {!open && active.length > 0 && (
        <>
          <ul aria-label="Active filters" className="m-0 flex min-w-0 max-w-full list-none flex-wrap gap-2 p-0">
            {active.map((f) => (
              <li key={f.key} className={chip}>
                <span className="min-w-0 break-words">{f.words}</span>
                <button
                  type="button"
                  aria-label={`Remove ${f.words}`}
                  onClick={thenFocusIcon(f.remove)}
                  className="inline-flex shrink-0 cursor-pointer items-center rounded-control border-0 bg-transparent p-0.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={thenFocusIcon(onClear)}
            className="h-8 shrink-0 cursor-pointer rounded-control border border-border bg-transparent px-3 text-[13px] text-foreground underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Clear filters
          </button>
        </>
      )}
      <Modal title="Filters" open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 max-w-full flex-col gap-3">
          <label className={control}>
            Project
            <select value={values.project ?? ''} onChange={(e) => onChange('project', orAll(e.target.value))} className={select}>
              {values.project === undefined && <option value="">All</option>}
              {projects.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className={control}>
            Type
            <select value={values.type ?? ''} onChange={(e) => onChange('type', orAll(e.target.value))} className={select}>
              <option value="">All</option>
              {types.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className={control}>
            PRD
            <select value={values.prd ?? ''} onChange={(e) => onChange('prd', orAll(e.target.value))} className={select}>
              <option value="">All</option>
              {prds.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className={control}>
            Feature
            <select value={values.feature ?? ''} onChange={(e) => onChange('feature', orAll(e.target.value))} className={select}>
              <option value="">All</option>
              {features.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={values.mine} onChange={(e) => onChange('mine', e.target.checked)} />
            Assigned to me
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={values.parked} onChange={(e) => onChange('parked', e.target.checked)} />
            <span>
              Parked{parkedCount !== null && <span className="tabular-nums"> ({parkedCount})</span>}
            </span>
          </label>
        </div>
      </Modal>
    </div>
  );
}

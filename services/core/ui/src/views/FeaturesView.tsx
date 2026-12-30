import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { GateError } from '../platform/api';
import { readFeatures, type Feature, type FeaturePrd, type FeatureState, type Features } from '../platform/features';
import { refusalText } from '../platform/library';
import { readPrdRequestProjects } from '../platform/prdRequests';
import { onWorkItemChanged } from '../platform/workItems';
import { formatRoute, type Route } from '../route';
import { ReshapeForm } from '../components/ReshapeForm';
import { button } from '../components/WorkItemModal';

type FeaturesRoute = Extract<Route, { view: 'features' }>;

/** The value of the "No PRD" choice, as the fragment writes it. */
const NONE = 'none';

/** The groups in their order, with their headings (Features View REQ-11). */
const GROUPS: { state: FeatureState; label: string }[] = [
  { state: 'planned', label: 'Planned' },
  { state: 'in-progress', label: 'In progress' },
  { state: 'delivered', label: 'Delivered' },
];

// The chosen group button: the shared button with its one background swapped, since two
// background classes in one string are decided by the stylesheet's order, not the string's.
const chosenButton = `${button.replace('bg-transparent', 'bg-inverse')} text-on-inverse`;
const select = 'w-fit max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1';

/** What the feature modal needs of the view (Reshape Features REQ-16): the project shown, and whether the person may request. */
export interface ReshapeContext {
  project: string | null;
  mayRequest: boolean;
}

const NO_CONTEXT: ReshapeContext = { project: null, mayRequest: false };
let reshapeContext = NO_CONTEXT;
const contextListeners = new Set<() => void>();

function publishContext(next: ReshapeContext) {
  if (next.project === reshapeContext.project && next.mayRequest === reshapeContext.mayRequest) return;
  reshapeContext = next;
  for (const l of contextListeners) l();
}

/** The project that the Features view shows and whether the person may request a merge or a split for it; for the feature modal. */
export function useReshapeContext(): ReshapeContext {
  return useSyncExternalStore(
    (l) => {
      contextListeners.add(l);
      return () => void contextListeners.delete(l);
    },
    () => reshapeContext,
  );
}

/** Whether a merge or a split may be requested for a feature: it is Planned and not replaced (REQ-16). */
export function reshapeable(f: Pick<Feature, 'state' | 'replaced'>): boolean {
  return f.state === 'planned' && !f.replaced;
}

/** "3 of 5 stories done", "1 of 1 story done" or "No stories". */
function storiesText({ done, total }: Feature['stories']): string {
  if (total === 0) return 'No stories';
  return `${done} of ${total} ${total === 1 ? 'story' : 'stories'} done`;
}

/** The text of the shipped mark: whether this install runs the release, when Core knows it. */
export function shippedText(shipped: NonNullable<Feature['shippedIn']>): string {
  if (shipped.runsHere === true) return `Shipped in ${shipped.version}, running here`;
  if (shipped.runsHere === false) return `Shipped in ${shipped.version}, not yet running here`;
  return `Shipped in ${shipped.version}`;
}

/** One card: the name opens the feature's modal (`open`), the PRD's title opens the PRD in the document modal (`doc`). */
function FeatureCard({ feature, prd, route, choice }: { feature: Feature; prd: FeaturePrd | undefined; route: FeaturesRoute; choice?: Choice }) {
  const box = choice !== undefined && reshapeable(feature);
  return (
    <li data-feature={feature.key} className="min-w-0 break-words rounded-control border border-border bg-surface p-2">
      {box && (
        <input
          type="checkbox"
          aria-label={`Choose ${feature.name}`}
          checked={choice.chosen.includes(feature.key)}
          onChange={() => choice.toggle(feature.key)}
          className="mr-2 align-middle"
        />
      )}
      <a href={formatRoute({ ...route, open: feature.key })} data-field="name" className="score-ui text-primary">
        {feature.name}
      </a>
      <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-muted-foreground">
        {feature.prd === null ? (
          <span data-field="prd">No PRD</span>
        ) : (
          <a href={formatRoute({ ...route, doc: feature.prd })} data-field="prd" className="text-primary">
            {prd?.title ?? feature.prd}
          </a>
        )}
        <span data-field="stories">{storiesText(feature.stories)}</span>
      </span>
      {(feature.needsAttention || feature.shippedIn !== null || feature.replaced) && (
        <span className="mt-1 flex flex-wrap gap-1 text-[12px]">
          {feature.needsAttention && (
            <span data-mark="attention" className="rounded-control border border-destructive px-1.5 text-destructive">
              Needs attention
            </span>
          )}
          {feature.shippedIn !== null && (
            <span data-mark="shipped" className="rounded-control border border-border px-1.5">
              {shippedText(feature.shippedIn)}
            </span>
          )}
          {feature.replaced && (
            <span data-mark="replaced" className="rounded-control border border-border px-1.5 text-muted-foreground">
              Replaced
            </span>
          )}
        </span>
      )}
    </li>
  );
}

/** The selection of a merge, while it is on: the chosen keys, and the change of one. */
interface Choice {
  chosen: string[];
  toggle: (key: string) => void;
}

function CardList({ features, prds, route, label, choice }: { features: Feature[]; prds: Map<string, FeaturePrd>; route: FeaturesRoute; label: string; choice?: Choice }) {
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-col gap-2 p-0">
      {features.map((f) => (
        <FeatureCard key={f.key} feature={f} prd={f.prd === null ? undefined : prds.get(f.prd)} route={route} choice={choice} />
      ))}
    </ul>
  );
}

/**
 * The Features view (Features View REQ-11): a project's features in the groups Planned, In progress and Delivered, with
 * the PRD filter, the replaced features on request and the marks. It shows; it offers no control that sets a state.
 * A person who may request gets "Merge features" (Reshape Features REQ-16): it turns on the selection, a checkbox on each
 * Planned card that is not replaced, and "Continue" opens the merge form once two are chosen. The choice and the open form
 * live in the view, never in the address; a change of the project ends them, a change of the group or the filter keeps them.
 */
export function FeaturesView({ route, go }: { route: FeaturesRoute; go: (next: Route) => void }) {
  const [data, setData] = useState<Features | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [listOpen, setListOpen] = useState(false);
  const again = useCallback(() => setReads((n) => n + 1), []);
  // The projects for which the person may request (REQ-16); null while the read loads and when it fails.
  const [allowed, setAllowed] = useState<Set<string> | null>(null);
  // Null while the selection is off; the chosen keys, in the order of choosing, while it is on.
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [merging, setMerging] = useState(false);
  // Where the focus goes after the next render, so that the keyboard never lands on a control that went away.
  const focusNext = useRef<'selection' | 'continue' | 'merge' | null>(null);
  const selectionBar = useRef<HTMLDivElement>(null);
  const continueButton = useRef<HTMLButtonElement>(null);
  const mergeButton = useRef<HTMLButtonElement>(null);

  // A new project shows "Loading features…"; a read again after a change in a modal keeps the cards on the screen.
  // It also ends the selection and the merge form.
  useEffect(() => {
    setData(null);
    setChosen(null);
    setMerging(false);
  }, [route.project]);
  useEffect(() => {
    let live = true;
    readPrdRequestProjects().then(
      (list) => live && setAllowed(new Set(list.filter((p) => p.reason === null).map((p) => p.project))),
      () => live && setAllowed(null),
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => onWorkItemChanged(again), [again]);
  useEffect(() => {
    let live = true;
    setError(null);
    readFeatures(route.project).then(
      (d) => live && setData(d),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [route.project, reads]);

  const set = (patch: Partial<FeaturesRoute>) => go({ ...route, ...patch });
  const prds = useMemo(() => new Map((data?.prds ?? []).map((p) => [p.id, p])), [data]);
  // While "Show replaced features" is off, a replaced feature stands in no group, list or number.
  const shown = useMemo(() => (data?.features ?? []).filter((f) => route.replaced === true || !f.replaced), [data, route.replaced]);
  const hasNoPrd = shown.some((f) => f.prd === null);
  // A value that is no choice counts as "All".
  const prd = route.prd === NONE ? (hasNoPrd ? NONE : undefined) : route.prd !== undefined && prds.has(route.prd) ? route.prd : undefined;
  const filtered = shown.filter((f) => prd === undefined || (prd === NONE ? f.prd === null : f.prd === prd));
  const withoutStatus = filtered.filter((f) => f.state === null);
  // The stories without a feature have no PRD, so the filter leaves them alone; it applies to the unreadable tables.
  const unreadable = (data?.unreadable ?? []).filter((u) => prd === undefined || u.prd === prd);
  const group: FeatureState = route.group ?? 'in-progress';
  const project = data?.project ?? null;
  const mayRequest = project !== null && allowed !== null && allowed.has(project);
  useEffect(() => publishContext({ project, mayRequest }), [project, mayRequest]);
  useEffect(() => () => publishContext(NO_CONTEXT), []);
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (target === 'selection') selectionBar.current?.focus();
    else if (target === 'continue') continueButton.current?.focus();
    else if (target === 'merge') mergeButton.current?.focus();
  });
  // A chosen feature that left the list, or is no longer one that may be chosen, does not count.
  const chosenFeatures = (data?.features ?? []).filter((f) => chosen?.includes(f.key) && reshapeable(f));
  const choice: Choice | undefined =
    chosen === null || merging ? undefined : { chosen, toggle: (key) => setChosen((c) => (c === null ? c : c.includes(key) ? c.filter((k) => k !== key) : [...c, key])) };
  const leave = (target: 'merge') => {
    focusNext.current = target;
    setChosen(null);
    setMerging(false);
  };

  return (
    <div className="px-4 py-6 md:px-6">
      {/* The feature modal puts the focus here when it closes with no control to give it back to (REQ-12). */}
      <h1 id="features-heading" tabIndex={-1} className="score-title m-0 mb-4 outline-none">
        Features
      </h1>
      {error !== null && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          <span>{error}</span>
          <button type="button" onClick={again} className={`${button} shrink-0`}>
            Try again
          </button>
        </div>
      )}
      {data === null && error === null && <p className="text-muted-foreground">Loading features…</p>}
      {data !== null && (
        <>
          <div className="score-ui mb-4 flex flex-wrap items-end gap-4">
            {data.projects.length > 1 && project !== null && (
              <label className="flex min-w-0 max-w-full flex-col gap-1">
                Project
                <select value={project} onChange={(e) => go({ view: 'features', project: e.target.value, group: route.group, replaced: route.replaced })} className={select}>
                  {data.projects.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              PRD
              <select value={prd ?? ''} onChange={(e) => set({ prd: e.target.value === '' ? undefined : e.target.value })} className={select}>
                <option value="">All</option>
                {data.prds.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
                {hasNoPrd && <option value={NONE}>No PRD</option>}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={route.replaced === true} onChange={(e) => set({ replaced: e.target.checked ? true : undefined })} />
              Show replaced features
            </label>
            {mayRequest && chosen === null && (
              <button
                ref={mergeButton}
                type="button"
                onClick={() => {
                  focusNext.current = 'selection';
                  setChosen([]);
                }}
                className={button}
              >
                Merge features
              </button>
            )}
          </div>
          {mayRequest && chosen !== null && !merging && (
            <div ref={selectionBar} role="group" aria-label="Merge selection" tabIndex={-1} className="mb-4 flex min-w-0 flex-wrap items-center gap-3 rounded-control border border-border px-3 py-2 outline-none">
              <span role="status" data-field="chosen" className="min-w-0 break-words">
                {chosenFeatures.length === 0
                  ? 'Choose the planned features to merge.'
                  : chosenFeatures.length === 1
                    ? '1 feature chosen'
                    : `${chosenFeatures.length} features chosen`}
              </span>
              <button
                ref={continueButton}
                type="button"
                disabled={chosenFeatures.length < 2}
                onClick={() => setMerging(true)}
                className={button}
              >
                Continue
              </button>
              <button type="button" onClick={() => leave('merge')} className={button}>
                Cancel
              </button>
            </div>
          )}
          {mayRequest && project !== null && chosen !== null && merging && (
            <div className="mb-4 min-w-0 max-w-[40rem]">
              <ReshapeForm
                action="merge"
                project={project}
                features={chosenFeatures}
                taskLink={(id) => formatRoute({ ...route, item: id })}
                onCancel={() => {
                  focusNext.current = 'continue';
                  setMerging(false);
                }}
                onDone={() => leave('merge')}
              />
            </div>
          )}
          {unreadable.map((u) => (
            <p key={u.prd} role="status" data-unreadable={u.prd} className="mb-2 rounded-control border border-border px-3 py-2">
              The capability table of {prds.get(u.prd)?.title ?? u.prd} cannot be read: {u.reason}. Features that have no specification yet may be missing.
            </p>
          ))}
          {data.storiesWithoutFeature > 0 && (
            <p className="mb-4">
              <a href={formatRoute({ view: 'tasks', project: project ?? undefined, type: 'story', mine: false, feature: NONE })} data-field="without-feature" className="text-primary">
                {data.storiesWithoutFeature === 1 ? '1 story names no feature' : `${data.storiesWithoutFeature} stories name no feature`}
              </a>
            </p>
          )}
          {data.features.length === 0 ? (
            <p className="text-muted-foreground">This project has no features.</p>
          ) : filtered.length === 0 ? (
            <p className="text-muted-foreground">No feature matches this filter.</p>
          ) : (
            <>
              {/* Below 768 pixels one group shows at a time, and these buttons choose it. */}
              <div role="group" aria-label="Group" className="mb-4 flex flex-wrap gap-2 md:hidden">
                {GROUPS.map((g) => (
                  <button
                    key={g.state}
                    type="button"
                    aria-pressed={group === g.state}
                    onClick={() => set({ group: g.state === 'in-progress' ? undefined : g.state })}
                    className={group === g.state ? chosenButton : button}
                  >
                    {g.label} {filtered.filter((f) => f.state === g.state).length}
                  </button>
                ))}
              </div>
              <div className="grid gap-6 md:grid-cols-3">
                {GROUPS.map((g) => {
                  const cards = filtered.filter((f) => f.state === g.state);
                  return (
                    <section key={g.state} data-group={g.state} aria-labelledby={`features-${g.state}`} className={`min-w-0 ${group === g.state ? '' : 'hidden md:block'}`}>
                      <h2 id={`features-${g.state}`} className="score-ui m-0 mb-2">
                        {g.label}{' '}
                        <span data-field="count" className="tabular-nums">
                          {cards.length}
                        </span>
                      </h2>
                      <CardList features={cards} prds={prds} route={route} label={g.label} choice={choice} />
                    </section>
                  );
                })}
              </div>
              {withoutStatus.length > 0 && (
                <div className="mt-6">
                  <p className="m-0 mb-2 flex flex-wrap items-center gap-3">
                    <span data-field="without-status">
                      {withoutStatus.length === 1 ? '1 feature has no stories and no document status' : `${withoutStatus.length} features have no stories and no document status`}
                    </span>
                    <button type="button" aria-expanded={listOpen} onClick={() => setListOpen((o) => !o)} className={button}>
                      {listOpen ? 'Hide them' : 'List them'}
                    </button>
                  </p>
                  {listOpen && <CardList features={withoutStatus} prds={prds} route={route} label="Features without a status" />}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

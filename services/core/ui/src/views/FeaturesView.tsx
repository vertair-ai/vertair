import { useCallback, useEffect, useMemo, useState } from 'react';
import { GateError } from '../platform/api';
import { readFeatures, type Feature, type FeaturePrd, type FeatureState, type Features } from '../platform/features';
import { refusalText } from '../platform/library';
import { onWorkItemChanged } from '../platform/workItems';
import { formatRoute, type Route } from '../route';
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
function FeatureCard({ feature, prd, route }: { feature: Feature; prd: FeaturePrd | undefined; route: FeaturesRoute }) {
  return (
    <li data-feature={feature.key} className="rounded-control border border-border bg-surface p-2">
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

function CardList({ features, prds, route, label }: { features: Feature[]; prds: Map<string, FeaturePrd>; route: FeaturesRoute; label: string }) {
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-col gap-2 p-0">
      {features.map((f) => (
        <FeatureCard key={f.key} feature={f} prd={f.prd === null ? undefined : prds.get(f.prd)} route={route} />
      ))}
    </ul>
  );
}

/**
 * The Features view (Features View REQ-11): a project's features in the groups Planned, In progress and Delivered, with
 * the PRD filter, the replaced features on request and the marks. It shows; it offers no control that sets a state.
 */
export function FeaturesView({ route, go }: { route: FeaturesRoute; go: (next: Route) => void }) {
  const [data, setData] = useState<Features | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [listOpen, setListOpen] = useState(false);
  const again = useCallback(() => setReads((n) => n + 1), []);

  // A new project shows "Loading features…"; a read again after a change in a modal keeps the cards on the screen.
  useEffect(() => setData(null), [route.project]);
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
          </div>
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
                      <CardList features={cards} prds={prds} route={route} label={g.label} />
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

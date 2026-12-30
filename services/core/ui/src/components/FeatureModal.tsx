import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { readFeature, type FeatureCause, type FeatureDetail, type FeatureState, type FeatureStory } from '../platform/features';
import { refusalText } from '../platform/library';
import { onWorkItemChanged } from '../platform/workItems';
import { formatRoute, type Route } from '../route';
import { reshapeable, shippedText, useReshapeContext } from '../views/FeaturesView';
import { ReshapeForm } from './ReshapeForm';
import { button, FOCUSABLE, tokensText } from './WorkItemModal';

type FeaturesRoute = Extract<Route, { view: 'features' }>;

/** What a key that Core does not know shows (Features View REQ-12). */
export const NOT_LISTED_TEXT = 'This feature is not in the list now.';

const STATE_LABELS: Record<FeatureState, string> = { planned: 'Planned', 'in-progress': 'In progress', delivered: 'Delivered' };

const CAUSE_LABELS: Record<FeatureCause['kind'], string> = { 'open-decision': 'Open decision', blocked: 'Blocked', 'failed-check': 'Failed check' };

/** `stale` is why a later read of the shown feature failed; the feature stays on the screen. */
type Read = { state: 'loading' } | { state: 'ok'; feature: FeatureDetail; stale?: string } | { state: 'missing' } | { state: 'failed'; message: string };

/**
 * The control that opened the feature modal: the feature modal's own, apart from the work item modal's (REQ-12). The modal
 * stays mounted while a link inside it opens another feature, so the first opener is kept for the last close.
 */
let opener: HTMLElement | null = null;

const link = 'text-primary underline';

function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-1">
      <h3 className="score-label m-0 uppercase text-muted-foreground">{label}</h3>
      {children}
    </section>
  );
}

/** One story of the task report: its status and subtasks, its open decisions, its pull requests and its last check's verdict. */
function StoryEntry({ story, itemLink }: { story: FeatureStory; itemLink: (id: string) => string }) {
  return (
    <li data-story={story.id} className="rounded-control border border-border bg-surface-sunken p-2">
      <p className="m-0 flex flex-wrap gap-x-3">
        <a href={itemLink(story.id)} className={link}>
          {story.name}
        </a>
        <span data-field="status" className="text-muted-foreground">
          {story.status}
        </span>
      </p>
      {story.subtasks.length > 0 && (
        <ul aria-label={`Subtasks of ${story.name}`} className="m-0 mt-1 flex list-none flex-col gap-0.5 pl-4 text-[13px]">
          {story.subtasks.map((s) => (
            <li key={s.id} data-subtask={s.id} className="flex flex-wrap gap-x-3">
              <a href={itemLink(s.id)} className={link}>
                {s.name}
              </a>
              <span data-field="status" className="text-muted-foreground">
                {s.status}
              </span>
            </li>
          ))}
        </ul>
      )}
      {story.decisions.length > 0 && (
        <ul aria-label={`Open decisions of ${story.name}`} className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-[13px]">
          {story.decisions.map((d) => (
            <li key={d.id} data-decision={d.id}>
              Open decision:{' '}
              <a href={itemLink(d.id)} className={link}>
                {d.name}
              </a>
            </li>
          ))}
        </ul>
      )}
      {story.pullRequests.length > 0 && (
        <ul aria-label={`Pull requests of ${story.name}`} className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-[13px]">
          {story.pullRequests.map((pr) => (
            <li key={pr.url}>
              <a href={pr.url} target="_blank" rel="noreferrer" className={`${link} break-all`}>
                {pr.url}
              </a>
            </li>
          ))}
        </ul>
      )}
      {story.check !== null && (
        <p data-field="check" className="m-0 mt-1 text-[13px]">
          Last check:{' '}
          <a href={itemLink(story.check.id)} className={link}>
            {story.check.verdict}
          </a>
        </p>
      )}
    </li>
  );
}

function FeatureLinks({ label, field, features, featureLink }: { label: string; field: string; features: FeatureDetail['replaces']; featureLink: (key: string) => string }) {
  if (features.length === 0) return null;
  return (
    <p data-field={field} className="m-0">
      {label}:{' '}
      {features.map((f, i) => (
        <span key={f.key}>
          {i > 0 && ', '}
          <a href={featureLink(f.key)} className={link}>
            {f.name}
          </a>
        </span>
      ))}
    </p>
  );
}

/**
 * "Split feature" and its form (Reshape Features REQ-16), for a Planned feature that is not replaced and a person who may
 * request. The form opens inside the modal; the modal's Escape and focus rules stay as they are.
 */
function Split({ feature, route }: { feature: FeatureDetail; route: FeaturesRoute }) {
  const { project, mayRequest } = useReshapeContext();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (!open && back.current) {
      back.current = false;
      opener.current?.focus();
    }
  }, [open]);
  if (!mayRequest || project === null || !reshapeable(feature)) return null;
  const close = () => {
    back.current = true;
    setOpen(false);
  };
  return open ? (
    <ReshapeForm
      action="split"
      project={project}
      features={[{ key: feature.key, name: feature.name }]}
      taskLink={(id) => formatRoute({ ...route, item: id })}
      onCancel={close}
      onDone={close}
    />
  ) : (
    <div>
      <button ref={opener} type="button" onClick={() => setOpen(true)} className={button}>
        Split feature
      </button>
    </div>
  );
}

/** The parts of REQ-12 in their order; a part without content does not show, except the specification and the stories. */
function Details({ feature, route }: { feature: FeatureDetail; route: FeaturesRoute }) {
  const itemLink = (id: string) => formatRoute({ ...route, item: id });
  const docLink = (id: string) => formatRoute({ ...route, doc: id });
  const featureLink = (key: string) => formatRoute({ ...route, open: key });
  const marks = feature.needsAttention || feature.shippedIn !== null || feature.replaced;
  return (
    <>
      <p data-field="state" className="m-0">
        {feature.state !== null && <span className="font-semibold">{STATE_LABELS[feature.state]}. </span>}
        {feature.stateReason}
      </p>
      {marks && (
        <p data-field="marks" className="m-0 flex flex-wrap gap-1 text-[12px]">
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
        </p>
      )}
      {feature.causes.length > 0 && (
        <ul aria-label="Causes" data-field="causes" className="m-0 flex list-none flex-col gap-0.5 p-0 text-destructive">
          {feature.causes.map((c) => (
            <li key={`${c.kind}:${c.item.id}`} data-cause={c.kind}>
              {CAUSE_LABELS[c.kind]}:{' '}
              <a href={itemLink(c.item.id)} className={link}>
                {c.item.name}
              </a>
            </li>
          ))}
        </ul>
      )}
      <p data-field="documents" className="m-0 flex flex-wrap gap-x-4">
        {feature.document === null ? (
          <span data-field="specification">No specification yet</span>
        ) : (
          <a href={docLink(feature.document.id)} data-field="specification" className={link}>
            Specification
          </a>
        )}
        {feature.prd !== null && (
          <a href={docLink(feature.prd)} data-field="prd" className={link}>
            PRD
          </a>
        )}
      </p>
      <FeatureLinks label="Replaces" field="replaces" features={feature.replaces} featureLink={featureLink} />
      <FeatureLinks label="Replaced by" field="replaced-by" features={feature.replacedBy} featureLink={featureLink} />
      <Part label="Stories">
        {feature.storyList.length === 0 ? (
          <p className="m-0 text-muted-foreground">No stories</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {feature.storyList.map((s) => (
              <StoryEntry key={s.id} story={s} itemLink={itemLink} />
            ))}
          </ul>
        )}
      </Part>
      {feature.tokens !== null && (
        <p data-field="tokens" className="m-0 text-[13px] text-muted-foreground">
          {tokensText(feature.tokens, false)}
        </p>
      )}
    </>
  );
}

/**
 * The feature modal (Features View REQ-12, REQ-13): one dialog over the Features view, for the fragment's `open`. It stays
 * mounted while `open` changes, and a late answer for an earlier key never shows. `covered` is true while a layer above it is
 * open, the search panel or the work item modal: it is then inert, ignores Escape and takes no focus. It closes by its button
 * and by Escape, never by a click outside.
 */
export function FeatureModal({ featureKey, route, covered, onClose }: { featureKey: string; route: FeaturesRoute; covered: boolean; onClose: () => void }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const latest = useRef(0);
  const live = useRef(true);
  const coveredNow = useRef(covered);
  coveredNow.current = covered;

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const feature = await readFeature(featureKey);
      if (!live.current || mine !== latest.current) return;
      setRead({ state: 'ok', feature });
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      if (e instanceof ApiError && e.status === 404) {
        setRead({ state: 'missing' });
        return;
      }
      const message = refusalText(e);
      setRead((r) => (r.state === 'ok' ? { ...r, stale: message } : { state: 'failed', message }));
    }
  }, [featureKey]);

  // A new key starts from "Loading…", with the focus on the dialog; a read again after a change keeps the feature on the screen.
  const shownKey = useRef(featureKey);
  useEffect(() => {
    live.current = true;
    if (shownKey.current !== featureKey) {
      shownKey.current = featureKey;
      setRead({ state: 'loading' });
      if (!coveredNow.current) dialog.current?.focus();
    }
    void load();
    return () => {
      live.current = false;
    };
  }, [featureKey, load]);
  // A change in the work item modal reads the feature again (REQ-12), as the view behind does.
  useEffect(() => onWorkItemChanged(() => void load()), [load]);

  // Below a layer the modal is out of reach. A browser refuses focus inside an inert tree, so `inert` changes in a layout
  // effect, before the passive cleanup of the layer above gives the focus back to the control inside this modal that opened it.
  useLayoutEffect(() => {
    root.current?.toggleAttribute('inert', covered);
  }, [covered]);

  // Focus moves in when the modal opens, and the control that opened it is kept. An address that opens several layers at once
  // gives no opener: the modal then opens covered, and the focus is the top layer's.
  useLayoutEffect(() => {
    if (coveredNow.current) return;
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body ? active : null;
    dialog.current?.focus();
  }, []);
  // When the layer above closes and gives the focus to nothing inside this modal, the modal takes it. That layer's passive
  // cleanup runs before this effect.
  useEffect(() => {
    if (covered) return;
    if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, [covered]);
  // On close the focus goes back to the opener while the page still has it, and otherwise to the view's heading.
  useEffect(
    () => () => {
      const target = opener?.isConnected ? opener : document.getElementById('features-heading');
      opener = null;
      if (target !== null && target.closest('[inert]') === null) target.focus();
    },
    [],
  );

  // Escape closes the modal only while it is the top layer: the layers above listen on `document` too.
  useEffect(() => {
    if (covered) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [covered, onClose]);

  // Tab stays inside the dialog, as the view behind is inert while it is open.
  const trap = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || dialog.current === null) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === dialog.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const feature = read.state === 'ok' ? read.feature : null;
  const title = read.state === 'missing' ? NOT_LISTED_TEXT : (feature?.name ?? 'Feature');

  return (
    // The layers from below: the view, this modal (z-30), the document modal (z-35), the search panel (z-40), the work item modal (z-50).
    <div ref={root} className="fixed inset-0 z-30 flex items-start justify-center overflow-y-auto bg-foreground/30 p-2 sm:p-6">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="feature-title"
        tabIndex={-1}
        onKeyDown={trap}
        className="flex max-h-full w-full max-w-[760px] flex-col gap-4 overflow-y-auto rounded-container border border-border bg-surface p-4 outline-none [box-shadow:var(--shadow-dialog)] sm:p-5"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id="feature-title" className="score-title m-0 min-w-0 break-words">
            {title}
          </h2>
          <button type="button" onClick={onClose} className={`${button} shrink-0`}>
            Close
          </button>
        </div>
        {read.state === 'loading' && <p className="m-0 text-muted-foreground">Loading…</p>}
        {(read.state === 'failed' || (read.state === 'ok' && read.stale !== undefined)) && (
          <div className="flex items-center gap-3">
            <p role="alert" className="m-0 text-destructive">
              {read.state === 'failed' ? read.message : read.stale}
            </p>
            <button type="button" onClick={() => void load()} className={button}>
              Read again
            </button>
          </div>
        )}
        {feature !== null && <Details feature={feature} route={route} />}
        {/* Keyed by the feature, so a link to another feature closes an open form and its request's id. */}
        {feature !== null && <Split key={feature.key} feature={feature} route={route} />}
      </div>
    </div>
  );
}

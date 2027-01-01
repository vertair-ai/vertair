import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * The open thing (Chat on every page, REQ-07): which work item, document or feature the person has open, for the reference that
 * each of their messages carries. A small module store, like the question signal, so that each layer reports itself and the chat
 * reads the result without a provider between them.
 */

/** A thing as the page shows it: only its kind, id and title, a work item's type, and a document's unsaved state. */
export type OpenThing =
  | { kind: 'work-item'; id: string; title: string; type: string }
  | { kind: 'document'; id: string; title: string; unsaved: boolean }
  | { kind: 'feature'; id: string; title: string };

/** The layers that report, the topmost first: the Documents view is last, as every modal stands over it. */
export const LAYERS = ['work-item', 'document', 'feature', 'documents-view'] as const;
export type Layer = (typeof LAYERS)[number];

/** Each layer's report and who made it, so that a late cleanup of one modal cannot take away the report of the next. */
const reports = new Map<Layer, { owner: object; thing: OpenThing | null }>();
const listeners = new Set<() => void>();
let current: OpenThing | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The topmost layer that reports decides. A layer that reports null, a thing that is missing, failed or still loads, has no
 * title on the page, and it hides what is below it.
 */
function topmost(): OpenThing | null {
  for (const layer of LAYERS) {
    const report = reports.get(layer);
    if (report !== undefined) return report.thing;
  }
  return null;
}

function changed() {
  current = topmost();
  for (const listener of [...listeners]) listener();
}

/** The key of a thing, so that a new object with the same values is no change. */
const keyOf = (thing: OpenThing | null) => (thing === null ? 'null' : JSON.stringify(thing));

/**
 * Reports `thing` as the content of `layer` while the caller is mounted: null while the layer shows no title, because its thing
 * is missing, failed to load or still loads. The report ends when the caller unmounts. The Documents view, which stays mounted
 * while hidden, reports null while it is not active.
 */
export function useReportOpen(layer: Layer, thing: OpenThing | null): void {
  const owner = useRef({});
  const key = keyOf(thing);
  useEffect(() => {
    const me = owner.current;
    reports.set(layer, { owner: me, thing: JSON.parse(key) as OpenThing | null });
    changed();
    return () => {
      if (reports.get(layer)?.owner !== me) return;
      reports.delete(layer);
      changed();
    };
  }, [layer, key]);
}

/** The thing that the page has open now, the topmost layer's, or null. */
export function useOpenThing(): OpenThing | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}

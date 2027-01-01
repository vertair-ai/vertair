import { useEffect, useSyncExternalStore } from 'react';

/**
 * The question signal (Chat on every page, REQ-01): how many blocking questions are open now. The Chat button and its
 * panel hide while any is. A counter in a small module store, so that any component can report one and the dock can
 * read it without a provider between them.
 */
let open = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function change(by: number) {
  open += by;
  for (const listener of [...listeners]) listener();
}

/** Reports one blocking question while `open` is true, and ends the report when it turns false or the caller unmounts. */
export function useOpenQuestion(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    change(1);
    return () => change(-1);
  }, [open]);
}

/** True while any blocking question is open. */
export function useQuestionOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open > 0,
    () => false,
  );
}

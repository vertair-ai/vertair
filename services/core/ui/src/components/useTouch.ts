import { useSyncExternalStore } from 'react';

/** A screen whose main pointer is a finger. */
const COARSE = '(pointer: coarse)';

function query(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(COARSE) : null;
}

function subscribe(listener: () => void): () => void {
  const list = query();
  if (list === null || typeof list.addEventListener !== 'function') return () => {};
  list.addEventListener('change', listener);
  return () => list.removeEventListener('change', listener);
}

/** Whether the main pointer is coarse (a touch screen), following its changes. A missing `matchMedia` counts as a mouse. */
export function useTouch(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false,
  );
}

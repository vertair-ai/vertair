import { useSyncExternalStore } from 'react';

/** Tailwind's `md` breakpoint: a window under 768 pixels wide is narrow, and the chat panel then fills it. */
const WIDE = '(min-width: 768px)';

function query(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(WIDE) : null;
}

function subscribe(listener: () => void): () => void {
  const list = query();
  if (list === null || typeof list.addEventListener !== 'function') return () => {};
  list.addEventListener('change', listener);
  return () => list.removeEventListener('change', listener);
}

/** Whether the window is at least 768 pixels wide, following its changes. A missing `matchMedia` counts as wide. */
export function useWide(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? true,
    () => true,
  );
}

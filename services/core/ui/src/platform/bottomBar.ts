import { useEffect, useSyncExternalStore } from 'react';

/**
 * The bottom bar signal (Document UI, REQ-21): the height in pixels of a bar that a page draws at its lower edge, and
 * whether the person is typing in that page with the keyboard open. The Chat button stands above the bar and hides while
 * `typing` is true. A small module store, so that a page can report its bar and the dock can read it without a provider
 * between them. Without a page that sets it, the height is 0 and `typing` is false.
 */
export type BottomBar = { height: number; typing: boolean };

const NONE: BottomBar = { height: 0, typing: false };

let current: BottomBar = NONE;
let owner: symbol | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(next: BottomBar) {
  if (next.height === current.height && next.typing === current.typing) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

/**
 * Reports the caller's bar while it is mounted, and takes it back when the caller unmounts. One page reports at a time;
 * the last to report wins, and only its own unmount clears the report.
 */
export function useSetBottomBar({ height, typing }: BottomBar): void {
  useEffect(() => {
    const me = Symbol('bottom bar');
    owner = me;
    publish({ height: Math.max(0, height), typing });
    return () => {
      if (owner !== me) return;
      owner = null;
      publish(NONE);
    };
  }, [height, typing]);
}

/** The bar that a page reports now: its height in pixels and whether the person is typing. */
export function useBottomBar(): BottomBar {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => NONE,
  );
}

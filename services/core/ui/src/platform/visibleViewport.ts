import { useEffect, useRef, useState } from 'react';

/**
 * The visible part of the window (Document UI, REQ-21). On a phone the on-screen keyboard shrinks it, and
 * `window.visualViewport` reports it. In a browser without that object there is nothing to follow: the hooks here then
 * report null and false, and nothing else changes.
 */

/** The top and the height of the visible part of the window, or null where the browser has no `visualViewport`. */
export type Viewport = { top: number; height: number };

/** The visible part now, or null without `visualViewport`. */
export function readViewport(): Viewport | null {
  const v = window.visualViewport;
  return v ? { top: v.offsetTop, height: v.height } : null;
}

/** The keyboard counts as open when the visible part is at least this many pixels lower than the window. */
export const KEYBOARD_GAP = 150;

/** From this scale on the page is zoomed, and a lower visible part is the zoom's, not a keyboard's. */
export const ZOOM_SCALE = 1.05;

/** True when the keyboard counts as open now: a gap of at least `KEYBOARD_GAP` and no zoom. False without `visualViewport`. */
export function readKeyboardOpen(): boolean {
  const v = window.visualViewport;
  if (!v) return false;
  const scale = typeof v.scale === 'number' ? v.scale : 1;
  return window.innerHeight - v.height >= KEYBOARD_GAP && scale < ZOOM_SCALE;
}

/**
 * While `watch` is true and `visualViewport` exists, calls `read` at the start and after its `resize` and `scroll`;
 * otherwise calls `reset`. It reads at most once for each frame: the first event reads at once, so the page never waits
 * a frame behind the keyboard, and the events that follow in the same frame leave a single read for the next frame.
 * The listeners and the pending frame go when `watch` turns false or the caller unmounts.
 */
function useViewportEvents(watch: boolean, read: () => void, reset: () => void): void {
  const latest = useRef({ read, reset });
  latest.current = { read, reset };
  useEffect(() => {
    const v = window.visualViewport;
    if (!watch || !v) {
      latest.current.reset();
      return;
    }
    let frame = 0;
    let dirty = false;
    const onFrame = () => {
      frame = 0;
      if (!dirty) return;
      dirty = false;
      latest.current.read();
      frame = requestAnimationFrame(onFrame);
    };
    const update = () => {
      if (frame) {
        dirty = true;
        return;
      }
      latest.current.read();
      frame = requestAnimationFrame(onFrame);
    };
    latest.current.read();
    v.addEventListener('resize', update);
    v.addEventListener('scroll', update);
    return () => {
      v.removeEventListener('resize', update);
      v.removeEventListener('scroll', update);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [watch]);
}

/**
 * The visible part of the window while `watch` is true, and null otherwise or without `visualViewport`. The chat's
 * phone panel follows it so that the message box and "Send" stay above the keyboard.
 */
export function useVisibleViewport(watch: boolean): Viewport | null {
  const [viewport, setViewport] = useState<Viewport | null>(() => (watch ? readViewport() : null));
  useViewportEvents(
    watch,
    () =>
      setViewport((old) => {
        const next = readViewport();
        return old && next && old.top === next.top && old.height === next.height ? old : next;
      }),
    () => setViewport(null),
  );
  return viewport;
}

/** True while `watch` is true and the keyboard counts as open (`readKeyboardOpen`). False without `visualViewport`. */
export function useKeyboardOpen(watch: boolean): boolean {
  const [open, setOpen] = useState(() => watch && readKeyboardOpen());
  useViewportEvents(
    watch,
    () => setOpen(readKeyboardOpen()),
    () => setOpen(false),
  );
  return open;
}

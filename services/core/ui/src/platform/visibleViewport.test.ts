import { act, renderHook } from '@testing-library/react';
import { readKeyboardOpen, useKeyboardOpen, useVisibleViewport } from './visibleViewport';

/** Document UI, REQ-21: the visible part of the window and the keyboard, with a false `visualViewport`. */

type FakeViewport = EventTarget & { height: number; offsetTop: number; width: number; scale: number };

let innerHeight: PropertyDescriptor | undefined;

/** A stand-in for the visible part of a 360 by 640 window. */
function stubViewport(height: number, { offsetTop = 0, scale = 1 } = {}) {
  const viewport = Object.assign(new EventTarget(), { height, offsetTop, width: 360, scale }) as FakeViewport;
  Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: viewport });
  const add = vi.spyOn(viewport, 'addEventListener');
  const remove = vi.spyOn(viewport, 'removeEventListener');
  return {
    viewport,
    add,
    remove,
    change(next: Partial<Pick<FakeViewport, 'height' | 'offsetTop' | 'scale'>>, type: 'resize' | 'scroll' = 'resize') {
      Object.assign(viewport, next);
      act(() => {
        viewport.dispatchEvent(new Event(type));
      });
    },
  };
}

/** Runs the frames that are due. */
function nextFrame() {
  act(() => {
    vi.advanceTimersToNextFrame();
  });
}

beforeEach(() => {
  innerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 640 });
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as { visualViewport?: unknown }).visualViewport;
  if (innerHeight) Object.defineProperty(window, 'innerHeight', innerHeight);
});

describe('the keyboard', () => {
  it('counts as open when the visible part is 340 of 640 pixels', () => {
    stubViewport(340);
    expect(readKeyboardOpen()).toBe(true);
    const { result } = renderHook(() => useKeyboardOpen(true));
    expect(result.current).toBe(true);
  });

  it('counts as open from a gap of exactly 150 pixels, and not at 149', () => {
    const fake = stubViewport(490);
    const { result } = renderHook(() => useKeyboardOpen(true));
    expect(result.current).toBe(true);
    fake.change({ height: 491 });
    expect(result.current).toBe(false);
  });

  it('counts as closed when the visible part is the whole window', () => {
    stubViewport(640);
    const { result } = renderHook(() => useKeyboardOpen(true));
    expect(result.current).toBe(false);
  });

  it('counts as closed when the page is zoomed, even with a small visible part', () => {
    const fake = stubViewport(300, { scale: 2 });
    const { result } = renderHook(() => useKeyboardOpen(true));
    expect(result.current).toBe(false);
    fake.change({ scale: 1.05 });
    expect(result.current).toBe(false);
  });

  it('counts as closed in a browser without visualViewport', () => {
    expect(window.visualViewport ?? null).toBeNull();
    expect(readKeyboardOpen()).toBe(false);
    const { result } = renderHook(() => useKeyboardOpen(true));
    expect(result.current).toBe(false);
  });

  it('follows the keyboard as it opens and closes, and is false while not watched', () => {
    const fake = stubViewport(640);
    const { result, rerender } = renderHook(({ watch }) => useKeyboardOpen(watch), { initialProps: { watch: true } });
    expect(result.current).toBe(false);
    fake.change({ height: 340 });
    expect(result.current).toBe(true);
    rerender({ watch: false });
    expect(result.current).toBe(false);
  });
});

describe('the visible part', () => {
  it('is null without visualViewport, and null while not watched', () => {
    expect(renderHook(() => useVisibleViewport(true)).result.current).toBeNull();
    stubViewport(340);
    expect(renderHook(() => useVisibleViewport(false)).result.current).toBeNull();
  });

  it('gives its top and its height, and follows resize and scroll', () => {
    const fake = stubViewport(640);
    const { result } = renderHook(() => useVisibleViewport(true));
    expect(result.current).toEqual({ top: 0, height: 640 });
    fake.change({ height: 340 });
    expect(result.current).toEqual({ top: 0, height: 340 });
  });

  it('reads at most once for each frame, and reads the last change of a frame in the next', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const fake = stubViewport(640);
    const { result } = renderHook(() => useVisibleViewport(true));
    fake.change({ height: 500 });
    // The first event of a frame is read at once.
    expect(result.current).toEqual({ top: 0, height: 500 });
    fake.change({ height: 400 });
    fake.change({ height: 340, offsetTop: 20 }, 'scroll');
    // The rest wait for the next frame, and then only the last is read.
    expect(result.current).toEqual({ top: 0, height: 500 });
    nextFrame();
    expect(result.current).toEqual({ top: 20, height: 340 });
    nextFrame();
    fake.change({ height: 640, offsetTop: 0 });
    expect(result.current).toEqual({ top: 0, height: 640 });
  });

  it('removes its listeners and its pending frame when the component goes', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const fake = stubViewport(640);
    const { result, unmount } = renderHook(() => useVisibleViewport(true));
    fake.change({ height: 500 });
    fake.change({ height: 340 });
    expect(fake.add).toHaveBeenCalledTimes(2);
    unmount();
    expect(fake.remove.mock.calls.map(([type]) => type).sort()).toEqual(['resize', 'scroll']);
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current).toEqual({ top: 0, height: 500 });
  });
});

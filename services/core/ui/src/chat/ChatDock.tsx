import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { MessageSquare, X } from 'lucide-react';
import { useQuestionOpen } from './openQuestion';
import { useWide } from './wide';

/** The top and the height of the visible part of the window, or null where the browser has no `visualViewport`. */
type Viewport = { top: number; height: number };

function readViewport(): Viewport | null {
  const v = window.visualViewport;
  return v ? { top: v.offsetTop, height: v.height } : null;
}

/**
 * The visible part of the window while `watch` is true. On a phone the on-screen keyboard shrinks it, and the panel
 * follows it so that the message box and "Send" stay above the keyboard.
 */
function useViewport(watch: boolean): Viewport | null {
  const [viewport, setViewport] = useState<Viewport | null>(() => (watch ? readViewport() : null));
  useEffect(() => {
    const v = window.visualViewport;
    if (!watch || !v) {
      setViewport(null);
      return;
    }
    const update = () => setViewport(readViewport());
    update();
    v.addEventListener('resize', update);
    v.addEventListener('scroll', update);
    return () => {
      v.removeEventListener('resize', update);
      v.removeEventListener('scroll', update);
    };
  }, [watch]);
  return viewport;
}

/**
 * The Chat button and the frame of its panel (Chat on every page, REQ-01, REQ-02). Closed, it draws the button at the
 * lower right; open, the panel stands over the button's place, beside the page's right edge in a wide window and over the
 * whole window on a phone. While a blocking question is open (`useQuestionOpen`) it draws neither. The children stay
 * mounted all the time, with `hidden` on their frame, so the chat's text and stream are untouched by closing or a question.
 *
 * Opening moves the focus to the element the children mark with `data-chat-focus`; closing gives it back to the button.
 * Escape closes the panel and stops there, so it never reaches the dialogs' handlers on `document`.
 */
export function ChatDock({
  open,
  onOpen,
  onClose,
  children,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const question = useQuestionOpen();
  const wide = useWide();
  const shown = open && !question;
  const viewport = useViewport(shown && !wide);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  // The focus goes into the panel each time it shows: when it opens, and when a question over it ends.
  const wasShown = useRef(false);
  useEffect(() => {
    if (shown && !wasShown.current) {
      const target = panel.current?.querySelector<HTMLElement>('[data-chat-focus]') ?? panel.current;
      target?.focus();
    }
    wasShown.current = shown;
  }, [shown]);

  // Closing gives the focus back to the button, which is drawn again by then.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);

  // On a phone the panel covers everything, so Escape closes it wherever the focus is. The capture phase on `window`
  // comes before every other handler, and the event stops there.
  useEffect(() => {
    if (!shown || wide) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [shown, wide, onClose]);

  // In a wide window the page beside the panel stays usable, so only an Escape inside the panel is the panel's.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || !wide || question) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const frame = wide
    ? 'bottom-4 right-4 h-[min(640px,calc(100vh-2rem))] w-[400px] max-w-[calc(100vw-2rem)] rounded-container border border-border [box-shadow:var(--shadow-dialog)]'
    : viewport === null
      ? 'inset-0'
      : 'inset-x-0';

  return (
    <>
      {!open && !question && (
        <button
          ref={button}
          type="button"
          onClick={onOpen}
          className="fixed bottom-4 right-4 z-[60] flex h-10 cursor-pointer items-center gap-2 rounded-full border border-solid border-border bg-surface px-4 font-sans text-[13px] font-semibold text-foreground [box-shadow:var(--shadow-md)]"
        >
          <MessageSquare size={16} aria-hidden="true" />
          Chat
        </button>
      )}
      <div
        ref={panel}
        role="dialog"
        aria-label="Chat"
        tabIndex={-1}
        hidden={!shown}
        onKeyDown={onKeyDown}
        style={!wide && viewport !== null ? { top: viewport.top, height: viewport.height } : undefined}
        className={`fixed z-[60] flex-col overflow-hidden bg-surface outline-none ${frame} ${shown ? 'flex' : 'hidden'}`}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
          <span className="text-sm font-semibold text-foreground">Chat</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close chat"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-control border-none bg-transparent text-muted-foreground"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">{children}</div>
      </div>
    </>
  );
}

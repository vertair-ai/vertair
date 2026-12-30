import { useEffect, useRef, type RefObject } from 'react';

/**
 * Keeps the keyboard focus in the work item modal when a button gives way to a form and back ("Focus" of the work item modal's
 * Feature Specification). When `open` turns true, the focus goes to the form's first field; when it turns false, to the button,
 * or, when the button is no longer there, to the modal around the control. It does nothing on the first render, and acts only
 * when the focus has fallen to the page's body, so that it never takes the focus from a place the person chose.
 *
 * The modal is found from the field or the button, whichever is there, and remembered: the form and the button are never both
 * there, and the one that leaves takes its way to the modal with it.
 */
export function useSwapFocus(open: boolean, field: RefObject<HTMLElement | null>, button: RefObject<HTMLElement | null>): void {
  // The value of `open` the hook last acted on: an effect that runs again with the same value (a second mount in development,
  // say) is no change.
  const seen = useRef(open);
  const dialog = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const near = field.current ?? button.current;
    const found = near?.closest<HTMLElement>('[role="dialog"]') ?? null;
    if (found !== null) dialog.current = found;
    if (seen.current === open) return;
    seen.current = open;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const target = open ? field.current : (button.current ?? (dialog.current?.isConnected ? dialog.current : null));
    target?.focus();
  }, [open, field, button]);
}

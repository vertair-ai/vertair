import { useEffect, useRef, type RefObject } from 'react';

/**
 * A form's send button is disabled while its request runs, so a browser takes the focus from it and gives it to the page's
 * body. After a refusal or a lost answer the keyboard goes on at the button, unless the person has moved the focus meanwhile.
 *
 * When the button is no longer on the page, or is still disabled, the focus goes to the dialog that was around it, so that it
 * stays in the work item modal. The dialog is found from the button and remembered, as `useSwapFocus` does: a button that leaves
 * takes its way to the dialog with it. Outside a dialog the hook then does nothing.
 */
export function useSendFocus(notice: unknown, sending: boolean, button: RefObject<HTMLElement | null>): void {
  const dialog = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const found = button.current?.closest<HTMLElement>('[role="dialog"]') ?? null;
    if (found !== null) dialog.current = found;
  });
  useEffect(() => {
    if (notice === null || sending || document.activeElement !== document.body) return;
    const target = button.current;
    if (target !== null && target.isConnected && !target.matches(':disabled')) target.focus();
    else if (dialog.current?.isConnected) dialog.current.focus();
  }, [notice, sending, button]);
}

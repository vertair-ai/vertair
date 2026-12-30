import { useEffect, type RefObject } from 'react';

/**
 * A form's send button is disabled while its request runs, so a browser takes the focus from it and gives it to the page's
 * body. After a refusal or a lost answer the keyboard goes on at the button, unless the person has moved the focus meanwhile.
 */
export function useSendFocus(notice: unknown, sending: boolean, button: RefObject<HTMLButtonElement | null>): void {
  useEffect(() => {
    if (notice !== null && !sending && document.activeElement === document.body) button.current?.focus();
  }, [notice, sending, button]);
}

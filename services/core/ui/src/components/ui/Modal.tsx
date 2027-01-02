import { useRef, type ReactNode } from 'react';
import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import { useOpenQuestion } from '../../chat/openQuestion';
import { cn } from '../../lib/utils';

export interface ModalProps {
  /** The modal's heading, and its accessible name. */
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

const closeButton =
  'h-8 shrink-0 cursor-pointer rounded-control border border-border bg-transparent px-3 font-sans text-[13px] font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * A modal on the alert dialog that the page already carries: `role="dialog"`, named by its title, with a "Close"
 * button that takes the focus when it opens. The focus stays inside while it is open, and Escape closes it. The
 * package gives the focus back only to its own Trigger, which this component does not use, so the modal keeps the
 * element that had the focus when it opened and gives the focus back to it when it closes. The Chat button and its
 * panel hide while it is open. Below 768 pixels it uses the full width; a tall content scrolls inside it, and it
 * never scrolls sideways.
 */
export function Modal({ title, open, onOpenChange, children }: ModalProps) {
  const opener = useRef<HTMLElement | null>(null);
  useOpenQuestion(open);

  return (
    <AlertDialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Overlay className="fixed inset-0 z-50 bg-foreground/30" />
        <AlertDialogPrimitive.Content
          role="dialog"
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const back = opener.current;
            opener.current = null;
            if (back !== null && back.isConnected) back.focus();
          }}
          className={cn(
            'fixed z-50 flex flex-col overflow-hidden border border-border bg-surface [box-shadow:var(--shadow-dialog)]',
            'inset-x-0 top-0 max-h-[100dvh] w-full',
            'md:inset-x-auto md:left-1/2 md:top-1/2 md:max-h-[90vh] md:w-[640px] md:max-w-[90vw] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-container',
          )}
        >
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <AlertDialogPrimitive.Title className="m-0 min-w-0 break-words text-[15px] font-semibold">{title}</AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Cancel className={closeButton}>Close</AlertDialogPrimitive.Cancel>
          </div>
          <div data-testid="modal-body" className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden break-words p-5">
            {children}
          </div>
        </AlertDialogPrimitive.Content>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}

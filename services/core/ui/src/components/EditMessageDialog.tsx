import { useEffect, useRef } from 'react';
import { useOpenQuestion } from '../chat/openQuestion';

const button =
  'h-8 rounded-control border px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The question before a person edits a message that someone else wrote (REQ-17). Cancel, the safe answer, has the
 * focus; Escape answers Cancel, Tab stays inside, and the focus goes back where it was when the question closes. The
 * chat hides while it is open.
 */
export function EditMessageDialog({ author, onCancel, onEdit }: { author: string; onCancel: () => void; onEdit: () => void }) {
  useOpenQuestion(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Not back into the editor: its focus opens a phone's keyboard.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    return () => {
      if (before !== null && before.isConnected && before.closest('.cm-content') === null) before.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/30 px-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-message-title"
        aria-describedby="edit-message-text"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            // The chat and other dialogs listen for Escape too; this question has used it.
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          } else if (e.key === 'Tab') {
            const buttons = Array.from(dialogRef.current?.querySelectorAll('button') ?? []);
            if (buttons.length === 0) return;
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
        className="w-full max-w-[380px] rounded-container border border-border bg-surface p-5 [box-shadow:var(--shadow-dialog)]"
      >
        <h2 id="edit-message-title" className="m-0 mb-2 break-words text-[15px] font-semibold">
          Edit {author}&apos;s message?
        </h2>
        <p id="edit-message-text" className="m-0 mb-5 break-words text-[13px] text-muted-foreground">
          This message was written by {author}, not by you. Change it only if you mean to change someone else&apos;s text.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" ref={cancelRef} onClick={onCancel} className={`${button} border-border bg-transparent`}>
            Cancel
          </button>
          <button type="button" onClick={onEdit} className={`${button} border-border bg-transparent`}>
            Edit message
          </button>
        </div>
      </div>
    </div>
  );
}

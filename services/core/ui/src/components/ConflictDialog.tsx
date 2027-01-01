import { useEffect, useRef } from 'react';

export type ConflictChoice = 'overwrite' | 'cancel';

const button =
  'h-8 rounded-control border px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * Shown when a remote save finds the server's copy changed since the tab read it: Cancel or Overwrite. When the file was
 * deleted on the server (REQ-06) there is no save for a missing file, so the dialog only says so, with the one button Close,
 * which answers `cancel`.
 */
export function ConflictDialog({ name, deleted, onChoose }: { name: string; deleted: boolean; onChoose: (choice: ConflictChoice) => void }) {
  const safeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The focus goes back to where it was when the question closes; not into the editor, whose focus opens a phone's keyboard.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    safeRef.current?.focus();
    return () => {
      if (before !== null && before.isConnected && before.closest('.cm-content') === null) before.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/30">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="conflict-title"
        aria-describedby="conflict-text"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            // The chat and other dialogs listen for Escape too; this question has used it.
            e.preventDefault();
            e.stopPropagation();
            onChoose('cancel');
          } else if (e.key === 'Tab') {
            // Tab stays inside the question.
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
        className="w-[380px] max-w-[calc(100vw-2rem)] rounded-container border border-border bg-surface p-5 [box-shadow:var(--shadow-dialog)]"
      >
        <h2 id="conflict-title" className="m-0 mb-2 text-[15px] font-semibold">
          {deleted ? `${name} was deleted on the server since you opened it.` : `${name} changed on the server since you opened it.`}
        </h2>
        <p id="conflict-text" className="m-0 mb-5 text-[13px] text-muted-foreground">
          {deleted ? 'Your text is still on this page. Copy it if you want to keep it.' : 'Overwrite replaces the server’s version with yours. Cancel keeps your changes unsaved.'}
        </p>
        <div className="flex justify-end gap-2">
          {deleted ? (
            <button type="button" ref={safeRef} onClick={() => onChoose('cancel')} className={`${button} border-border bg-transparent`}>
              Close
            </button>
          ) : (
            <>
              <button type="button" ref={safeRef} onClick={() => onChoose('cancel')} className={`${button} border-border bg-transparent`}>
                Cancel
              </button>
              <button type="button" onClick={() => onChoose('overwrite')} className={`${button} border-destructive bg-transparent text-destructive`}>
                Overwrite
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

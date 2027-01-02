/**
 * The bar above the text when the check on return found the document changed or gone (REQ-08). It only tells: the text is
 * not touched. Its Reload reads the document again; while that runs (`busy`) it says "Reloading…" and is disabled.
 */
export function ChangedNotice({ busy, onReload }: { busy: boolean; onReload: () => void }) {
  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 rounded-control border border-caution p-2 text-[13px] text-foreground">
      <span className="min-w-0 break-words">This document has changed</span>
      <button
        type="button"
        onClick={onReload}
        disabled={busy}
        className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground disabled:cursor-default disabled:opacity-50"
      >
        {busy ? 'Reloading…' : 'Reload'}
      </button>
    </div>
  );
}

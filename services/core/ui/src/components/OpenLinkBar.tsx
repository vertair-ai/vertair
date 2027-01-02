/**
 * The strip under the text of a touch screen while the caret is in a link (Document UI Improvement REQ-07): the address in
 * one cut line and the button "Open link". A press on the strip does not take the focus, so the caret stays in the link.
 */
export function OpenLinkBar({ address, onOpen }: { address: string; onOpen: () => void }) {
  return (
    <div
      role="group"
      aria-label="Link"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      className="flex min-w-0 shrink-0 items-center gap-3 border-t border-border px-4 py-1 md:px-10"
    >
      <span className="score-ui min-w-0 flex-1 truncate text-muted-foreground" title={address}>
        {address}
      </span>
      <button
        type="button"
        onClick={onOpen}
        className="score-ui min-h-[44px] min-w-[44px] shrink-0 cursor-pointer rounded-control border border-border bg-transparent px-3 text-foreground hover:bg-surface"
      >
        Open link
      </button>
    </div>
  );
}

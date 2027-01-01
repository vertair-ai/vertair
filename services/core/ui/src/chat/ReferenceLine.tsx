import { useRoute } from '../route';
import { useOpenThing } from './openThing';
import { makeReference, referenceWords } from './reference';

const button = 'score-ui cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground';

/**
 * The line above the message box (Chat on every page, REQ-07): "About: " and the page that the next message names, such as
 * "About: task · Repair the search" or "About: Tasks". It is made from the route and the open thing at each drawing, so it
 * follows the page. "Remove" takes the reference out of the next message. The words are text, never HTML.
 */
export function ReferenceLine({ onRemove }: { onRemove: () => void }) {
  const [route] = useRoute();
  const words = referenceWords(makeReference(route, useOpenThing()));
  return (
    <div data-chat-reference className="score-ui flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
      <span className="min-w-0 flex-1 truncate" title={words}>
        About: {words}
      </span>
      <button type="button" className={button} onClick={onRemove}>
        Remove
      </button>
    </div>
  );
}

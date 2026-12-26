import { useEffect, useRef, useState } from 'react';
import type { AffectedItem } from '../../platform/decisions';
import { itemHref } from '../../route';

/** The words for each link (REQ-05). */
const LINK_WORDS: Record<AffectedItem['link'], string> = { blocks: 'Blocks', 'relates-to': 'Relates to' };

type CopyState = 'idle' | 'copied' | 'refused';

const COPY_WORDS: Record<CopyState, string> = { idle: 'Copy UUID', copied: 'Copied', refused: 'Copy refused: select the UUID' };

/** How long "Copied" stays before the control reads "Copy UUID" again. */
const COPIED_FOR = 3000;

/** Puts exactly `text` on the clipboard, or throws when the browser has no clipboard or refuses. */
async function copy(text: string): Promise<void> {
  if (!navigator.clipboard?.writeText) throw new Error('No clipboard');
  await navigator.clipboard.writeText(text);
}

/** The copy control of one UUID: it says that it copied, or that the browser refused, and the UUID stays there to select. */
function CopyUuid({ id, name }: { id: string; name: string }) {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const onClick = async () => {
    clearTimeout(timer.current);
    try {
      await copy(id);
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), COPIED_FOR);
    } catch {
      setState('refused');
    }
  };

  return (
    <button
      type="button"
      data-copy={id}
      aria-label={state === 'idle' ? `Copy the UUID of ${name}` : `${COPY_WORDS[state]}: ${name}`}
      onClick={() => void onClick()}
      className="shrink-0 rounded-control border border-border bg-transparent px-2 py-0.5 text-[12px] text-foreground outline-none hover:border-primary focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span aria-live="polite">{COPY_WORDS[state]}</span>
    </button>
  );
}

/**
 * The items a decision affects (REQ-05 of the affects brief), for the card and for a row of the Decisions list. Each
 * shows its name as a link that opens it in the modal, its type, status and link, and its full UUID as selectable text
 * with a copy control. Every link and button here is a sibling of any link around the place it sits, never inside one:
 * the caller puts this beside a row's link, not in it. A decision that affects nothing shows nothing.
 */
export function AffectedItems({ items }: { items: AffectedItem[] | undefined }) {
  if (items === undefined || items.length === 0) return null;
  return (
    <section aria-label="Affected items" data-slot="affected-items" className="flex min-w-0 flex-col gap-1">
      <h3 className="score-label m-0 uppercase text-muted-foreground">Affects</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {items.map((item) => (
          <li key={item.id} data-affected={item.id} className="flex min-w-0 flex-col gap-0.5 text-[13px]">
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span data-field="link" className="font-semibold">
                {LINK_WORDS[item.link] ?? item.link}
              </span>
              <a href={itemHref(item.id)} data-field="name" className="min-w-0 break-words text-primary">
                {item.name}
              </a>
            </span>
            <span className="flex flex-wrap gap-x-4 text-muted-foreground">
              <span>
                Type: <span data-field="type">{item.type}</span>
              </span>
              <span>
                Status: <span data-field="status">{item.status}</span>
              </span>
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <code data-field="uuid" className="min-w-0 select-all break-all font-mono text-[12px] text-muted-foreground">
                {item.id}
              </code>
              <CopyUuid id={item.id} name={item.name} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

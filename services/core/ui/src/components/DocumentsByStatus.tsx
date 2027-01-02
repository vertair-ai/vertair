// The list "By status" of the Documents view (Documents by Status REQ-12, REQ-14): "Needs your attention" first, then the
// seven status groups of Core's answer. The view gives the answer and the reader's state; this component holds only which
// groups are open, for the life of the page.
import { useState } from 'react';
import { ChevronRight, File } from 'lucide-react';
import { itemHref } from '../route';
import { CHAT_SPACE } from '../chat/space';
import type { AttentionKind, DocumentsByStatusList, GroupStatus, ListedDocument, StatusDocument } from '../platform/documentsByStatus';

/** The word of each kind of item (REQ-12). */
const WORDS: Record<AttentionKind, string> = { approval: 'Approve', review: 'Review', decision: 'Decide' };

/** The name of a group; the last group's status is null. */
const nameOf = (status: GroupStatus) => status ?? 'No status';

/** The line about each group's meaning (REQ-12), word for word. */
const MEANINGS: Record<string, string> = {
  Draft: 'A stub. A required section is missing or empty.',
  WIP: 'Every required section is filled. A decision or a spike is still open.',
  'Ready for Audit': 'Every required section is filled, and nothing is outstanding.',
  Audited: 'The text has passed its audit and has not changed since.',
  'In Progress': 'The work on it has started.',
  Delivered: 'All its work is done.',
  'No status': 'Nobody has set a status.',
};

/** The groups that are closed at first (REQ-12); the others are open. */
const CLOSED_AT_FIRST = new Set(['Delivered', 'No status']);

/** Rows by title without regard to capital letters, then by path (REQ-12). */
function byTitle(a: StatusDocument, b: StatusDocument): number {
  const at = a.title.toLocaleLowerCase();
  const bt = b.title.toLocaleLowerCase();
  if (at !== bt) return at < bt ? -1 : 1;
  return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
}

/** A long title breaks onto the next line and is never cut off, also without a space (REQ-13). */
const WRAP = 'min-w-0 [overflow-wrap:anywhere]';

export interface DocumentsByStatusProps {
  /** The last good answer, or null before the first one. */
  list: DocumentsByStatusList | null;
  /** Whether the latest read failed. */
  failed: boolean;
  /** Reads the list again. */
  onRetry: () => void;
  /** Opens a document by the `ref` of the list. */
  onOpen: (ref: string) => void;
  /** The `ref` of the open document, marked in the list; null when none is open. */
  openRef: string | null;
}

function Retry({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-[13px] text-foreground">
      <span className={WRAP}>{text}</span>
      <button
        type="button"
        onClick={onRetry}
        className="cursor-pointer rounded border border-border bg-transparent px-2 py-0.5 text-[12.5px] text-foreground hover:bg-surface"
      >
        Try again
      </button>
    </div>
  );
}

/** The row of the open document: the sunken surface, a 2px bar in the main colour (an inset shadow, so the row keeps its width) and a stronger weight. A row under the pointer only changes its surface. */
const OPEN_ROW = 'bg-surface-sunken font-semibold shadow-[inset_2px_0_0_var(--primary)]';

function Title({ document, onOpen, openRef }: { document: ListedDocument; onOpen: (ref: string) => void; openRef: string | null }) {
  const current = document.ref === openRef;
  return (
    <button
      type="button"
      onClick={() => onOpen(document.ref)}
      aria-current={current ? 'true' : undefined}
      className={`flex w-full cursor-pointer items-start gap-1.5 border-0 px-1.5 py-0.5 text-left text-[13px] text-foreground ${current ? OPEN_ROW : 'bg-transparent hover:bg-surface'}`}
    >
      <File size={12} aria-hidden className="mt-[3px] shrink-0" />
      <span className={WRAP}>{document.title}</span>
    </button>
  );
}

function Attention({ list, onRetry, onOpen, openRef }: { list: DocumentsByStatusList; onRetry: () => void; onOpen: (ref: string) => void; openRef: string | null }) {
  return (
    <section aria-labelledby="documents-attention" className="mb-4">
      <h3 id="documents-attention" className="score-label m-0 mb-1 uppercase text-muted-foreground">
        Needs your attention
      </h3>
      {list.attention === null ? (
        <Retry text="Could not read what needs your attention." onRetry={onRetry} />
      ) : list.attention.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-foreground">Nothing needs your attention.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {list.attention.map((entry) => (
            <li key={entry.document.id} data-document={entry.document.ref} className="py-1">
              <Title document={entry.document} onOpen={onOpen} openRef={openRef} />
              <div className="mt-0.5 flex flex-wrap gap-1.5 pl-[18px]">
                {entry.items.map((item) => (
                  <a
                    key={item.id}
                    href={itemHref(item.id)}
                    aria-label={`${WORDS[item.kind]}: ${entry.document.title}`}
                    title={item.name}
                    className="rounded border border-border px-1.5 py-px text-[12px] text-foreground no-underline hover:bg-surface"
                  >
                    {WORDS[item.kind]}
                  </a>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The list "By status" (REQ-12, REQ-14). */
export function DocumentsByStatus({ list, failed, onRetry, onOpen, openRef }: DocumentsByStatusProps) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const isOpen = (name: string) => open[name] ?? !CLOSED_AT_FIRST.has(name);
  const toggle = (name: string) => setOpen((prev) => ({ ...prev, [name]: !isOpen(name) }));

  if (list === null) {
    return (
      <nav aria-label="Documents by status" className={`min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3 ${CHAT_SPACE}`}>
        {failed ? <Retry text="Could not read the documents." onRetry={onRetry} /> : <p className="m-0 text-[13px] text-muted-foreground">Reading the documents…</p>}
      </nav>
    );
  }

  const failedProjects = list.failures.filter((f) => f.part === 'specifications');
  return (
    <nav aria-label="Documents by status" className={`min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3 ${CHAT_SPACE}`}>
      {failed && <Retry text="Could not read the documents." onRetry={onRetry} />}
      <Attention list={list} onRetry={onRetry} onOpen={onOpen} openRef={openRef} />
      {failedProjects.map((f) => (
        <p key={f.project ?? ''} role="alert" className={`m-0 mb-2 text-[13px] text-foreground ${WRAP}`}>
          {f.project === null ? 'Could not read the specifications outside the projects’ repositories.' : `Could not read the specifications of ${f.project}.`}
        </p>
      ))}
      {list.groups
        .filter((g) => g.documents.length > 0)
        .map((g) => {
          const name = nameOf(g.status);
          const expanded = isOpen(name);
          const id = `documents-group-${name.replace(/ /g, '-').toLowerCase()}`;
          return (
            <section key={name} data-group={name} className="mb-3">
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={id}
                onClick={() => toggle(name)}
                className="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-muted-foreground"
              >
                <ChevronRight size={9} aria-hidden className="shrink-0 transition-transform duration-[120ms]" style={{ transform: expanded ? 'rotate(90deg)' : 'none' }} />
                <span className="score-label uppercase">{name}</span>
                <span data-count className="text-[12px]">
                  {g.documents.length}
                </span>
              </button>
              <p className={`m-0 mb-1 pl-[15px] text-[12px] text-muted-foreground ${WRAP}`}>{MEANINGS[name]}</p>
              {expanded && (
                <ul id={id} className="m-0 list-none p-0">
                  {[...g.documents].sort(byTitle).map((d) => (
                    <li key={d.id} data-document={d.ref} className="py-1 pl-[15px]">
                      <Title document={d} onOpen={onOpen} openRef={openRef} />
                      {(d.type !== null || d.prdTitle !== null) && (
                        <p className={`m-0 pl-[18px] text-[12px] text-muted-foreground ${WRAP}`}>
                          {[d.type, d.prdTitle].filter((x): x is string => x !== null).join(' · ')}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
    </nav>
  );
}

export default DocumentsByStatus;

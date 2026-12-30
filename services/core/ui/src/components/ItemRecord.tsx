import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { itemHref } from '../route';
import { rereadSucceeded, type Reread } from './ItemChange';
import { ItemEditor } from './ItemEditor';
import { useSwapFocus } from './useSwapFocus';
import { useSendFocus } from './useSendFocus';
import { FILES_LABEL, SERVICES_LABEL } from '../platform/newWorkItem';
import {
  addWorkItemLink,
  readWorkItems,
  removeWorkItemLink,
  type StoryDetail,
  type WorkItem,
  type WorkItemDetail,
  type WorkItemLink,
  type WorkItemLinkWrite,
} from '../platform/workItems';

/**
 * The record of a work item in the modal (Act on a Work Item REQ-08, REQ-09 for the links): the story fields, the links in
 * words with the controls that add and remove one, and the history. The modal shows it for every item that is not an open
 * decision; the link controls need the item's `choices`, which Core gives for every such item.
 */

const control = 'h-8 rounded-control border border-border bg-surface-sunken px-2 text-[13px]';
const actButton = 'h-8 rounded-control border border-border bg-transparent px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';
const heading = 'score-label m-0 uppercase text-muted-foreground';

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/** The story's fields in the order the story is written, each with its name and whether a story must have it (Write REQ-06). */
export const STORY_FIELDS: { key: keyof StoryDetail; label: string; required: boolean }[] = [
  { key: 'behavior', label: 'Behavior', required: true },
  { key: 'acceptance_criteria', label: 'Acceptance criteria', required: true },
  { key: 'constraints', label: 'Constraints', required: true },
  { key: 'edge_cases', label: 'Edge cases', required: true },
  { key: 'out_of_scope', label: 'Out of scope', required: true },
  { key: 'value_hypothesis', label: 'Value hypothesis', required: false },
  { key: 'test_measurement', label: 'Test measurement', required: false },
];

export const NOT_FILLED_IN = 'Not filled in';

/** A link in words, at this item's end: the item at the `to` end of `blocks` waits for the one at its `from` end. */
export function linkWords(linkType: string, direction: 'from' | 'to'): string {
  if (linkType === 'blocks') return direction === 'to' ? 'Waits for' : 'Blocks';
  if (linkType === 'relates-to') return 'Related to';
  return linkType;
}

/** The kinds of link a person may add, from Core's `linkTypes`: `blocks` gives both of its ends, any other type one. */
function linkKinds(linkTypes: string[]): { label: string; linkType: string; direction: 'from' | 'to' }[] {
  return linkTypes.flatMap((linkType) =>
    linkType === 'blocks'
      ? [
          { label: linkWords('blocks', 'to'), linkType, direction: 'to' as const },
          { label: linkWords('blocks', 'from'), linkType, direction: 'from' as const },
        ]
      : [{ label: linkWords(linkType, 'from'), linkType, direction: 'from' as const }],
  );
}

export const GONE_TEXT = 'This link or work item is no longer there. The item was read again.';
export const GONE_UNREAD_TEXT = 'This link or work item is no longer there, and the item could not be read again. Read it again and check its links.';

/** The words for a refusal: Core's `message` for a coded refusal, else this control's own text, as Core's bare `error` is no sentence. */
function refusalOf(e: ApiError): string {
  if (typeof e.body.message === 'string') return e.body.message;
  return `Core refused the link (status ${e.status}).`;
}

/** A notice beside a link control. `unread` marks one that says the item could not be read again, which a newer read makes untrue. */
type Notice = { text: string; unread: boolean };
const said = (text: string): Notice => ({ text, unread: false });

/**
 * The notice after a refused link write. A 404 is a link that another request removed, or an item that is gone: the item is
 * read again, so that the person sees what Core has now, and the words follow whether that read succeeded.
 */
async function refusalNotice(e: ApiError, onReread: Reread): Promise<Notice> {
  if (e.status !== 404) return said(refusalOf(e));
  const ok = await rereadSucceeded(onReread);
  if (typeof e.body.message === 'string') return said(e.body.message);
  return ok ? said(GONE_TEXT) : { text: GONE_UNREAD_TEXT, unread: true };
}

/** The notice after a write whose answer was lost, by whether the read again succeeded. */
async function lostNotice(onReread: Reread, read: string, unread: string): Promise<Notice> {
  return (await rereadSucceeded(onReread)) ? said(read) : { text: unread, unread: true };
}

/** A control's notice, which a newer read of the item (a new `item`) clears when it says the item could not be read again. */
function useNotice(item: WorkItemDetail) {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => setNotice((n) => (n !== null && n.unread ? null : n)), [item]);
  return [notice, setNotice] as const;
}

export const ADD_LOST_TEXT = 'The link may or may not have been added. The item was read again; check its links before you add it again.';
export const REMOVE_LOST_TEXT = 'The link may or may not have been removed. The item was read again; check its links before you remove it again.';
export const ADD_LOST_UNREAD_TEXT = 'The link may or may not have been added, and the item could not be read again. Read it again and check its links before you add it again.';
export const REMOVE_LOST_UNREAD_TEXT = 'The link may or may not have been removed, and the item could not be read again. Read it again and check its links before you remove it again.';

const isBlank = (v: string | null | undefined) => (v ?? '').trim() === '';

function StoryFields({ detail }: { detail: StoryDetail | null }) {
  const shown = STORY_FIELDS.filter((f) => f.required || !isBlank(detail?.[f.key]));
  return (
    <section aria-label="Story" className="flex flex-col gap-2">
      <h3 className={heading}>Story</h3>
      <dl className="m-0 flex flex-col gap-2">
        {shown.map((f) => {
          const value = detail?.[f.key] ?? '';
          return (
            <div key={f.key} data-story-field={f.key}>
              <dt className="text-[13px] font-semibold">{f.label}</dt>
              <dd className={`m-0 whitespace-pre-wrap break-words ${isBlank(value) ? 'text-muted-foreground' : ''}`}>{isBlank(value) ? NOT_FILLED_IN : value}</dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

export const NONE_DECLARED = 'None declared';

/** The paths and the services the item declares it will change (Complete and File a Work Item REQ-06); a null list is empty. */
function DeclaredLists({ item }: { item: WorkItemDetail }) {
  const lists = [
    { key: 'writes_files', label: FILES_LABEL, values: item.writes_files ?? [] },
    { key: 'writes_services', label: SERVICES_LABEL, values: item.writes_services ?? [] },
  ];
  return (
    <section aria-label="Files and services" className="flex flex-col gap-2">
      <h3 className={heading}>Files and services</h3>
      <dl className="m-0 flex flex-col gap-2">
        {lists.map((l) => (
          <div key={l.key} data-declared={l.key}>
            <dt className="text-[13px] font-semibold">{l.label}</dt>
            {l.values.length === 0 && <dd className="m-0 text-muted-foreground">{NONE_DECLARED}</dd>}
            {l.values.map((v, i) => (
              <dd key={i} className="m-0 break-words font-mono text-[13px]">
                {v}
              </dd>
            ))}
          </div>
        ))}
      </dl>
    </section>
  );
}

/** **Edit** shows for every item but a `done` or `cancelled` one, by the literal names; Core refuses a custom status that stands for them. */
export function mayEdit(item: WorkItemDetail): boolean {
  return item.status !== 'done' && item.status !== 'cancelled' && item.decision !== 'open';
}

type Callbacks = { onChanged: (item: WorkItemDetail) => void; onReread: Reread };

/** The control that adds a link. It reads the project's items when the person opens it, never when the modal opens (point 11). */
function AddLink({ item, linkTypes, onChanged, onReread }: { item: WorkItemDetail; linkTypes: string[] } & Callbacks) {
  const kinds = linkKinds(linkTypes);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [readFailure, setReadFailure] = useState<string | null>(null);
  const [kind, setKind] = useState(0);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useNotice(item);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const fieldRef = useRef<HTMLSelectElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useSwapFocus(open, fieldRef, buttonRef);
  const sendRef = useRef<HTMLButtonElement>(null);
  useSendFocus(notice, sending, sendRef);

  const readItems = async () => {
    setReadFailure(null);
    try {
      const all = await readWorkItems({ project: item.project });
      if (live.current) setItems(all);
    } catch (e) {
      if (!live.current || e instanceof GateError) return;
      setReadFailure(refusalText(e));
    }
  };

  if (kinds.length === 0) return null;
  if (!open)
    return (
      <div>
        <button
          ref={buttonRef}
          type="button"
          className={actButton}
          onClick={() => {
            setOpen(true);
            setNotice(null);
            void readItems();
          }}
        >
          Add a link
        </button>
      </div>
    );

  // The item itself is never offered: Core refuses a link from an item to itself, and compares the ids as ids.
  const needle = query.trim().toLowerCase();
  const others = (items ?? []).filter((i) => i.id.toLowerCase() !== item.id.toLowerCase());
  const matches = needle === '' ? others : others.filter((i) => i.display_name.toLowerCase().includes(needle));
  // The pick counts only while the search shows it, so that "Add link" never sends an item the person cannot see.
  const picked = matches.find((i) => i.id === chosen) ?? null;

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || picked === null) return;
    const link: WorkItemLinkWrite = { linkType: kinds[kind].linkType, direction: kinds[kind].direction, item: picked.id };
    setSending(true);
    setNotice(null);
    try {
      const answer = await addWorkItemLink(item.id, link);
      if (!live.current) return;
      setOpen(false);
      setQuery('');
      setChosen(null);
      setKind(0);
      onChanged(answer);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // A refusal, or no answer at all, in which case Core may or may not hold the link: the person sees the item as Core has it, choices kept.
      const next = err instanceof ApiError ? await refusalNotice(err, onReread) : await lostNotice(onReread, ADD_LOST_TEXT, ADD_LOST_UNREAD_TEXT);
      if (live.current) setNotice(next);
    } finally {
      if (live.current) setSending(false);
    }
  };

  return (
    <form aria-label="Add a link" onSubmit={add} className="flex flex-col gap-2 rounded-control border border-border p-2">
      <fieldset disabled={sending} className="m-0 flex flex-col gap-2 border-0 p-0">
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-col gap-1 text-[13px]">
            Link
            <select ref={fieldRef} value={kind} onChange={(e) => setKind(Number(e.target.value))} className={control}>
              {kinds.map((k, i) => (
                <option key={`${k.linkType}:${k.direction}`} value={i}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-[220px] flex-1 flex-col gap-1 text-[13px]">
            Find an item by name
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} className={control} />
          </label>
        </div>
        {items === null && readFailure === null && <p className="m-0 text-[13px] text-muted-foreground">Loading the project's items…</p>}
        {readFailure !== null && (
          <div className="flex items-center gap-3">
            <p role="alert" className="m-0 text-[13px] text-destructive">
              {readFailure}
            </p>
            <button type="button" className={actButton} onClick={() => void readItems()}>
              Read again
            </button>
          </div>
        )}
        {items !== null && matches.length === 0 && <p className="m-0 text-[13px] text-muted-foreground">No item of this project matches.</p>}
        {items !== null && matches.length > 0 && (
          <div role="radiogroup" aria-label="Other item" className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {matches.map((i) => (
              <label key={i.id} className="flex items-center gap-2 text-[13px]">
                <input type="radio" name={`link-item-${item.id}`} checked={chosen === i.id} onChange={() => setChosen(i.id)} />
                <span className="break-words">{i.display_name}</span>
                <span className="text-muted-foreground">({i.status})</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <button ref={sendRef} type="submit" disabled={sending || picked === null} className={actButton}>
          Add link
        </button>
        <button type="button" disabled={sending} className={actButton} onClick={() => setOpen(false)}>
          Cancel
        </button>
        {notice !== null && (
          <p role="alert" className="m-0 text-[13px] text-destructive">
            {notice.text}
          </p>
        )}
      </div>
    </form>
  );
}

function Links({ item, onChanged, onReread }: { item: WorkItemDetail } & Callbacks) {
  const removable = item.choices?.linkTypes ?? [];
  const [removing, setRemoving] = useState<string | null>(null);
  const [notice, setNotice] = useNotice(item);
  // The "Remove" button the person pressed, which gets the focus back after a refusal or a lost answer.
  const pressed = useRef<HTMLButtonElement | null>(null);
  useSendFocus(notice, removing !== null, pressed);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);

  const remove = async (link: WorkItemLink) => {
    if (removing !== null) return;
    setRemoving(link.id);
    setNotice(null);
    try {
      const answer = await removeWorkItemLink(item.id, link.id);
      if (!live.current) return;
      onChanged(answer);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      const next = err instanceof ApiError ? await refusalNotice(err, onReread) : await lostNotice(onReread, REMOVE_LOST_TEXT, REMOVE_LOST_UNREAD_TEXT);
      if (live.current) setNotice(next);
    } finally {
      if (live.current) setRemoving(null);
    }
  };

  return (
    <section aria-label="Links" className="flex flex-col gap-2">
      <h3 className={heading}>Links</h3>
      {item.links.length === 0 && <p className="m-0 text-muted-foreground">No links.</p>}
      {item.links.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {item.links.map((link) => (
            <li key={link.id} data-link={link.id} className="flex flex-wrap items-center gap-2">
              <span data-field="link-words">{linkWords(link.linkType, link.direction)}</span>
              <a href={itemHref(link.item.id)} className="break-words text-primary">
                {link.item.display_name}
              </a>
              <span data-field="link-status" className="text-muted-foreground">
                ({link.item.status})
              </span>
              {removable.includes(link.linkType) && (
                <button
                  type="button"
                  className={actButton}
                  disabled={removing !== null}
                  aria-label={`Remove the link: ${linkWords(link.linkType, link.direction)} ${link.item.display_name}`}
                  onClick={(e) => {
                    pressed.current = e.currentTarget;
                    void remove(link);
                  }}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {notice !== null && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {notice.text}
        </p>
      )}
      {item.choices !== null && <AddLink item={item} linkTypes={item.choices.linkTypes} onChanged={onChanged} onReread={onReread} />}
    </section>
  );
}

/** The history, newest first, in a section that starts closed. */
function History({ item }: { item: WorkItemDetail }) {
  const rows = [...item.history].reverse();
  return (
    <details aria-label="History" className="flex flex-col gap-2">
      <summary className={`${heading} cursor-pointer`}>History ({rows.length})</summary>
      {rows.length === 0 && <p className="m-0 mt-2 text-muted-foreground">No history.</p>}
      {rows.length > 0 && (
        <ol className="m-0 mt-2 flex list-none flex-col gap-1 p-0 text-[13px]">
          {rows.map((row) => (
            <li key={row.id} data-history={row.id} className="break-words">
              <time dateTime={row.occurred_at} className="text-muted-foreground">
                {when(row.occurred_at)}
              </time>
              {', '}
              <span data-field="actor">{row.actor ?? 'unknown'}</span>
              {': '}
              <span data-field="history-field">{row.field}</span> {row.old_value ?? '(none)'} → {row.new_value ?? '(none)'}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

/**
 * `item` is the item as its read gives it. `onChanged` receives Core's answer to an accepted link write. `onSaved` receives
 * Core's answer to an accepted save of an editor, and defaults to `onChanged`. `onReread` reads the item again, after a
 * request whose answer was lost and after a 404, and tells the controls whether it succeeded; they keep the person's choices across it.
 */
export function ItemRecord({ item, onChanged, onReread, onSaved = onChanged }: { item: WorkItemDetail; onSaved?: (item: WorkItemDetail) => void } & Callbacks) {
  const editable = mayEdit(item);
  return (
    <>
      {item.type === 'story' && (
        <ItemEditor kind="story" item={item} editable={editable} onSaved={onSaved} onReread={onReread}>
          <StoryFields detail={item.storyDetail} />
        </ItemEditor>
      )}
      <ItemEditor kind="lists" item={item} editable={editable} onSaved={onSaved} onReread={onReread}>
        <DeclaredLists item={item} />
      </ItemEditor>
      <Links item={item} onChanged={onChanged} onReread={onReread} />
      <History item={item} />
    </>
  );
}

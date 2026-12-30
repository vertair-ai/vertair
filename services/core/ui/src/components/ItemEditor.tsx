import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { FILES_LABEL, FILES_TEXT, linesOf, SERVICES_LABEL, SERVICES_TEXT, STORY_FIELDS, type NewStory } from '../platform/newWorkItem';
import { changeWorkItem, type StoryDetail, type WorkItemChange, type WorkItemDetail } from '../platform/workItems';
import { rereadSucceeded, type Reread } from './ItemChange';
import { useSendFocus } from './useSendFocus';
import { useSwapFocus } from './useSwapFocus';

/**
 * The editor of a work item's story fields or of its declared files and services, in the modal (Complete and File a Work Item
 * REQ-06, REQ-07). Closed, it shows its `children`, the read-only record, with an **Edit** button. Open, it shows the present
 * values in text areas with one **Save** and one **Cancel**. It keeps only the fields the person edited, each with the stored
 * value it started from, so that every other field follows the item and is never sent.
 */

const area = 'rounded-control border border-border bg-surface-sunken p-2 text-[14px]';
const actButton = 'h-8 rounded-control border border-border bg-transparent px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/** What the editor edits: the five story fields of a story, or the declared lists of any item. */
export type EditorKind = 'story' | 'lists';

/** The request's story keys and the read's `storyDetail` keys (the brief's contract between the tracks). */
const DETAIL_KEY: Record<keyof NewStory, keyof StoryDetail> = {
  behavior: 'behavior',
  acceptanceCriteria: 'acceptance_criteria',
  constraints: 'constraints',
  edgeCases: 'edge_cases',
  outOfScope: 'out_of_scope',
};

type ListKey = 'writesFiles' | 'writesServices';

interface EditorField {
  key: string;
  label: string;
  hint?: string;
  /** The stored value, as the text area shows it: a list has one entry on each line. */
  stored: string;
  list: boolean;
}

/** The fields of the editor for `item`, each with its stored value. A null list is an empty one. */
export function fieldsOf(kind: EditorKind, item: WorkItemDetail): EditorField[] {
  if (kind === 'story')
    return STORY_FIELDS.map((f) => ({ key: f.key, label: f.label, stored: item.storyDetail?.[DETAIL_KEY[f.key]] ?? '', list: false }));
  return [
    { key: 'writesFiles', label: FILES_LABEL, hint: FILES_TEXT, stored: (item.writes_files ?? []).join('\n'), list: true },
    { key: 'writesServices', label: SERVICES_LABEL, hint: SERVICES_TEXT, stored: (item.writes_services ?? []).join('\n'), list: true },
  ];
}

/**
 * A list is read as the form reads it: spaces at the ends and blank lines are dropped. A story text is compared with its
 * Windows line ends read as `\n`, as a text area gives its value back with `\n` only.
 */
const normal = (f: EditorField, text: string) => (f.list ? linesOf(text).join('\n') : text.replace(/\r\n/g, '\n'));

/**
 * The edit of a field that still counts. An edit whose text reads as the value it started from, such as a blank line added to
 * a list, counts while the stored value has not moved, so that a person can type a new line; once the stored value has moved,
 * it is no edit, and the field follows the item (REQ-06).
 */
const editOf = (f: EditorField, edit: Edit | undefined): Edit | undefined =>
  edit !== undefined && normal(f, edit.text) === normal(f, edit.started) && normal(f, edit.started) !== normal(f, f.stored) ? undefined : edit;

export const AGENT_TEXT =
  'An agent may be working on this item. It keeps the text it was given, and your change reaches it at its next start. Other agents are checked against the new files at once.';
export const EDIT_CHANGED_TEXT =
  'This item changed since it was read. Under each field you edited that changed, its present value is shown, and your text is kept. Save again, or change it.';
export const EDIT_CHANGED_UNREAD_TEXT =
  'This item changed since it was read, and it could not be read again, so the values shown are old. Your text is kept; read the item again before you save.';
export const EDIT_LOST_TEXT = 'The edit may or may not have been saved. The item was read again; check its values before you save again.';
export const EDIT_LOST_UNREAD_TEXT = 'The edit may or may not have been saved, and the item could not be read again. Read it again and check its values before you save again.';
export const PRESENT_TEXT = 'Since you began, this field was changed. It now holds:';
export const EMPTY_TEXT = '(empty)';

/** The words for a refusal: Core's `message`, else the editor's own text, as Core's bare `error` is no sentence for a person. */
function refusalOf(e: ApiError): string {
  if (typeof e.body.message === 'string') return e.body.message;
  if (e.status === 404) return 'This work item is no longer there.';
  return `Core refused the edit (status ${e.status}).`;
}

/** The sentence of REQ-06 shows while the item is `assigned` or `in-progress` and has an agent. */
export function agentMayWork(item: WorkItemDetail): boolean {
  return item.assignee_agent_id !== null && (item.status === 'assigned' || item.status === 'in-progress');
}

/** The name of the **Edit** button and of the open form; the modal's status form has its own **Save**. */
export const EDITOR_NAMES: Record<EditorKind, string> = {
  story: 'Edit the story',
  lists: 'Edit the files and services',
};

/** One edited field: the stored value it started from and the person's text. */
type Edit = { started: string; text: string };

/**
 * `item` is the item as the modal shows it. `onSaved` receives Core's answer to an accepted save; it is the editor's own
 * callback, not the `onChanged` that the links share, so that the modal can tell the acceptance panel. `onReread` reads the
 * item again after `ITEM_CHANGED` and after a lost answer. `editable` is false for a `done` or `cancelled` item: no **Edit**.
 * The editor must stay mounted while the modal gets newer items, so that the typed texts live through them.
 */
export function ItemEditor({
  kind,
  item,
  editable,
  onSaved,
  onReread,
  children,
}: {
  kind: EditorKind;
  item: WorkItemDetail;
  editable: boolean;
  onSaved: (item: WorkItemDetail) => void;
  onReread: Reread;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; unread: boolean } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // A newer item makes a notice that it could not be read again untrue; every other notice, and the typed texts, stay.
  useEffect(() => setNotice((n) => (n !== null && n.unread ? null : n)), [item]);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useSwapFocus(open, fieldRef, buttonRef);
  const saveRef = useRef<HTMLButtonElement>(null);
  useSendFocus(notice, sending, saveRef);

  const name = EDITOR_NAMES[kind];
  // An open editor stays open when the item becomes `done` or `cancelled`: the typed texts stay, and Core refuses the save.
  if (!open)
    return (
      <div className="flex flex-col gap-2">
        {children}
        {editable && (
          <div>
            <button ref={buttonRef} type="button" aria-label={name} className={actButton} onClick={() => setOpen(true)}>
              Edit
            </button>
          </div>
        )}
      </div>
    );

  const fields = fieldsOf(kind, item);
  // A field is sent when the person's text differs from the value it started from; every other field follows the item.
  const sent = fields.filter((f) => edits[f.key] !== undefined && normal(f, edits[f.key].text) !== normal(f, edits[f.key].started));
  const change: WorkItemChange = { updatedAt: item.updated_at };
  if (kind === 'story' && sent.length > 0) change.story = Object.fromEntries(sent.map((f) => [f.key, edits[f.key].text])) as Partial<NewStory>;
  if (kind === 'lists') for (const f of sent) change[f.key as ListKey] = linesOf(edits[f.key].text);

  // A text typed back to the value it started from is no edit: it is dropped, so that the field follows the item again. A
  // story text is compared read as `\n` line ends; a list as it is, so that a blank line can be typed. Typing in a field
  // that follows the item starts from the present value.
  const type = (f: EditorField, text: string) =>
    setEdits((d) => {
      const { [f.key]: kept, ...rest } = d;
      const old = editOf(f, kept);
      const started = old?.started ?? f.stored;
      const same = f.list ? text === started : normal(f, text) === normal(f, started);
      return same ? rest : { ...rest, [f.key]: { started, text } };
    });

  const close = () => {
    setOpen(false);
    setEdits({});
    setNotice(null);
  };

  const reread = async (read: string, unread: string) => {
    const ok = await rereadSucceeded(onReread);
    if (live.current) setNotice(ok ? { text: read, unread: false } : { text: unread, unread: true });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || sent.length === 0) return;
    setSending(true);
    setNotice(null);
    try {
      const answer = await changeWorkItem(item.id, change);
      if (!live.current) return;
      close();
      onSaved(answer);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError && err.body.error === 'ITEM_CHANGED') await reread(EDIT_CHANGED_TEXT, EDIT_CHANGED_UNREAD_TEXT);
      else if (err instanceof ApiError) setNotice({ text: refusalOf(err), unread: false });
      // No answer arrived: Core may or may not hold the edit, so the person sees the item as Core has it.
      else await reread(EDIT_LOST_TEXT, EDIT_LOST_UNREAD_TEXT);
    } finally {
      if (live.current) setSending(false);
    }
  };

  return (
    <form aria-label={name} onSubmit={save} className="flex flex-col gap-2 rounded-control border border-border p-2">
      <fieldset disabled={sending} className="m-0 flex flex-col gap-2 border-0 p-0">
        {fields.map((f, i) => {
          const edit = editOf(f, edits[f.key]);
          const moved = edit !== undefined && normal(f, edit.started) !== normal(f, f.stored);
          return (
            <div key={f.key} data-edit-field={f.key} className="flex flex-col gap-1">
              <label className="flex flex-col gap-1 text-[13px]">
                {f.label}
                <textarea ref={i === 0 ? fieldRef : undefined} value={edit?.text ?? f.stored} onChange={(e) => type(f, e.target.value)} rows={f.list ? 3 : 4} className={area} />
              </label>
              {f.hint !== undefined && <p className="m-0 text-[12px] text-muted-foreground">{f.hint}</p>}
              {moved && (
                <div data-present={f.key} className="rounded-control border border-border bg-surface-sunken p-2 text-[13px]">
                  <p className="m-0 text-muted-foreground">{PRESENT_TEXT}</p>
                  <p className="m-0 whitespace-pre-wrap break-words">{f.stored === '' ? EMPTY_TEXT : f.stored}</p>
                </div>
              )}
            </div>
          );
        })}
      </fieldset>
      {agentMayWork(item) && (
        <p data-sentence className="m-0 text-[13px] text-muted-foreground">
          {AGENT_TEXT}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button ref={saveRef} type="submit" disabled={sending || sent.length === 0} className={actButton}>
          Save
        </button>
        <button type="button" disabled={sending} className={actButton} onClick={close}>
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

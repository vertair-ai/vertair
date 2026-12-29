import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { changeWorkItem, type WorkItemChange, type WorkItemDetail } from '../platform/workItems';

/**
 * The control for a work item's status and its two assignees (Act on a Work Item REQ-08, with REQ-04, REQ-09 and REQ-10 for
 * them). Each value is a choice from the item's own `choices`, with one "Save" that sends only what the person changed.
 */

const field = 'h-8 rounded-control border border-border bg-surface-sunken px-2 text-[13px]';
const saveButton = 'h-8 rounded-control border border-border bg-transparent px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/** The values that decide whether a save starts or keeps back an agent. A new item's present values are both null. */
export interface AgentValues {
  status: string | null;
  agent: string | null;
}

const STARTS = (agent: string) => `Saving this starts the agent ${agent}, or queues it when other work holds the item.`;
const ALREADY_READY = 'This item is already ready, so assigning an agent does not start it. Save another status first, and then ready.';
const CLEARED = 'Work that has started goes on. No later step is given to this agent.';

/**
 * The one sentence of Act REQ-10 for the item's present values and the chosen values, or null when the save neither starts
 * nor keeps back an agent. The cases follow what starts a dispatch: a move to `ready` with an agent, and a return from review.
 */
export function agentSentence(present: AgentValues, chosen: AgentValues): string | null {
  if (chosen.agent !== null && chosen.status === 'ready' && present.status !== 'ready') return STARTS(chosen.agent);
  if (chosen.agent !== null && present.status === 'in-review' && chosen.status === 'in-progress') return STARTS(chosen.agent);
  if (present.status === 'ready' && chosen.status === 'ready' && present.agent === null && chosen.agent !== null) return ALREADY_READY;
  if (present.agent !== null && chosen.agent === null && (present.status === 'assigned' || present.status === 'in-progress')) return CLEARED;
  return null;
}

/** What the person chose and has not saved; an absent key is a field the person did not touch. */
interface Edits {
  status?: string;
  agent?: string | null;
  user?: string | null;
}

/** The list with the present value in it: Core may leave the present value out of its list, and the control still shows it. */
function withPresent(list: string[], present: string | null): string[] {
  return present === null || list.includes(present) ? list : [present, ...list];
}

/** The box's options: Core's list with the present value, and with the kept choice, which a newer read's list may leave out, so that the box shows what Save sends. */
function optionsFor(list: string[], present: string | null, chosen: string | null): string[] {
  return withPresent(withPresent(list, present), chosen);
}

/** An assignee control's value: the empty text stands for "Nobody". */
const optionOf = (v: string | null) => v ?? '';
const valueOf = (v: string) => (v === '' ? null : v);

function Select({ label, value, options, nobody = false, onChange }: { label: string; value: string | null; options: string[]; nobody?: boolean; onChange: (v: string | null) => void }) {
  return (
    <label className="flex flex-col gap-1 text-[13px]">
      {label}
      <select value={optionOf(value)} onChange={(e) => onChange(valueOf(e.target.value))} className={field}>
        {nobody && <option value="">Nobody</option>}
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}

export const ITEM_CHANGED_TEXT = 'This item changed since it was read. Its present values are shown, and your choices are kept. Save again, or change them.';
export const ITEM_CHANGED_UNREAD_TEXT = 'This item changed since it was read, and it could not be read again, so the values shown are old. Your choices are kept; read the item again before you save.';
export const LOST_TEXT = 'The change may or may not have been saved. The item was read again; check its values before you save again.';
export const LOST_UNREAD_TEXT = 'The change may or may not have been saved, and the item could not be read again. Read it again and check its values before you save again.';

/** Reads the item again: true when the read succeeded, false when it failed. A callback that returns nothing counts as a success. */
export type Reread = () => Promise<boolean | void> | boolean | void;

/** Runs a reread and says whether it succeeded; a reread that throws failed. */
export async function rereadSucceeded(onReread: Reread): Promise<boolean> {
  try {
    return (await onReread()) !== false;
  } catch {
    return false;
  }
}

/** The words for a refusal: Core's `message` for a coded refusal, else this control's own text, as Core's bare `error` is no sentence for a person. */
function refusalOf(e: ApiError): string {
  if (typeof e.body.message === 'string') return e.body.message;
  if (e.status === 404) return 'This work item is no longer there.';
  return `Core refused the change (status ${e.status}).`;
}

/**
 * `item` is the item as its read gives it. `onChanged` receives Core's answer to an accepted change. `onReread` reads the item
 * again, after an `ITEM_CHANGED` refusal and after a request whose answer was lost; the control keeps the person's choices
 * across it, and tells the control whether the read succeeded. The control shows nothing for an item whose `choices` is null, an open decision, and no status for a release.
 */
export function ItemChange({ item, onChanged, onReread }: { item: WorkItemDetail; onChanged: (item: WorkItemDetail) => void; onReread: Reread }) {
  const [edits, setEdits] = useState<Edits>({});
  const [sending, setSending] = useState(false);
  // `unread` marks a notice that the item could not be read again: a newer read of the item makes it untrue, so it is cleared.
  const [notice, setNotice] = useState<{ text: string; unread: boolean } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // A new `item` is a newer read, or Core's answer to a write: either way the item was read. Every other notice, and the choices, stay.
  useEffect(() => setNotice((n) => (n !== null && n.unread ? null : n)), [item]);

  const choices = item.choices;
  if (choices === null) return null;
  const statusShown = item.type !== 'release';

  const chosen = {
    status: edits.status !== undefined ? edits.status : item.status,
    agent: 'agent' in edits ? (edits.agent ?? null) : item.assignee_agent_id,
    user: 'user' in edits ? (edits.user ?? null) : item.assignee_user,
  };
  // Only a value that differs from the present one is sent: a key that is absent leaves its field, and null clears it.
  const change: WorkItemChange = { updatedAt: item.updated_at };
  if (statusShown && chosen.status !== item.status) change.status = chosen.status;
  if (chosen.agent !== item.assignee_agent_id) change.assigneeAgentId = chosen.agent;
  if (chosen.user !== item.assignee_user) change.assigneeUser = chosen.user;
  const changed = Object.keys(change).length > 1;
  const sentence = changed ? agentSentence({ status: item.status, agent: item.assignee_agent_id }, { status: chosen.status, agent: chosen.agent }) : null;

  // The modal shows a failed read itself; the notice still says what happened to the change, and whether the values shown are Core's.
  const reread = async (read: string, unread: string) => {
    const ok = await rereadSucceeded(onReread);
    if (live.current) setNotice(ok ? { text: read, unread: false } : { text: unread, unread: true });
  };

  // A choice equal to the present value is no choice: it is dropped, so that a later read's value shows instead of an old one.
  const choose = <K extends keyof Edits>(key: K, value: Edits[K], present: Edits[K]) =>
    setEdits((d) => {
      const { [key]: _dropped, ...rest } = d;
      return value === present ? rest : { ...rest, [key]: value };
    });

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || !changed) return;
    setSending(true);
    setNotice(null);
    try {
      const answer = await changeWorkItem(item.id, change);
      if (!live.current) return;
      setEdits({});
      onChanged(answer);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError && err.body.error === 'ITEM_CHANGED') await reread(ITEM_CHANGED_TEXT, ITEM_CHANGED_UNREAD_TEXT);
      else if (err instanceof ApiError) setNotice({ text: refusalOf(err), unread: false });
      // No answer arrived: Core may or may not hold the change, so the person sees the item as Core has it.
      else await reread(LOST_TEXT, LOST_UNREAD_TEXT);
    } finally {
      if (live.current) setSending(false);
    }
  };

  return (
    <form aria-label="Change the status and assignees" onSubmit={save} className="flex flex-col gap-2">
      <fieldset disabled={sending} className="m-0 flex flex-wrap gap-3 border-0 p-0">
        {statusShown && (
          <Select label="Status" value={chosen.status} options={optionsFor(choices.statuses, item.status, chosen.status)} onChange={(v) => choose('status', v ?? item.status, item.status)} />
        )}
        <Select label="Agent" value={chosen.agent} nobody options={optionsFor(choices.agents, item.assignee_agent_id, chosen.agent)} onChange={(v) => choose('agent', v, item.assignee_agent_id)} />
        <Select label="Person" value={chosen.user} nobody options={optionsFor(choices.people, item.assignee_user, chosen.user)} onChange={(v) => choose('user', v, item.assignee_user)} />
      </fieldset>
      {sentence !== null && (
        <p data-sentence className="m-0 text-[13px] text-muted-foreground">
          {sentence}
        </p>
      )}
      <div className="flex items-center gap-3">
        <button type="submit" disabled={sending || !changed} className={saveButton}>
          Save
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

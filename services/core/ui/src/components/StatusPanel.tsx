import { useEffect, useId, useRef, useState } from 'react';
import { PERSON_STATUSES, PRD_TYPE, PROJECT_MISSING, type DocumentStatus, type FactsWrite } from '../platform/library';
import { DocumentFacts } from './DocumentFacts';
import { useSendFocus } from './useSendFocus';

/** The recorded statuses a content hint is computed for (Definition Work Tracking REQ-13). */
const HINTED = ['Draft', 'WIP', 'Ready for Audit'];

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the status read's content hint says to show, or null for nothing (UI Core Views REQ-11). */
function hintText(status: DocumentStatus): { text: string; unavailable: boolean } | null {
  const hint = status.contentHint;
  if (hint === undefined || hint === null || status.status === null || !HINTED.includes(status.status)) return null;
  if (!hint.available) return { text: sentence(hint.reason), unavailable: true };
  return { text: hint.message, unavailable: false };
}

/** A change of the governing PRD as Core sends it. The status type does not name it, so it is read here as Core sends it. */
interface PrdChange {
  previousPrd: string | null;
  newPrd: string | null;
  actor: string;
  changedAt: string;
}

const FACT_NAMES: Record<string, string> = { documentIdentifier: 'Document ID', targetVersion: 'Target version' };

const namesOrNone = (names: readonly string[] | undefined) => (names === undefined || names.length === 0 ? 'none' : names.join(', '));

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((n, i) => n === b[i]);

const smallButton = 'cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground disabled:opacity-50';

/**
 * The projects of the open document beside its type and status (Shared Library REQ-05), shown only when the install has
 * more than one project and the document has a project or misses one. With `onSave` and Core's `projectChoices`, "Change
 * projects" opens the choice: for a PRD one or more projects and which one is first, for any other document one of the
 * choices. A refusal keeps the form and the person's choice; Core's message shows with the panel's refusal. Each name is
 * plain text.
 */
function DocumentProjects({ status, busy, onSave }: { status: DocumentStatus; busy: boolean; onSave?: (projects: string[]) => Promise<boolean> }) {
  const names = status.projects ?? [];
  const missing = status.projectMissing === true;
  const choices = status.projectChoices ?? null;
  const isPrd = status.documentType === PRD_TYPE;
  const [draft, setDraft] = useState<string[] | null>(null);
  const groupId = useId();
  if (status.severalProjects !== true || (names.length === 0 && !missing && (choices === null || onSave === undefined))) return null;
  const editable = onSave !== undefined && choices !== null;
  const shown = missing ? PROJECT_MISSING : names.join(', ');

  const open = () => setDraft(missing ? [] : isPrd ? [...names] : names.slice(0, 1));
  const save = async () => {
    if (draft === null) return;
    if (await onSave!(draft)) setDraft(null);
  };
  // A PRD's choices: the chosen ones in their order, then the others by Core's order.
  const unchosen = draft === null || choices === null ? [] : choices.filter((c) => !draft.includes(c));
  const unchanged = draft !== null && !missing && sameList(draft, names);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 break-words">
          {isPrd ? 'Projects' : 'Project'}: <strong data-field="projects">{shown === '' ? 'none' : shown}</strong>
        </span>
        {editable && draft === null && (
          <button type="button" onClick={open} className="cursor-pointer border-0 bg-transparent p-0 text-primary underline">
            Change projects
          </button>
        )}
      </div>
      {editable && draft !== null && (
        <div role="group" aria-labelledby={groupId} className="flex min-w-0 flex-col gap-1">
          <span id={groupId} className="text-muted-foreground">
            {isPrd ? 'Projects, the first first' : 'Project'}
          </span>
          {isPrd ? (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {draft.map((name, i) => (
                <li key={name} data-choice className="flex min-w-0 flex-wrap items-center gap-2">
                  <label className="flex min-w-0 items-center gap-2 break-words">
                    <input type="checkbox" checked onChange={() => setDraft(draft.filter((n) => n !== name))} />
                    {name}
                  </label>
                  {i === 0 ? (
                    <span className="text-[13px] text-muted-foreground">(first)</span>
                  ) : (
                    <button type="button" aria-label={`Make ${name} first`} onClick={() => setDraft([name, ...draft.filter((n) => n !== name)])} className={smallButton}>
                      Make first
                    </button>
                  )}
                </li>
              ))}
              {unchosen.map((name) => (
                <li key={name} data-choice className="flex min-w-0 items-center gap-2">
                  <label className="flex min-w-0 items-center gap-2 break-words">
                    <input type="checkbox" checked={false} onChange={() => setDraft([...draft, name])} />
                    {name}
                  </label>
                </li>
              ))}
            </ul>
          ) : (
            <select aria-label="Project" value={draft[0] ?? ''} onChange={(e) => setDraft(e.target.value === '' ? [] : [e.target.value])} className="self-start rounded-control border border-border bg-surface-sunken px-2 py-0.5">
              {draft.length === 0 && <option value="">Choose a project</option>}
              {(choices ?? []).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || draft.length === 0 || unchanged} onClick={() => void save()} className={smallButton}>
              Save projects
            </button>
            <button type="button" disabled={busy} onClick={() => setDraft(null)} className={smallButton}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const orNone = (value: string | null | undefined) => (value === undefined || value === null || value === '' ? 'none' : value);

/** The lines under "History": the status changes, the fact changes and the changes of the governing PRD, the newest first. */
function historyLines(status: DocumentStatus): { at: string; text: string }[] {
  const time = (at: string) => new Date(at).toLocaleString();
  const lines: { at: string; order: number; text: string }[] = [];
  status.statusHistory.forEach((c, i) =>
    lines.push({ at: c.changedAt, order: i, text: `${c.newStatus ?? 'No status'} — by ${c.actor}, ${time(c.changedAt)}, previously ${c.previousStatus ?? 'no status'}` }),
  );
  (status.factHistory ?? []).forEach((c, i) =>
    lines.push({
      at: c.changedAt,
      order: i,
      text: `${FACT_NAMES[c.fact] ?? c.fact}: ${orNone(c.newValue)} — by ${c.actor}, ${time(c.changedAt)}, previously ${orNone(c.previousValue)}`,
    }),
  );
  const prdHistory = (status as { governingPrdHistory?: PrdChange[] | null }).governingPrdHistory ?? [];
  prdHistory.forEach((c, i) => lines.push({ at: c.changedAt, order: i, text: `Governing PRD changed — by ${c.actor}, ${time(c.changedAt)}` }));
  // An install with one project shows no project (Shared Library REQ-15).
  if (status.severalProjects === true)
    (status.projectsHistory ?? []).forEach((c, i) =>
      lines.push({ at: c.changedAt, order: i, text: `Projects: ${namesOrNone(c.new)} — by ${c.actor}, ${time(c.changedAt)}, previously ${namesOrNone(c.previous)}` }),
    );
  // The newest first; within one list at the same time, the later entry first.
  return lines.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.order - a.order);
}

/**
 * A registered document's status (UI Core Views REQ-10, REQ-11): the recorded status, its history on request,
 * the three statuses a person may set, Core's refusal when it refuses, and the content hint. Nothing here
 * changes the status on account of the hint.
 *
 * The section is named "Facts in Vertair" (Facts about a Document REQ-11): it also holds the facts about the document and
 * their form, from `facts`, the last status read for this document, which the page keeps while it reads the status again.
 * Below 768 pixels its content starts closed behind one button that shows the status; from 768 pixels on it is always open.
 * The page mounts one panel per document, so another document starts closed again.
 */
export function StatusPanel({
  status,
  refusal,
  busy,
  onSet,
  facts = null,
  factsBusy = false,
  factsRefusal = null,
  onSaveFacts,
  onSaveProjects,
}: {
  status: DocumentStatus | null;
  refusal: string | null;
  busy: boolean;
  onSet: (status: string) => void;
  /** The last status read for this document, kept during a read again; null before the first read and after a failed one. */
  facts?: DocumentStatus | null;
  factsBusy?: boolean;
  factsRefusal?: string | null;
  /** Saves the facts; undefined shows them without the controls. */
  onSaveFacts?: (values: FactsWrite) => Promise<boolean>;
  /** Saves the projects and resolves whether Core took them; undefined shows the projects without the controls. A refusal
   * comes back as `refusal`. */
  onSaveProjects?: (projects: string[]) => Promise<boolean>;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const shownStatus = status ?? facts;
  const [choice, setChoice] = useState<string>(PERSON_STATUSES[0]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const hint = status === null ? null : hintText(status);
  const history = status === null ? [] : historyLines(status);
  // The status read before the person pressed "Set status", or null when the person has not pressed it. The document view
  // reads the status again after the request, and the button is disabled while it does, so the request has ended for the
  // focus once a newer status has arrived. The focus then goes back to the button, unless the person moved it meanwhile.
  const [pressed, setPressed] = useState<{ before: DocumentStatus | null } | null>(null);
  const setButton = useRef<HTMLButtonElement>(null);
  useSendFocus(pressed, busy || status === null, setButton);
  useEffect(() => {
    if (pressed !== null && !busy && status !== null && status !== pressed.before) setPressed(null);
  }, [pressed, busy, status]);
  return (
    <section aria-label="Facts in Vertair" className="score-ui flex min-w-0 flex-col gap-2 border-b border-border px-6 py-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((o) => !o)}
        className="cursor-pointer self-start break-words border-0 bg-transparent p-0 text-left text-primary underline md:hidden"
      >
        Facts in Vertair: {shownStatus === null ? '…' : (shownStatus.status ?? 'No status')}
      </button>
      <div id={contentId} data-facts-content className={`min-w-0 flex-col gap-2 ${expanded ? 'flex' : 'hidden'} md:flex`}>
        <div className="flex flex-wrap items-center gap-3">
          <span>
            Status: <strong data-field="status">{status === null ? '…' : (status.status ?? 'No status')}</strong>
          </span>
          <label className="flex items-center gap-2">
            <span className="sr-only">New status</span>
            <select value={choice} onChange={(e) => setChoice(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-0.5">
              {PERSON_STATUSES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <button
            ref={setButton}
            type="button"
            disabled={busy || status === null}
            onClick={() => {
              setPressed({ before: status });
              onSet(choice);
            }}
            className="cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground disabled:opacity-50"
          >
            Set status
          </button>
          <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)} className="cursor-pointer border-0 bg-transparent p-0 text-primary underline">
            History
          </button>
        </div>
        {shownStatus !== null && <DocumentProjects status={shownStatus} busy={busy} onSave={onSaveProjects} />}
        {hint !== null && (
          <p role="status" data-hint className={`m-0 ${hint.unavailable ? 'text-muted-foreground' : 'text-caution'}`}>
            {hint.text}
          </p>
        )}
        {refusal !== null && (
          <p role="alert" className="m-0 text-destructive">
            {refusal}
          </p>
        )}
        {facts !== null && <DocumentFacts status={facts} busy={factsBusy} refusal={factsRefusal} onSave={onSaveFacts} />}
        {historyOpen && status !== null && (
          <ol aria-label="Status history" className="m-0 min-w-0 list-none break-words p-0 text-[13px] text-muted-foreground">
            {history.length === 0 && <li>No changes.</li>}
            {history.map((line, i) => (
              <li key={i}>{line.text}</li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

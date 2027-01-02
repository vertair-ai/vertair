import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { FilterPanel } from '../components/FilterPanel';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { createRelease } from '../platform/releases';
import { readStatuses, type CustomStatus } from '../platform/statuses';
import { onWorkItemChanged, parkedOf, readWorkItems, type GoverningDocument, type WorkItem } from '../platform/workItems';
import { formatRoute, itemHref, type Route } from '../route';
import { projectsOf, statusOrder } from './counts';
import { StatusStrip, type StripStatus } from './StatusStrip';
import { StatusEditor } from './StatusEditor';
import { Modal } from '../components/ui/Modal';
import { sidewaysScroll } from '../components/ui/sidewaysScroll';
import { button } from '../components/WorkItemModal';
import { useSendFocus } from '../components/useSendFocus';
import { CHAT_SPACE } from '../chat/space';

type TasksRoute = Extract<Route, { view: 'tasks' }>;

/** The value of the "No PRD" and "No feature" choices, as the fragment writes it (Work Item Modal REQ-07). */
const NONE = 'none';

interface Choice {
  value: string;
  label: string;
}

/**
 * The choices of one governing-document filter over the given items: each different document, told apart by id and
 * sorted by label (a label two documents share shows its id), then "No ..." when an item has none.
 */
function choicesOf(items: WorkItem[], key: 'prd' | 'feature', none: string): Choice[] {
  const documents = new Map<string, GoverningDocument>();
  let unlinked = false;
  for (const item of items) {
    const document = item[key];
    if (document) documents.set(document.id, document);
    else unlinked = true;
  }
  const sorted = [...documents.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const labels = sorted.map((d) => d.name);
  const choices = sorted.map((d) => ({ value: d.id, label: labels.filter((l) => l === d.name).length > 1 ? `${d.name} (${d.id})` : d.name }));
  return unlinked ? [...choices, { value: NONE, label: none }] : choices;
}

const matches = (item: WorkItem, key: 'prd' | 'feature', chosen: string | undefined) =>
  chosen === undefined || (chosen === NONE ? !item[key] : item[key]?.id === chosen);

function Card({ item }: { item: WorkItem }) {
  const assignee = item.assignee_user ?? item.assignee_agent_id ?? 'unassigned';
  return (
    <li>
      <a
        href={itemHref(item.id)}
        aria-label={item.display_name}
        className="block rounded-control border border-border bg-surface p-2 text-foreground no-underline hover:border-primary"
      >
        <span className="score-ui block">{item.display_name}</span>
        {parkedOf(item) !== null && (
          // Text, not color alone (REQ-09): the word says it.
          <span data-field="parked" className="mt-1 inline-block rounded-control border border-caution px-1.5 text-[12px] font-semibold text-foreground">
            Parked
          </span>
        )}
        <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
          <span>
            Type: <span data-field="type">{item.type}</span>
          </span>
          <span>
            Assignee: <span data-field="assignee">{assignee}</span>
          </span>
          <span>
            Priority: <span data-field="priority">{item.priority === 0 ? 'none' : item.priority}</span>
          </span>
        </span>
      </a>
    </li>
  );
}

/** What the form says when no answer arrived to a create. */
const LOST = 'The release may or may not have been created. Look at the board before you create it again.';

/**
 * The "New release" control (Release REQ-01): a button, and a small form with one field, the name. It sits beside the board
 * and not in the filters, because the filters can be hidden. `onCreated` gets the new release's id; `onLost` reads the board again.
 */
function NewRelease({ project, onCreated, onLost }: { project: string; onCreated: (id: string) => void; onLost: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A ref as well as the state, so that a second submit before the re-render sends nothing.
  const busy = useRef(false);
  // The project of the open form. An answer that arrives after the project changed is dropped.
  const current = useRef(project);
  const live = useRef(true);
  const opener = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);
  const sendButton = useRef<HTMLButtonElement>(null);
  useSendFocus(notice, sending, sendButton);
  useEffect(() => () => void (live.current = false), []);

  // Focus moves to the field when the form opens, and back to "New release" when it closes.
  useEffect(() => {
    if (open) field.current?.focus();
    else if (wasOpen.current) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);

  // When the open project changes, the form closes.
  useEffect(() => {
    current.current = project;
    busy.current = false;
    setSending(false);
    setOpen(false);
    setName('');
    setNotice(null);
  }, [project]);

  const close = () => {
    setOpen(false);
    setName('');
    setNotice(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (busy.current || trimmed === '') return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    const asked = project;
    const stale = () => !live.current || current.current !== asked;
    try {
      const release = await createRelease(asked, trimmed);
      if (stale()) return;
      close();
      onCreated(release.id);
    } catch (err) {
      if (stale() || err instanceof GateError) return;
      if (err instanceof ApiError) {
        // Core said no: the name stays, with Core's sentence.
        setNotice(refusalText(err));
      } else {
        // No answer arrived: Core may or may not have made it, so the board is read again.
        setNotice(LOST);
        onLost();
      }
    } finally {
      if (!stale()) {
        busy.current = false;
        setSending(false);
      }
    }
  };

  if (!open) {
    return (
      <div className="mb-3">
        <button ref={opener} type="button" onClick={() => setOpen(true)} className={button}>
          New release
        </button>
      </div>
    );
  }
  return (
    <form aria-label="New release" onSubmit={(e) => void submit(e)} className="mb-3 flex max-w-full flex-col gap-2 rounded-control border border-border p-3">
      <label className="flex min-w-0 flex-col gap-1">
        Name
        <input
          ref={field}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full min-w-0 max-w-[24rem] rounded-control border border-border bg-surface-sunken px-2 py-1"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button ref={sendButton} type="submit" disabled={sending || name.trim() === ''} className={button}>
          Create release
        </button>
        <button type="button" onClick={close} className={button}>
          Keep as it is
        </button>
      </div>
      {notice !== null && (
        <p role="alert" className="m-0 break-words text-[13px] text-destructive">
          {notice}
        </p>
      )}
    </form>
  );
}

/**
 * The task view (UI Core Views REQ-07): one project's work items as cards in one column per status. Its six
 * filters live in the fragment; the status, PRD and Feature filters work on the loaded items without a new read.
 */
export function TaskView({ route, go }: { route: TasksRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [types, setTypes] = useState<string[]>([]);
  // The chosen project's items, unfiltered: its types, and the number of its parked items whatever the other filters are (REQ-09).
  const [projectItems, setProjectItems] = useState<WorkItem[] | null>(null);
  const [board, setBoard] = useState<WorkItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The project whose board read failed, so that the strip knows that read has ended.
  const [boardFailed, setBoardFailed] = useState<string | null>(null);
  // The chosen project's own statuses (R1), or the sentence of a failed read (R6). An answer names its project, so that one for a
  // project that is no longer chosen counts for nothing.
  const [own, setOwn] = useState<{ project: string; custom: CustomStatus[]; error: string | null } | null>(null);
  // Counts the reads asked for by a create, so that the board and the types are read again.
  const [reads, setReads] = useState(0);
  // Counts the reads of the own statuses asked for by a write in the editor (R5), so that the strip and the columns follow it.
  const [ownReads, setOwnReads] = useState(0);
  // Whether the editor of the own statuses is open (R5).
  const [editing, setEditing] = useState(false);
  const project = route.project ?? projects?.[0];

  useEffect(() => {
    let live = true;
    readWorkItems().then(
      (rows) => live && setProjects(projectsOf(rows)),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    setProjectItems(null);
    readWorkItems({ project }).then(
      (rows) => {
        if (!live) return;
        setTypes([...new Set(rows.map((i) => i.type))].sort());
        setProjectItems(rows);
      },
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [project, reads]);

  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    setBoard(null);
    setBoardFailed(null);
    readWorkItems({ project, type: route.type, assignee: route.mine ? 'me' : undefined }).then(
      (rows) => live && setBoard(rows),
      (e) => {
        if (!live) return;
        setBoardFailed(project);
        if (!(e instanceof GateError)) setError(refusalText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [project, route.type, route.mine, reads]);

  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    readStatuses(project).then(
      (s) => live && setOwn({ project, custom: s.custom, error: null }),
      (e) => live && setOwn({ project, custom: [], error: e instanceof GateError ? null : refusalText(e) }),
    );
    return () => {
      live = false;
    };
  }, [project, ownReads]);

  // An item that a control in the page changed, such as Resume in the modal, shows changed without a new read.
  useEffect(
    () =>
      onWorkItemChanged((changed) => {
        const replace = (rows: WorkItem[] | null) => rows && rows.map((i) => (i.id === changed.id ? { ...i, ...changed } : i));
        setBoard(replace);
        setProjectItems(replace);
      }),
    [],
  );

  // The PRD and Feature filters work on the loaded items and make no read. A value that is no choice counts as "All".
  const loaded = board ?? [];
  const prdChoices = useMemo(() => choicesOf(loaded, 'prd', 'No PRD'), [board]);
  const prd = prdChoices.some((c) => c.value === route.prd) ? route.prd : undefined;
  const underPrd = useMemo(() => loaded.filter((i) => matches(i, 'prd', prd)), [board, prd]);
  const featureChoices = useMemo(() => choicesOf(underPrd, 'feature', 'No feature'), [underPrd]);
  const feature = featureChoices.some((c) => c.value === route.feature) ? route.feature : undefined;
  const parkedOnly = route.parked === true;
  const visible = useMemo(() => underPrd.filter((i) => matches(i, 'feature', feature) && (!parkedOnly || parkedOf(i) !== null)), [underPrd, feature, parkedOnly]);
  const ownStatuses = own !== null && own.project === project ? own : null;
  // One list for the strip and the columns (R1): the statuses of the loaded items and the project's own statuses, so that an own
  // status without items has a column too.
  const columns = useMemo(
    () => statusOrder([...(board ?? []), ...(ownStatuses?.custom ?? []).map((c) => ({ status: c.status }))]),
    [board, ownStatuses],
  );
  // The Parked filter shows parked items at any status, so it shows every column, those the Status filter hides included.
  const shown = route.status === undefined || parkedOnly ? columns : columns.filter((s) => route.status!.includes(s));
  const parkedCount = projectItems === null ? null : projectItems.filter((i) => parkedOf(i) !== null).length;
  // A filter change drops a PRD or a feature that the loaded items do not have; while they load, it is not known which those are.
  const governing = board === null ? {} : { prd, feature };
  const set = (patch: Partial<TasksRoute>) => go({ ...route, project, ...governing, ...patch });
  const setPrd = (value: string) => {
    const chosen = value === '' ? undefined : value;
    const stays = choicesOf(loaded.filter((i) => matches(i, 'prd', chosen)), 'feature', 'No feature').some((c) => c.value === route.feature);
    set({ prd: chosen, feature: stays ? route.feature : undefined });
  };
  const toggleStatus = (status: string) => {
    const current = route.status ?? columns;
    const next = current.includes(status) ? current.filter((s) => s !== status) : columns.filter((s) => s === status || current.includes(s));
    set({ status: next.length === columns.length && columns.every((s) => next.includes(s)) ? undefined : next });
  };
  // The filters set (BF-094). Project always has a value and does not count; Status is on the strip, not in the form.
  const setCount = [route.type !== undefined, prd !== undefined, feature !== undefined, route.mine, parkedOnly].filter(Boolean).length;
  const ready = projects !== null && project !== undefined;
  // The strip (R1-R4), once the read of the items and the read of the own statuses have each answered or failed: a press before
  // that would write an address that leaves the own statuses out. Each number is that of the column's cards (R2).
  const refines = new Map((ownStatuses?.custom ?? []).map((c) => [c.status, c.baseline]));
  const answered = ownStatuses !== null && (board !== null || boardFailed === project);
  const current: StripStatus[] | null = answered
    ? columns.map((name) => ({ name, count: visible.filter((i) => i.status === name).length, shown: shown.includes(name), refines: refines.get(name) }))
    : null;
  // While the board loads again for the same project, the last strip stays, disabled.
  const lastStrip = useRef<{ project: string; statuses: StripStatus[] } | null>(null);
  if (current !== null && project !== undefined) lastStrip.current = { project, statuses: current };
  const strip = current ?? (lastStrip.current !== null && lastStrip.current.project === project ? lastStrip.current.statuses : null);

  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-6">
      <FilterPanel
        title="Tasks"
        count={setCount}
        ready={ready}
        note={project}
        notices={
          <>
            {error !== null && (
              <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
                {error}
              </p>
            )}
            {projects !== null && projects.length === 0 && <p className="text-muted-foreground">No work items.</p>}
          </>
        }
      >
        {projects !== null && project !== undefined && (
          <>
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              Project
              <select value={project} onChange={(e) => set({ project: e.target.value, type: undefined, prd: undefined, feature: undefined })} className="max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1">
                {[...new Set([...projects, project])].sort().map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              Type
              <select value={route.type ?? ''} onChange={(e) => set({ type: e.target.value === '' ? undefined : e.target.value })} className="max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {[...new Set([...types, ...(route.type === undefined ? [] : [route.type])])].sort().map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              PRD
              <select value={prd ?? ''} onChange={(e) => setPrd(e.target.value)} className="max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {prdChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              Feature
              <select value={feature ?? ''} onChange={(e) => set({ feature: e.target.value === '' ? undefined : e.target.value })} className="max-w-full rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {featureChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={route.mine} onChange={(e) => set({ mine: e.target.checked })} />
              Assigned to me
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={parkedOnly} onChange={(e) => set({ parked: e.target.checked || undefined })} />
              <span>
                Parked{parkedCount !== null && <span className="tabular-nums"> ({parkedCount})</span>}
              </span>
            </label>
          </>
        )}
      </FilterPanel>
      {/* The "New PRD" control (New PRD REQ-03): a link to the form, which opens with this project chosen. It does not wait for a
          project, because a project without work items can need its first PRD. Beside it, "New work item" (Write a Story REQ-04)
          links to that form in the same way. */}
      <div className="mb-3 flex flex-wrap gap-2">
        <a href={formatRoute({ view: 'new-prd', project })} className={`${button} inline-flex items-center text-foreground no-underline`}>
          New PRD
        </a>
        <a href={formatRoute({ view: 'new-work-item', project })} className={`${button} inline-flex items-center text-foreground no-underline`}>
          New work item
        </a>
      </div>
      {ready && (
        <NewRelease
          project={project}
          onCreated={(id) => {
            setReads((n) => n + 1);
            // The new release's modal opens, as a card's link opens one.
            set({ item: id });
          }}
          onLost={() => setReads((n) => n + 1)}
        />
      )}
      {/* "Edit statuses" (R5) sits beside the strip and opens the editor of the project's own statuses. It needs one chosen
          project, and it stays after a failed read of the own statuses. The strip wraps (R11), and on a
          phone it goes under the button; the board below keeps its own sideways scroll. */}
      <div className="mb-3 flex min-w-0 max-w-full flex-wrap items-start gap-2">
        <button type="button" disabled={!ready} onClick={() => setEditing(true)} className={button}>
          Edit statuses
        </button>
        {ready && (strip !== null || ownStatuses?.error) && (
          <div className="min-w-0 max-w-full flex-1 basis-64">
            {strip !== null && <StatusStrip statuses={strip} parked={parkedOnly} disabled={current === null} onToggle={toggleStatus} />}
            {ownStatuses?.error && (
              <p role="alert" className="m-0 mt-1 break-words text-[13px] text-destructive">
                The project's own statuses could not be read: {ownStatuses.error}
              </p>
            )}
          </div>
        )}
      </div>
      {ready && (
        <Modal title={`Statuses of ${project}`} open={editing} onOpenChange={setEditing}>
          {/* A key per project, so that a write for one project never reaches another. */}
          <StatusEditor key={project} project={project} onChanged={() => setOwnReads((n) => n + 1)} />
        </Modal>
      )}
      {ready && (
        <>
          {board === null ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : (
            <div role="list" aria-label="Board" className={`flex min-h-0 flex-1 gap-3 ${sidewaysScroll} pb-2`}>
              {shown.map((status) => {
                const cards = visible.filter((i) => i.status === status);
                return (
                  <section role="listitem" key={status} aria-label={`Column ${status}`} className="flex w-[240px] shrink-0 flex-col rounded-control bg-surface-sunken p-2">
                    <h2 className="score-label m-0 mb-2 flex justify-between uppercase text-muted-foreground">
                      <span>{status}</span>
                      <span className="tabular-nums">{cards.length}</span>
                    </h2>
                    {/* The list ends with the free space under the Chat button, so its last card can be scrolled clear of it. */}
                    <ul className={`m-0 flex list-none flex-col gap-2 overflow-y-auto p-0 ${CHAT_SPACE}`}>
                      {cards.map((item) => (
                        <Card key={item.id} item={item} />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

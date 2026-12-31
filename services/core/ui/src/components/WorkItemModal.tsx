import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type FormEvent, type KeyboardEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { announceWorkItem, parkedOf, postComment, readWorkItem, type TokenTotal, type WorkItem, type WorkItemComment, type WorkItemDetail } from '../platform/workItems';
import { AcceptancePanel } from './AcceptancePanel';
import { ApprovalPanel } from './ApprovalPanel';
import { ItemChange, ItemFeature } from './ItemChange';
import { ItemRecord } from './ItemRecord';
import { ParkedPanel } from './ParkedPanel';
import { PrdReviewPanel } from './PrdReviewPanel';
import { ReleasePanel } from './ReleasePanel';
import { MarkdownView } from './MarkdownView';
import { sidewaysScroll } from './ui/sidewaysScroll';
import { useSendFocus } from './useSendFocus';

/** Everything the modal can focus, for the Tab trap. */
export const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export const button = 'h-8 rounded-control border border-border bg-transparent px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

export const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/**
 * What the modal gives the decision card (Work Item Modal REQ-04, Decision Card REQ-04), which it renders for every item whose
 * `decision` is `open` or `closed`, above the comment form. The card reads `GET /api/decisions/<id>` itself; `onRefresh` makes
 * the modal read the item again, so that `commentable` is current, and announce it, so that a view or a feature modal behind reads
 * again (Features View REQ-12); `version` counts the comments added through the
 * modal's form, after each of which the card reads the decision again. `onAnswered` tells the shell that the decision has an answer.
 */
export interface DecisionCardProps {
  item: WorkItemDetail;
  /** The signed-in person. */
  username: string;
  version: number;
  onRefresh: () => Promise<void>;
  onAnswered: () => void;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span>
      {label}: {children}
    </span>
  );
}

const count = (n: number) => n.toLocaleString('en-US');

/**
 * The text of the token line (Build Cost Telemetry REQ-04): the four totals, and how many steps did not report their counts.
 * The feature modal shows a feature's total with it too (Features View REQ-13).
 */
export function tokensText(total: TokenTotal, story: boolean): string {
  const { input, output, cacheWrite, cacheRead, unknownSteps } = total;
  if (input === 0 && output === 0 && cacheWrite === 0 && cacheRead === 0 && unknownSteps === 0) return 'No tokens are recorded.';
  const counts = `${count(input)} input, ${count(output)} output, ${count(cacheWrite)} cache write, ${count(cacheRead)} cache read.`;
  const text = `${story ? 'Tokens, with the subtasks' : 'Tokens'}: ${counts}`;
  if (unknownSteps === 0) return text;
  return unknownSteps === 1 ? `${text} 1 step did not report its counts.` : `${text} ${count(unknownSteps)} steps did not report their counts.`;
}

/** The token line's text, or null when it shows none: for a decision, and for an item whose answer has no `tokens`. */
function tokenLine(item: WorkItemDetail): string | null {
  if (item.decision !== null || item.tokens == null) return null;
  if (item.type === 'story' && item.tokens.story != null) return tokensText(item.tokens.story, true);
  return tokensText(item.tokens.item, false);
}

function Details({ item }: { item: WorkItemDetail }) {
  const description = item.description ?? '';
  const tokens = tokenLine(item);
  return (
    <>
      <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        <Field label="Type">
          <span data-field="type">{item.type}</span>
        </Field>
        <Field label="Status">
          <span data-field="status">{item.status}</span>
        </Field>
        {/* The agent and the person are two values (Act REQ-08); an open decision shows neither, as its card owns what it shows. */}
        {item.decision !== 'open' && (
          <>
            <Field label="Agent">
              <span data-field="agent">{item.assignee_agent_id ?? 'nobody'}</span>
            </Field>
            <Field label="Person">
              <span data-field="person">{item.assignee_user ?? 'nobody'}</span>
            </Field>
          </>
        )}
        <Field label="Priority">
          <span data-field="priority">{item.priority === 0 ? 'none' : item.priority}</span>
        </Field>
      </p>
      {tokens !== null && (
        <p data-field="tokens" className="m-0 text-[13px] text-muted-foreground">
          {tokens}
        </p>
      )}
      {/* An approval's card shows what it allows in the description's place (Decision and Approval Types REQ-12). */}
      {item.decision === null && item.approval == null && (
        <section aria-label="Description" className={`flex shrink-0 flex-col ${sidewaysScroll} [&_.cm-content]:!px-0 [&_.cm-content]:!pb-2 [&_.cm-content]:!pt-0`}>
          {description.trim() === '' ? <p className="m-0 text-muted-foreground">No description.</p> : <MarkdownView text={description} links />}
        </section>
      )}
    </>
  );
}

export function Comments({ comments, title = 'Comments' }: { comments: WorkItemComment[]; title?: string }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="score-label m-0 uppercase text-muted-foreground">{title}</h3>
      {comments.length === 0 && <p className="m-0 text-muted-foreground">No comments.</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {comments.map((c) => (
          <li key={c.id} data-comment={c.id} className="rounded-control border border-border bg-surface-sunken p-2">
            <p className="m-0 text-[12px] text-muted-foreground">
              <span data-field="author">{c.author}</span>, <time dateTime={c.created_at}>{when(c.created_at)}</time>
            </p>
            <p className="m-0 mt-1 whitespace-pre-wrap break-words">{c.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The comment form of REQ-05; it keeps the typed text on every failure. */
function CommentForm({ itemId, onAdded, onUnsure }: { itemId: string; onAdded: (c: WorkItemComment) => void; onUnsure: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const live = useRef(true);
  const textField = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => void (live.current = false), []);
  useSendFocus(notice, sending, sendButton);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || text.trim() === '') return;
    setSending(true);
    setNotice(null);
    try {
      const comment = await postComment(itemId, text);
      if (!live.current) return;
      setText('');
      onAdded(comment);
      // The field is empty now, so the button stays disabled: the keyboard goes on in the field, unless the person has moved
      // the focus meanwhile.
      if (document.activeElement === document.body) textField.current?.focus();
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError) {
        setNotice(refusalText(err));
      } else {
        // No answer arrived: Core may or may not hold the comment, so the person sees the item as Core has it.
        setNotice('The comment may not have been sent. The item was read again; check whether the comment is there before you send it again.');
        onUnsure();
      }
    } finally {
      if (live.current) setSending(false);
    }
  };

  return (
    <form aria-label="Add a comment" onSubmit={send} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-[13px]">
        Comment
        <textarea ref={textField} value={text} onChange={(e) => setText(e.target.value)} rows={3} className="rounded-control border border-border bg-surface-sunken p-2 text-[14px]" />
      </label>
      <div className="flex items-center gap-3">
        <button ref={sendButton} type="submit" disabled={sending || text.trim() === ''} className={button}>
          Send comment
        </button>
        {notice !== null && (
          <p role="alert" className="m-0 text-[13px] text-destructive">
            {notice}
          </p>
        )}
      </div>
    </form>
  );
}

/** The item as `GET /api/work-items` gives it, for the view behind: the single read's own fields are left out (Act REQ-08, point 12). */
export function listedOf(item: WorkItemDetail): WorkItem {
  const { description, comments, decision, commentable, prdReview, approval, tokens, updated_at, storyDetail, links, history, choices, ...listed } = item;
  return listed;
}

/** `stale` is why a later read of a shown item failed; the item stays, so that text typed over it is not lost. */
type Read = { state: 'loading' } | { state: 'ok'; item: WorkItemDetail; stale?: string } | { state: 'missing' } | { state: 'failed'; message: string };

/**
 * The link that opened the modal. The work item modal shows one item at a time, and a link inside it opens the next one.
 * This opener is the work item modal's own: every other modal keeps its own (Features View REQ-12).
 */
let opener: HTMLElement | null = null;

/**
 * The work item modal (Work Item Modal REQ-01, REQ-04, REQ-05): one dialog over the current view, for the fragment's `item`.
 * The shell renders it with `key={itemId}`, so a change of item starts from nothing and a late answer for the earlier item
 * cannot reach it. It closes by its button and by Escape, never by a click outside.
 */
export function WorkItemModal({
  itemId,
  username,
  onClose,
  onAnswered,
  card: Card,
}: {
  itemId: string;
  username: string;
  onClose: () => void;
  onAnswered: () => void;
  card: ComponentType<DecisionCardProps>;
}) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [version, setVersion] = useState(0);
  // Accepted saves of the editors only (Complete and File a Work Item REQ-06): `version` also rises for comments.
  const [edits, setEdits] = useState(0);
  // Why the last Resume was refused, kept here so that it still shows when the read that follows finds the marker gone (REQ-10).
  const [resumeRefusal, setResumeRefusal] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const latest = useRef(0);
  const live = useRef(true);

  /**
   * Reads the item. With `announce`, as after a write of the acceptance panel, the view behind is told the item as the list gives it.
   * The answer says whether the read succeeded, so that a control that asked for it can say whether the values shown are Core's. A read
   * that a later read or an accepted write overtook counts as a success, as what is shown is then at least as new.
   */
  const load = useCallback(async (announce = false): Promise<boolean> => {
    const mine = ++latest.current;
    try {
      const item = await readWorkItem(itemId);
      if (!live.current || mine !== latest.current) return true;
      setRead({ state: 'ok', item });
      if (announce) announceWorkItem(listedOf(item));
      return true;
    } catch (e) {
      if (!live.current || mine !== latest.current) return true;
      if (e instanceof GateError) return false;
      if (e instanceof ApiError && e.status === 404) {
        setRead({ state: 'missing' });
        return false;
      }
      const message = refusalText(e);
      setRead((r) => (r.state === 'ok' ? { ...r, stale: message } : { state: 'failed', message }));
      return false;
    }
  }, [itemId]);

  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  // Focus moves in when the modal opens, and back to the link that opened it, if the page still has it, when it closes.
  // A browser refuses focus inside an inert view. App changes `inert` in a layout effect, so the opener is read in an earlier one and gets focus in a later, passive cleanup.
  // A link inside the modal replaces it with another item's: the view behind is then still inert, and the first opener is kept for the last close.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !dialog.current!.contains(active)) opener = active;
    dialog.current?.focus();
  }, []);
  useEffect(
    () => () => {
      if (opener?.isConnected && opener.closest('[inert]') !== null) return;
      if (opener?.isConnected) opener.focus();
      opener = null;
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // The trap above is the dialog's own, so it does not run while the focus is on the page's body: after a control left the page,
  // or was disabled while its request ran. Tab then goes to the dialog's first control, and Shift+Tab to its last one, never to
  // the page behind.
  useEffect(() => {
    const onTab = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Tab' || dialog.current === null || document.activeElement !== document.body) return;
      const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      e.preventDefault();
      const target = items.length === 0 ? dialog.current : e.shiftKey ? items[items.length - 1] : items[0];
      target.focus();
    };
    document.addEventListener('keydown', onTab);
    return () => document.removeEventListener('keydown', onTab);
  }, []);

  // Tab stays inside the dialog, as the view behind is inert while it is open.
  const trap = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || dialog.current === null) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === dialog.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      first.focus();
    }
  };

  /**
   * Shows Core's answer to an accepted write of the record's controls, and tells the view behind (Act REQ-08). `version` rises too, so
   * that the card of a closed decision reads the decision again after a change of its status, a reopen for example.
   */
  const changed = useCallback((next: WorkItemDetail) => {
    ++latest.current;
    setRead({ state: 'ok', item: next });
    setVersion((v) => v + 1);
    announceWorkItem(listedOf(next));
  }, []);

  /** An accepted save of an editor: shown and announced as any change, and the acceptance panel reads again. */
  const saved = useCallback(
    (next: WorkItemDetail) => {
      changed(next);
      setEdits((n) => n + 1);
    },
    [changed],
  );

  const item = read.state === 'ok' ? read.item : null;
  const title = read.state === 'missing' ? 'No such work item' : (item?.display_name ?? 'Work item');

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-foreground/30 p-2 sm:p-6">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="work-item-title"
        tabIndex={-1}
        onKeyDown={trap}
        className={`flex max-h-full w-full ${item !== null && item.decision !== null ? 'max-w-[960px]' : 'max-w-[760px]'} flex-col gap-4 overflow-y-auto rounded-container border border-border bg-surface p-4 outline-none [box-shadow:var(--shadow-dialog)] sm:p-5`}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id="work-item-title" className="score-title m-0 min-w-0 break-words">
            {title}
          </h2>
          <button type="button" onClick={onClose} className={`${button} shrink-0`}>
            Close
          </button>
        </div>
        {read.state === 'loading' && <p className="m-0 text-muted-foreground">Loading…</p>}
        {(read.state === 'failed' || (read.state === 'ok' && read.stale !== undefined)) && (
          <div className="flex items-center gap-3">
            <p role="alert" className="m-0 text-destructive">
              {read.state === 'failed' ? read.message : read.stale}
            </p>
            <button type="button" onClick={() => void load()} className={button}>
              Read again
            </button>
          </div>
        )}
        {item !== null && (
          <>
            <Details item={item} />
            <ItemFeature item={item} onChanged={changed} onReread={() => load(true)} />
            {parkedOf(item) !== null && (
              <ParkedPanel
                key={parkedOf(item)!.parkedAt}
                itemId={item.id}
                parked={parkedOf(item)!}
                onResumed={(resumed) => {
                  setResumeRefusal(null);
                  // The answer is the item as the list gives it, its marker cleared; the modal keeps its own fields, and the view behind is told.
                  setRead((r) => (r.state === 'ok' ? { ...r, item: { ...r.item, ...resumed, parked: null } } : r));
                  announceWorkItem({ ...resumed, parked: null });
                  // The item is read again, over what is shown, so that its history holds the Resume's row.
                  void load(true);
                }}
                onRefused={(reason) => {
                  setResumeRefusal(reason);
                  void load();
                }}
              />
            )}
            {parkedOf(item) === null && resumeRefusal !== null && (
              <p role="alert" className="m-0 text-[13px] text-destructive">
                {resumeRefusal}
              </p>
            )}
            {/* A closed decision shows the record and its controls; an open one shows neither (Act REQ-08, point 14). */}
            {item.decision !== 'open' && (
              <>
                <ItemChange item={item} onChanged={changed} onReread={() => load(true)} />
                <ItemRecord item={item} onChanged={changed} onSaved={saved} onReread={() => load(true)} />
              </>
            )}
            {item.type === 'story' && <AcceptancePanel key={item.id} itemId={item.id} status={item.status} edits={edits} onChanged={() => void load(true)} />}
            {item.type === 'release' && <ReleasePanel key={item.id} itemId={item.id} status={item.status} onChanged={() => void load(true)} />}
            {item.prdReview != null && (
              <PrdReviewPanel
                key={item.id}
                itemId={item.id}
                review={item.prdReview}
                onDone={(next) => {
                  // The answer is the review task as the single read gives it; the board behind is told, so that its card moves.
                  setRead({ state: 'ok', item: next });
                  announceWorkItem(listedOf(next));
                }}
                onRefused={() => void load(true)}
              />
            )}
            {item.approval != null && (
              <ApprovalPanel
                key={item.id}
                itemId={item.id}
                approval={item.approval}
                assignee={item.assignee_user}
                onDone={(next) => {
                  // The answer is the item as the single read gives it; the view behind is told, so that its card moves.
                  ++latest.current;
                  setRead({ state: 'ok', item: next });
                  announceWorkItem(listedOf(next));
                }}
                onReread={() => void load(true)}
              />
            )}
            {item.decision !== null && <Card item={item} username={username} version={version} onRefresh={async () => void (await load(true))} onAnswered={onAnswered} />}
            {item.decision === null && <Comments comments={item.comments} />}
            {item.commentable && (
              <CommentForm
                itemId={item.id}
                onAdded={(c) => {
                  setRead((r) => (r.state === 'ok' ? { ...r, item: { ...r.item, comments: [...r.item.comments, c] } } : r));
                  setVersion((v) => v + 1);
                }}
                onUnsure={() => void load()}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

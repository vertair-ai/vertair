import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { answerApproval, type Approval, type ApprovalAction, type WorkItemDetail } from '../platform/workItems';
import { formatRoute } from '../route';
import { useSwapFocus } from './useSwapFocus';
import { button, when } from './WorkItemModal';

/** The texts of the approval's card (Decision and Approval Types REQ-12), word for word. */
export const GONE = 'This document is no longer in the library.';
export const CHANGED =
  'The document has changed since this approval was requested. It cannot be approved. Send it back, and ask for a new approval.';
export const CLOSED = 'This item was closed without an answer. Nothing was approved.';
export const EMPTY = 'Write what is wrong.';
export const LOST = 'The approval may or may not have been answered. The item was read again.';

/** The commit as the card shows it: its first 10 characters. */
export const short = (commit: string) => commit.slice(0, 10);

const at = (iso: string | null) => (iso === null ? 'at an unknown time' : when(iso));

/** The text of the state (REQ-12's table), or null for an open approval, which has none. */
function stateText(a: Approval): string | null {
  switch (a.state) {
    case 'changed':
      return CHANGED;
    case 'approved':
      return `Approved by ${a.answeredBy ?? 'somebody'}, ${at(a.answeredAt)}. Version ${short(a.version.commit)}.`;
    case 'sent-back':
      return `Sent back by ${a.answeredBy ?? 'somebody'}, ${at(a.answeredAt)}.`;
    case 'closed':
      return CLOSED;
    default:
      return null;
  }
}

function Row({ label, field, children }: { label: string; field: string; children: ReactNode }) {
  return (
    <div data-field={field} className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[12px] font-semibold text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 break-words">{children}</dd>
    </div>
  );
}

/**
 * The approval section of the work item modal (Decision and Approval Types REQ-12): the document and its version, who asked, the
 * two texts, the state, and Approve and Send back for the assignee as Core's `mayApprove` and `maySendBack` allow. The modal keys
 * it by the item, so a read of the item after a refusal keeps the typed text. `onDone` gets the item as Core answers it after an
 * answer; `onReread` makes the modal read the item again and tell the view behind.
 */
export function ApprovalPanel({
  itemId,
  approval,
  assignee,
  onDone,
  onReread,
}: {
  itemId: string;
  approval: Approval;
  /** The item's person, named when the reader may not answer. */
  assignee: string | null;
  onDone: (item: WorkItemDetail) => void;
  onReread: () => void;
}) {
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState('');
  const [empty, setEmpty] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A ref as well as the state, so that a second press before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  // Set by a success: the focus goes to the state's text once the new state shows.
  const toState = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const said = useRef<HTMLParagraphElement>(null);
  const stated = useRef<HTMLParagraphElement>(null);
  const heading = useId();
  const emptyId = useId();
  useEffect(() => () => void (live.current = false), []);
  // The form takes the first Send back's place: the focus goes to its field, and back to that Send back when it closes.
  useSwapFocus(writing, field, backButton);
  // A refusal or a lost answer moves the focus to its sentence, once the buttons are enabled again.
  useEffect(() => {
    if (notice !== null && !sending) said.current?.focus();
  }, [notice, sending]);
  useEffect(() => {
    if (!toState.current || sending) return;
    toState.current = false;
    stated.current?.focus();
  }, [approval, sending]);

  const act = async (body: ApprovalAction) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const item = await answerApproval(itemId, body);
      if (!live.current) return;
      setWriting(false);
      setText('');
      setEmpty(false);
      toState.current = true;
      onDone(item);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // The written text stays on every failure.
      if (err instanceof ApiError) {
        setNotice(refusalText(err));
        // A 409 can mean that the document changed or the approval closed: the item is read again, so a changed document loses Approve.
        if (err.status === 409) onReread();
      } else {
        setNotice(LOST);
        onReread();
      }
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (busy.current) return;
    if (text.trim() === '') {
      setEmpty(true);
      field.current?.focus();
      return;
    }
    setEmpty(false);
    void act({ action: 'send-back', text });
  };

  const said_ = stateText(approval);
  const unanswered = approval.state === 'open' || approval.state === 'changed';
  const mayAnswer = approval.mayApprove || approval.maySendBack;
  const doc = approval.document;
  return (
    <section aria-labelledby={heading} data-approval={approval.state} className="flex min-w-0 flex-col gap-2 rounded-control border border-border p-3 text-[13px]">
      <h3 id={heading} className="m-0 text-[14px] font-semibold">
        Approval
      </h3>
      <dl className="m-0 flex min-w-0 flex-col gap-2">
        <Row label="Document" field="document">
          {approval.documentExists ? (
            // A plain link, so the document view opens with one history entry and Back returns to this item.
            <a href={formatRoute({ view: 'documents', ref: doc.id })} className="break-all text-primary">
              {doc.path}
            </a>
          ) : (
            <>
              <span data-field="path" className="break-all">
                {doc.path}
              </span>{' '}
              <span data-field="gone" className="text-muted-foreground">
                {GONE}
              </span>
            </>
          )}
        </Row>
        <Row label="Version" field="version">
          <code title={approval.version.commit}>{short(approval.version.commit)}</code>
        </Row>
        <p data-field="requested" className="m-0 break-words text-muted-foreground">
          Asked by <span data-field="requested-by">{approval.requestedBy}</span>, <time dateTime={approval.requestedAt}>{when(approval.requestedAt)}</time>
        </p>
        <Row label="This approval allows" field="allows">
          <span className="whitespace-pre-wrap">{approval.allows}</span>
        </Row>
        <Row label="This approval does not allow" field="does-not-allow">
          <span className="whitespace-pre-wrap">{approval.doesNotAllow}</span>
        </Row>
      </dl>
      {said_ !== null && (
        <p
          ref={stated}
          tabIndex={-1}
          data-field="state"
          className="m-0 whitespace-pre-wrap break-words rounded-control border border-border bg-surface-sunken p-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {said_}
        </p>
      )}
      {approval.state === 'sent-back' && approval.sentence !== null && (
        <p data-field="sentence" className="m-0 whitespace-pre-wrap break-words">
          {approval.sentence}
        </p>
      )}
      {unanswered && !mayAnswer && (
        <p data-field="only" className="m-0 break-words text-muted-foreground">
          Only {assignee ?? 'its assignee'} can answer this approval.
        </p>
      )}
      {(approval.mayApprove || (approval.maySendBack && !writing)) && (
        <div className="flex flex-wrap items-center gap-2">
          {approval.mayApprove && (
            <button type="button" disabled={sending} onClick={() => void act({ action: 'approve' })} className={button}>
              Approve
            </button>
          )}
          {approval.maySendBack && !writing && (
            <button ref={backButton} type="button" disabled={sending} onClick={() => setWriting(true)} aria-expanded={false} className={button}>
              Send back
            </button>
          )}
        </div>
      )}
      {/* An open form stays after a refusal even when the approval can no longer be sent back, so the written text is not lost. */}
      {writing && (approval.maySendBack || text !== '') && (
        <form aria-label="Send the approval back" onSubmit={send} noValidate className="flex min-w-0 flex-col gap-2">
          <label className="flex flex-col gap-1">
            What is wrong?
            <textarea
              ref={field}
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={4}
              aria-invalid={empty}
              aria-describedby={empty ? emptyId : undefined}
              className="min-w-0 rounded-control border border-border bg-surface-sunken p-2 text-[14px]"
            />
          </label>
          {empty && (
            <p id={emptyId} role="alert" className="m-0 text-destructive">
              {EMPTY}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={sending || !approval.maySendBack} className={button}>
              Send back
            </button>
            <button
              type="button"
              disabled={sending}
              onClick={() => {
                setWriting(false);
                setEmpty(false);
              }}
              className={button}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {notice !== null && (
        <p ref={said} tabIndex={-1} role="alert" className="m-0 whitespace-pre-wrap break-words text-destructive outline-none">
          {notice}
        </p>
      )}
    </section>
  );
}

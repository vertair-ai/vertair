import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { reviewWorkItem, type PrdReview, type ReshapeReview, type ReviewAction, type WorkItemDetail } from '../platform/workItems';
import { formatRoute, itemHref } from '../route';
import { useSendFocus } from './useSendFocus';
import { useSwapFocus } from './useSwapFocus';
import { button, when } from './WorkItemModal';

/** The four things the panel can say of a draft (New PRD REQ-05), chosen by the drafting task's baseline status. */
export type DraftState = 'ready' | 'question' | 'stopped' | 'working';

export function draftState(status: string): DraftState {
  if (status === 'done') return 'ready';
  if (status === 'needs-clarification') return 'question';
  if (status === 'failed' || status === 'cancelled') return 'stopped';
  return 'working';
}

export const HEADINGS: Record<DraftState, string> = {
  ready: 'The draft is ready to review',
  question: 'The agent needs an answer',
  stopped: 'The draft stopped',
  working: 'The agent is working on the draft',
};

/** The confirmation of an acceptance (Reshape Features REQ-07), word for word. */
export const ACCEPT_CONFIRMATION =
  "The old specifications are marked as replaced, and the PRD's capability rows name the new ones. This does not approve the new specification.";

/** What a left-out requirement says when its row names no passage of the PRD (Reshape Features REQ-06). */
export const NO_PASSAGE = 'No PRD passage';

export const UNNUMBERED = 'This specification has no numbered requirements, so Core did not compare it.';

/** A plain link to a document, so the document view opens with one history entry and Back returns to this task. */
function DocumentLink({ id, children }: { id: string; children: string }) {
  return (
    <a href={formatRoute({ view: 'documents', ref: id })} className="break-words text-primary">
      {children}
    </a>
  );
}

function Documents({ documents, label = 'Documents' }: { documents: PrdReview['documents']; label?: string }) {
  if (documents.length === 0) return <p className="m-0 text-[13px] text-muted-foreground">No document yet.</p>;
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
      {documents.map((d) => (
        <li key={d.id} data-document={d.id} className="break-words">
          {/* A plain link, so the document view opens with one history entry and Back returns to this task. */}
          <a href={formatRoute({ view: 'documents', ref: d.id })} className="text-primary">
            {d.title}
          </a>{' '}
          <span data-field="path" className="break-all text-muted-foreground">
            {d.path}
          </span>
          {d.status !== null && (
            <>
              {' '}
              <span data-field="status" className="text-muted-foreground">
                ({d.status})
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What a feature draft's review shows of its request (Reshape Features REQ-07): what is asked, the features, the old
 * specifications Core did not compare, the requirements the draft leaves out, and the first refusal of an acceptance. */
function Reshape({ reshape }: { reshape: ReshapeReview }) {
  return (
    <div data-reshape={reshape.action} className="flex min-w-0 flex-col gap-2 text-[13px]">
      <p data-field="reshape-action" className="m-0">
        {reshape.action === 'merge' ? 'Asked: a merge of these features into one.' : 'Asked: a split of this feature.'}
      </p>
      <ul aria-label="Features" className="m-0 flex list-none flex-col gap-1 p-0">
        {reshape.features.map((f) => (
          <li key={f.key} data-feature={f.key} className="break-words">
            {f.document === null ? (
              <>
                <span data-field="name">{f.name}</span> <span className="text-muted-foreground">(no document)</span>
              </>
            ) : (
              <>
                <DocumentLink id={f.document.id}>{f.name}</DocumentLink>{' '}
                <span data-field="path" className="break-all text-muted-foreground">
                  {f.document.path}
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
      {reshape.unnumbered.length > 0 && (
        <ul aria-label="Specifications not compared" className="m-0 flex list-none flex-col gap-1 p-0">
          {reshape.unnumbered.map((u) => (
            <li key={u.path} data-unnumbered={u.path} className="break-words">
              {u.id === null ? (
                <span data-field="path" className="break-all">
                  {u.path}
                </span>
              ) : (
                <a href={formatRoute({ view: 'documents', ref: u.id })} data-field="path" className="break-all text-primary">
                  {u.path}
                </a>
              )}
              : <span className="text-muted-foreground">{UNNUMBERED}</span>
            </li>
          ))}
        </ul>
      )}
      {reshape.leftOut.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="m-0 text-[13px] font-semibold">Requirements left out</h4>
          <ul aria-label="Requirements left out" className="m-0 flex list-none flex-col gap-2 p-0">
            {reshape.leftOut.map((l, i) => (
              <li key={`${i} ${l.specification} ${l.requirement}`} data-left-out={l.requirement} className="flex min-w-0 flex-col gap-1 break-words">
                <span>
                  <span data-field="requirement" className="font-semibold">
                    {l.requirement}
                  </span>{' '}
                  of{' '}
                  <span data-field="specification" className="break-all">
                    {l.specification}
                  </span>
                </span>
                <span data-field="reason" className="whitespace-pre-wrap">
                  {l.reason}
                </span>
                {l.passage === null ? (
                  <span data-field="no-passage" className="text-muted-foreground">
                    {NO_PASSAGE}
                  </span>
                ) : (
                  <blockquote data-field="passage" className="m-0 whitespace-pre-wrap break-words rounded-control border border-border bg-surface-sunken p-2">
                    {l.passage}
                  </blockquote>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {reshape.problem !== null && (
        <p data-field="problem" className="m-0 whitespace-pre-wrap break-words text-caution">
          {reshape.problem}
        </p>
      )}
    </div>
  );
}

function LastComment({ comment }: { comment: PrdReview['lastComment'] }) {
  if (comment === null) return <p className="m-0 text-[13px] text-muted-foreground">The agent left no comment.</p>;
  return (
    <figure data-field="last-comment" className="m-0 rounded-control border border-border bg-surface-sunken p-2">
      <figcaption className="text-[12px] text-muted-foreground">
        <span data-field="author">{comment.author}</span>, <time dateTime={comment.createdAt}>{when(comment.createdAt)}</time>
      </figcaption>
      <p className="m-0 mt-1 whitespace-pre-wrap break-words">{comment.body}</p>
    </figure>
  );
}

/**
 * The review section of the work item modal (New PRD REQ-05, REQ-06), for a review task: what the draft is, and Finish review
 * and Send back, offered only when Core's `mayAct` is true. For a feature draft (Reshape Features REQ-07, `reshape` set) it shows
 * the request, offers Accept while `mayAccept` is true, with a confirmation, and Close without accepting in Finish review's place. The modal keys it by the item, so a read of the item after a
 * refusal keeps the typed text. `onDone` gets the review task as Core answers it after an action; `onRefused` makes the
 * modal read the item again.
 */
export function PrdReviewPanel({
  itemId,
  review,
  onDone,
  onRefused,
}: {
  itemId: string;
  review: PrdReview;
  onDone: (item: WorkItemDetail) => void;
  onRefused: () => void;
}) {
  const state = draftState(review.draftingTask.status);
  const reshape = review.reshape ?? null;
  const [writing, setWriting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A ref as well as the state, so that a second click before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  const field = useRef<HTMLTextAreaElement>(null);
  const acceptButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  // The button whose request ran last: a browser takes the focus from it while it is disabled.
  const sentFrom = useRef<HTMLButtonElement | null>(null);
  const said = useRef<HTMLParagraphElement>(null);
  const heading = useId();
  useEffect(() => () => void (live.current = false), []);
  useEffect(() => {
    if (writing) field.current?.focus();
  }, [writing]);
  // The confirmation takes Accept's place: the focus goes to its Cancel, and back to Accept when it closes.
  useSwapFocus(asking, keepButton, acceptButton);
  useSendFocus(notice, sending, sentFrom);
  // When the button that sent is gone, as after a read that withdrew it, the focus goes to the refusal's sentence.
  useEffect(() => {
    if (notice !== null && !sending && document.activeElement === document.body) said.current?.focus();
  }, [notice, sending, review]);

  const act = async (body: ReviewAction) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const item = await reviewWorkItem(itemId, body);
      if (!live.current) return;
      setWriting(false);
      setAsking(false);
      setText('');
      onDone(item);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      setAsking(false);
      // The text stays on every failure; the item is read again, so the panel shows the review as Core has it now.
      setNotice(err instanceof ApiError ? refusalText(err) : 'The review may or may not have changed. The item was read again.');
      onRefused();
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === '' || !review.mayAct) return;
    sentFrom.current = e.currentTarget instanceof HTMLFormElement ? e.currentTarget.querySelector('button[type="submit"]') : null;
    void act({ action: 'send-back', text });
  };

  const openForm = () => {
    // The first refusal of an acceptance stands in the field at the start; a text already typed stays.
    if (text === '' && reshape !== null && reshape.problem !== null) setText(reshape.problem);
    setWriting(true);
  };

  const offer = review.mayAct && state !== 'working';
  return (
    <section aria-labelledby={heading} data-draft={state} className="flex min-w-0 flex-col gap-2 rounded-control border border-border p-3">
      <h3 id={heading} className="m-0 text-[14px] font-semibold">
        {HEADINGS[state]}
      </h3>
      <p className="m-0 text-[13px] text-muted-foreground">
        Drafting task:{' '}
        <a href={itemHref(review.draftingTask.id)} className="text-primary">
          {review.draftingTask.name}
        </a>{' '}
        <span data-field="drafting-status">({review.draftingTask.status})</span>
      </p>
      {/* A finished draft with no document linked shows the comment too, so the person can see why and send it back. */}
      {(state === 'question' || state === 'stopped' || (state === 'ready' && review.documents.length === 0)) && (
        <LastComment comment={review.lastComment} />
      )}
      {reshape !== null && <Reshape reshape={reshape} />}
      {state !== 'working' && <Documents documents={review.documents} label={reshape === null ? 'Documents' : 'New documents'} />}
      {reshape !== null && reshape.mayAccept && !asking && (
        <div className="flex flex-wrap items-center gap-2">
          <button ref={acceptButton} type="button" disabled={sending} onClick={() => setAsking(true)} className={button}>
            Accept
          </button>
        </div>
      )}
      {reshape !== null && asking && (
        <div role="group" aria-label="Accept the feature draft" className="flex min-w-0 flex-col gap-2 rounded-control border border-caution p-2">
          <p data-field="confirmation" className="m-0 break-words text-[13px]">
            {ACCEPT_CONFIRMATION}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={sending || !reshape.mayAccept}
              onClick={(e) => {
                sentFrom.current = e.currentTarget;
                void act({ action: 'accept' });
              }}
              className={button}
            >
              Accept
            </button>
            <button ref={keepButton} type="button" disabled={sending} onClick={() => setAsking(false)} className={button}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {offer && (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={sending}
              onClick={(e) => {
                sentFrom.current = e.currentTarget;
                void act({ action: 'finish' });
              }}
              className={button}
            >
              {reshape === null ? 'Finish review' : 'Close without accepting'}
            </button>
            {!writing && (
              <button type="button" disabled={sending} onClick={openForm} aria-expanded={false} className={button}>
                Send back
              </button>
            )}
          </div>
          <p className="m-0 text-[12px] text-muted-foreground">
            {reshape !== null
              ? 'Closing without accepting changes no document. The draft stays in the library as a document without a type.'
              : state === 'ready'
                ? "Finishing the review does not change the document's status."
                : "Finishing the review gives the request up. The document's status does not change."}
          </p>
        </div>
      )}
      {/* An open form stays after a refusal even when the review can no longer be acted on, so the typed text is not lost. */}
      {writing && (offer || text !== '') && (
        <form aria-label="Send the draft back" onSubmit={send} className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-[13px]">
            {state === 'ready' ? 'What should change?' : 'Your answer'}
            <textarea ref={field} value={text} onChange={(e) => setText(e.target.value)} rows={4} className="rounded-control border border-border bg-surface-sunken p-2 text-[14px]" />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={sending || text.trim() === '' || !review.mayAct} className={button}>
              Send to the agent
            </button>
            <button type="button" disabled={sending} onClick={() => setWriting(false)} className={button}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {notice !== null && (
        <p ref={said} tabIndex={-1} role="alert" className="m-0 whitespace-pre-wrap break-words text-[13px] text-destructive">
          {notice}
        </p>
      )}
    </section>
  );
}

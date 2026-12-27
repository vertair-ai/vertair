import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { reviewWorkItem, type PrdReview, type ReviewAction, type WorkItemDetail } from '../platform/workItems';
import { formatRoute, itemHref } from '../route';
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

function Documents({ documents }: { documents: PrdReview['documents'] }) {
  if (documents.length === 0) return <p className="m-0 text-[13px] text-muted-foreground">No document yet.</p>;
  return (
    <ul aria-label="Documents" className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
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
 * and Send back, offered only when Core's `mayAct` is true. The modal keys it by the item, so a read of the item after a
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
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A ref as well as the state, so that a second click before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  const field = useRef<HTMLTextAreaElement>(null);
  const heading = useId();
  useEffect(() => () => void (live.current = false), []);
  useEffect(() => {
    if (writing) field.current?.focus();
  }, [writing]);

  const act = async (body: ReviewAction) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const item = await reviewWorkItem(itemId, body);
      if (!live.current) return;
      setWriting(false);
      setText('');
      onDone(item);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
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
    void act({ action: 'send-back', text });
  };

  const offer = review.mayAct && state !== 'working';
  return (
    <section aria-labelledby={heading} data-draft={state} className="flex flex-col gap-2 rounded-control border border-border p-3">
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
      {state !== 'working' && <Documents documents={review.documents} />}
      {offer && (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={sending} onClick={() => void act({ action: 'finish' })} className={button}>
              Finish review
            </button>
            {!writing && (
              <button type="button" disabled={sending} onClick={() => setWriting(true)} aria-expanded={false} className={button}>
                Send back
              </button>
            )}
          </div>
          <p className="m-0 text-[12px] text-muted-foreground">
            {state === 'ready'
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
        <p role="alert" className="m-0 whitespace-pre-wrap text-[13px] text-destructive">
          {notice}
        </p>
      )}
    </section>
  );
}

import { useEffect, useRef, useState } from 'react';
import { button } from '../../components/WorkItemModal';
import { ApiError, GateError } from '../../platform/api';
import { markDecisionDone, type Decision } from '../../platform/decisions';
import { refusalText } from '../../platform/library';
import { useSendFocus } from '../../components/useSendFocus';
import { namedOption, ownAnswer, readOptions, withoutMarkers, type Option } from './optionsTable';

const NO_REPLY = 'No reply arrived, so the decision may not have been closed. Refresh to see what Core holds now.';

/**
 * Whether `username` may close `decision` with "Mark done" (REQ-06 of the affects brief): the person is its User
 * Assignee, it is open, it did not go back to the asker (Decision Status REQ-09), and it has a record, or an answer that a later decision re-presents, or an own answer, or an
 * answer that names an option other than Need more info. The answer is read as the card reads it (Decision Card
 * REQ-07), so an answer that names Need more info or no option gives no control. The card and the list both ask this.
 * `options` saves a second read of the table where the caller already has it.
 */
export function canMarkDone(decision: Decision, username: string, closed: boolean, options?: Option[] | null): boolean {
  if (decision.outcome === 'with-the-asker') return false;
  if (closed || decision.assignee_user !== username) return false;
  if (decision.record !== null) return true;
  const { answer } = decision;
  if (answer === null) return false;
  if (decision.rePresentedBy !== null) return true;
  if (ownAnswer(answer.body) !== null) return true;
  const named = namedOption(answer.body, options === undefined ? readOptions(withoutMarkers(decision.description ?? '')) : options);
  return named !== null && !named.option.needMoreInfo;
}

/**
 * The "Mark done" control. It shows only when `canMarkDone` says so, is disabled while the write runs, and shows Core's
 * refusal beside it. There is no confirmation step. After a close it hands the decision as Core then reads it to
 * `onDone`, which reads again what depends on it.
 */
export function MarkDone({
  decision,
  username,
  closed,
  options,
  onDone,
}: {
  decision: Decision;
  username: string;
  closed: boolean;
  options?: Option[] | null;
  onDone: (next: Decision) => void | Promise<void>;
}) {
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const doneButton = useRef<HTMLButtonElement>(null);
  useSendFocus(refusal, sending, doneButton);

  if (!canMarkDone(decision, username, closed, options)) return null;

  const close = async () => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setRefusal(null);
    try {
      const next = await markDecisionDone(decision.id);
      await onDone(next);
    } catch (e) {
      if (live.current && !(e instanceof GateError)) setRefusal(e instanceof ApiError ? refusalText(e) : NO_REPLY);
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  return (
    <div data-slot="mark-done" className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button ref={doneButton} type="button" onClick={() => void close()} disabled={sending} className={button}>
        Mark done
      </button>
      {refusal !== null && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {refusal}
        </p>
      )}
    </div>
  );
}

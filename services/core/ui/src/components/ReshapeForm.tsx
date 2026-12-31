import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useSendFocus } from './useSendFocus';
import { ApiError, GateError } from '../platform/api';
import { requestReshape } from '../platform/features';
import { refusalText } from '../platform/library';
import { newRequestId } from '../platform/prdRequests';
import { button } from './WorkItemModal';

/** What the form shows after Core accepted a request (Reshape Features REQ-16). */
export const DRAFTING_TEXT = 'The agent is drafting. You get a review task when it stops.';

/** What the form says when no answer arrived. The id is kept, so a second send cannot make a second request. */
export const RESHAPE_LOST =
  'No answer arrived, so the request may or may not have been made. Send it again: the same request is sent, and it does not make a second one.';

/** The label of the one text field (REQ-16). */
export const TEXT_LABEL = 'What should the merged feature achieve?';

export const SUBMIT_LABEL = 'Request the merge';
const FORM_LABEL = 'Merge features';

const field = 'w-full min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1';
const link = 'text-primary underline';

type Notice = { kind: 'refused'; message: string; draftingTask: string | null } | { kind: 'lost' };

/**
 * The form of a merge (Reshape Features REQ-16): it names the chosen features and has the one text field, which is optional.
 * The request's id is chosen when the form opens and kept while it is open, so a second
 * press while a request runs sends nothing, and a send after a lost answer repeats the same request. A refusal keeps the
 * text and shows Core's sentence, with a link to the other drafting task when Core names one. After success it shows the
 * sentence of REQ-16 with a link to the drafting task; `taskLink` gives the address that opens a task in the work item modal.
 */
export function ReshapeForm({
  project,
  features,
  taskLink,
  onCancel,
  onDone,
}: {
  project: string;
  features: { key: string; name: string }[];
  taskLink: (id: string) => string;
  /** Leaves the form before a request was accepted. */
  onCancel: () => void;
  /** Leaves the form after Core accepted the request. */
  onDone: () => void;
}) {
  // Chosen once, when the form opens; never changed while it is open.
  const [id] = useState(newRequestId);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [task, setTask] = useState<string | null>(null);
  // A ref as well as the state, so that a second submit before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  const textField = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLParagraphElement>(null);
  const ids = useId();
  useEffect(() => {
    live.current = true;
    // The keyboard goes on in the form's one field.
    textField.current?.focus();
    return () => void (live.current = false);
  }, []);
  useEffect(() => {
    if (task !== null) done.current?.focus();
  }, [task]);
  useSendFocus(notice, sending, sendButton);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy.current || task !== null) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const answer = await requestReshape({ id, project, action: 'merge', features: features.map((f) => f.key), text });
      if (!live.current) return;
      setTask(answer.draftingTask);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // A refusal shows Core's own words; the choice and the text stay either way.
      if (err instanceof ApiError) {
        const other = err.body.draftingTask;
        setNotice({ kind: 'refused', message: refusalText(err), draftingTask: typeof other === 'string' ? other : null });
      } else setNotice({ kind: 'lost' });
    } finally {
      if (live.current) {
        busy.current = false;
        setSending(false);
      }
    }
  };

  return (
    <form
      aria-label={FORM_LABEL}
      onSubmit={(e) => void submit(e)}
      className="flex min-w-0 flex-col gap-3 rounded-control border border-border bg-surface p-3"
    >
      <div className="min-w-0">
        <p className="m-0 mb-1">Merge these features into one:</p>
        <ul aria-label="Chosen features" className="m-0 flex list-disc flex-col gap-0.5 pl-5">
          {features.map((f) => (
            <li key={f.key} data-chosen={f.key} className="min-w-0 break-words">
              {f.name}
            </li>
          ))}
        </ul>
      </div>
      {task === null ? (
        <>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${ids}-text`}>
              {TEXT_LABEL}
              <span className="text-muted-foreground"> (optional)</span>
            </label>
            <textarea
              id={`${ids}-text`}
              ref={textField}
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={5}
              className={field}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button ref={sendButton} type="submit" disabled={sending} className={button}>
              {SUBMIT_LABEL}
            </button>
            <button type="button" onClick={onCancel} className={button}>
              Cancel
            </button>
          </div>
          {notice !== null && (
            <p role="alert" data-field="notice" className="m-0 break-words text-[13px] text-destructive">
              {notice.kind === 'lost' ? RESHAPE_LOST : notice.message}
              {notice.kind === 'refused' && notice.draftingTask !== null && (
                <>
                  {' '}
                  <a href={taskLink(notice.draftingTask)} data-field="other-task" className={link}>
                    Open the drafting task
                  </a>
                </>
              )}
            </p>
          )}
        </>
      ) : (
        <>
          <p ref={done} role="status" tabIndex={-1} data-field="drafting" className="m-0 break-words outline-none">
            {DRAFTING_TEXT}{' '}
            <a href={taskLink(task)} data-field="drafting-task" className={link}>
              Open the drafting task
            </a>
          </p>
          <div>
            <button type="button" onClick={onDone} className={button}>
              Close
            </button>
          </div>
        </>
      )}
    </form>
  );
}

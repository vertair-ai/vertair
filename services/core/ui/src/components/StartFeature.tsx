import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { startFeature, type FeatureBrief, type FeatureRef, type FeatureStart, type FeatureState } from '../platform/features';
import { refusalText } from '../platform/library';
import { announceWorkItem, readWorkItem } from '../platform/workItems';
import { useSendFocus } from './useSendFocus';
import { button, listedOf } from './WorkItemModal';

/** The button that opens the confirmation (Reshape Features REQ-16). */
export const START_LABEL = 'Start this feature';

/** The first sentence of the confirmation (REQ-16). */
export const TOKENS_TEXT = 'Agents will start and use tokens.';

/** What the feature modal shows after Core accepted a start. */
export const REQUESTED_TEXT = 'The stories are requested.';

/** The text of each link to the story-writing task. */
export const TASK_LINK_TEXT = 'Open the story-writing task';

/** What the confirmation says when no answer arrived. The brief is kept, so a second send cannot make a second start. */
export const START_LOST =
  'No answer arrived, so the start may or may not have been made. Press "Start" again: the same start is sent, and it does not make a second one.';

const link = 'text-primary underline';

/** What the person saw when the confirmation opened; it is what the confirmation shows and sends, whatever `start` becomes. */
type Shown = { brief: FeatureBrief; approval: string | null; covers: FeatureRef[] };

type Notice = { kind: 'refused'; message: string } | { kind: 'lost' };

/**
 * The start of a feature in the feature modal (Reshape Features REQ-16). With `start.offered` it shows "Start this feature",
 * which opens a confirmation in place. Otherwise a planned feature shows `start.missing` with its briefs and its task, and a
 * feature in progress only the link to its task. The confirmation keeps what it showed when it opened and sends that brief.
 * The feature modal mounts it again for another feature, so a confirmation never shows in, or starts, another feature.
 * `onReadAgain` reads the feature again when the read of the new task fails.
 */
export function StartFeature({
  featureKey,
  state,
  start,
  itemLink,
  docLink,
  onReadAgain,
}: {
  featureKey: string;
  state: FeatureState | null;
  start: FeatureStart;
  itemLink: (id: string) => string;
  docLink: (id: string) => string;
  onReadAgain: () => void;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [task, setTask] = useState<string | null>(null);
  // A ref as well as the state, so that a second press before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  const openButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLParagraphElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Where the focus goes after the next render: the confirmation when it opens, "Start this feature" after "Cancel".
  const focusNext = useRef<'confirmation' | 'open' | null>(null);
  const ids = useId();

  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    if (next === 'confirmation') confirmation.current?.focus();
    else if (next === 'open') {
      // The button is gone when the feature is no longer offered; the focus then stays in the feature modal.
      if (openButton.current !== null) openButton.current.focus();
      else root.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
    }
  });
  useEffect(() => {
    if (task !== null) done.current?.focus();
  }, [task]);
  useSendFocus(notice, sending, sendButton);

  const open = () => {
    if (start.brief === null) return;
    setShown({ brief: start.brief, approval: start.approval, covers: start.covers });
    setNotice(null);
    focusNext.current = 'confirmation';
  };
  const cancel = () => {
    if (busy.current) return;
    setShown(null);
    setNotice(null);
    focusNext.current = 'open';
  };
  const send = async () => {
    if (busy.current || task !== null || shown === null) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    let made: string;
    try {
      made = (await startFeature(featureKey, shown.brief.id)).task;
    } catch (err) {
      if (live.current && !(err instanceof GateError)) setNotice(err instanceof ApiError ? { kind: 'refused', message: refusalText(err) } : { kind: 'lost' });
      return;
    } finally {
      if (live.current) {
        busy.current = false;
        setSending(false);
      }
    }
    if (!live.current) return;
    setTask(made);
    // The announcement reads the Features view and the feature modal again; without it, the modal reads its feature again.
    try {
      const item = await readWorkItem(made);
      if (live.current) announceWorkItem(listedOf(item));
    } catch {
      if (live.current) onReadAgain();
    }
  };

  const taskLink = (id: string) => (
    <a href={itemLink(id)} data-field="start-task" className={link}>
      {TASK_LINK_TEXT}
    </a>
  );

  let content;
  if (task !== null) {
    content = (
      <p ref={done} role="status" tabIndex={-1} data-field="start-done" className="m-0 min-w-0 break-words outline-none">
        {REQUESTED_TEXT} {taskLink(task)}
      </p>
    );
  } else if (shown !== null) {
    content = (
      <div
        ref={confirmation}
        role="group"
        aria-labelledby={`${ids}-tokens`}
        tabIndex={-1}
        data-field="start-confirmation"
        className="flex min-w-0 flex-col gap-2 rounded-control border border-border bg-surface p-3 outline-none"
      >
        <p id={`${ids}-tokens`} className="m-0 font-semibold">
          {TOKENS_TEXT}
        </p>
        <p className="m-0 min-w-0 break-words">
          Build brief:{' '}
          <a href={docLink(shown.brief.id)} data-field="start-brief" className={link}>
            {shown.brief.name}
          </a>
        </p>
        {shown.approval !== null && (
          <blockquote data-field="start-approval" className="m-0 min-w-0 whitespace-pre-wrap break-words border-l-2 border-border pl-2">
            {shown.approval}
          </blockquote>
        )}
        {shown.covers.length > 0 && (
          <div className="min-w-0">
            <p className="m-0 mb-1">The brief covers:</p>
            <ul aria-label="Covered features" className="m-0 flex list-disc flex-col gap-0.5 pl-5">
              {shown.covers.map((f) => (
                <li key={f.key} data-covered={f.key} className="min-w-0 break-words">
                  {f.name}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button ref={sendButton} type="button" disabled={sending} onClick={() => void send()} className={button}>
            Start
          </button>
          <button type="button" disabled={sending} onClick={cancel} className={button}>
            Cancel
          </button>
        </div>
        {notice !== null && (
          <p role="alert" data-field="start-notice" className="m-0 min-w-0 break-words text-[13px] text-destructive">
            {notice.kind === 'lost' ? START_LOST : notice.message}
          </p>
        )}
      </div>
    );
  } else if (start.offered) {
    content = (
      <button ref={openButton} type="button" onClick={open} className={button}>
        {START_LABEL}
      </button>
    );
  } else if (state === 'planned') {
    content = (
      <div className="flex min-w-0 flex-col gap-1">
        {start.missing !== null && (
          <p data-field="start-missing" className="m-0 min-w-0 break-words">
            {start.missing}
          </p>
        )}
        {start.links.length > 0 && (
          <ul aria-label="Build briefs" className="m-0 flex list-none flex-col gap-0.5 p-0">
            {start.links.map((b) => (
              <li key={b.id} data-brief={b.id} className="min-w-0 break-words">
                <a href={docLink(b.id)} className={link}>
                  {b.name}
                </a>
              </li>
            ))}
          </ul>
        )}
        {start.task !== null && <p className="m-0">{taskLink(start.task)}</p>}
      </div>
    );
  } else if (state === 'in-progress' && start.task !== null) {
    content = <p className="m-0">{taskLink(start.task)}</p>;
  } else return null;

  return (
    <div ref={root} data-field="start" className="min-w-0">
      {content}
    </div>
  );
}

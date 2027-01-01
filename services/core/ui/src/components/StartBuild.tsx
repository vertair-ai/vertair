import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { readBuildStart, startBuild, type BuildStart, type CoveredFeature } from '../platform/buildBriefs';
import type { FeatureState } from '../platform/features';
import { refusalText } from '../platform/library';
import { announceWorkItem, readWorkItem } from '../platform/workItems';
import { useSendFocus } from './useSendFocus';
import { useSwapFocus } from './useSwapFocus';
import { button, listedOf } from './WorkItemModal';

/** The button that opens the confirmation (Reshape Features REQ-16). */
export const START_LABEL = 'Start this build';

/** The first sentence of the confirmation (REQ-16). */
export const TOKENS_TEXT = 'Agents will start and use tokens.';

/** What the page of the brief shows after Core accepted a start. */
export const REQUESTED_TEXT = 'The stories are requested.';

/** The text of each link to the story-writing task. */
export const TASK_LINK_TEXT = 'Open the story-writing task';

/** What the confirmation says when no answer arrived. The list is kept, so a second send cannot make a second start. */
export const START_LOST =
  'No answer arrived, so the start may or may not have been made. Press "Start" again: the same start is sent, and it does not make a second one.';

/** What shows for a covered feature without a state, or without a status (REQ-16). */
export const NO_STATE = 'No state';
export const NO_STATUS = 'No status';

const STATE_WORDS: Record<FeatureState, string> = { planned: 'Planned', 'in-progress': 'In progress', delivered: 'Delivered' };

const link = 'text-primary underline';

/** What the person saw when the confirmation opened; it is what the confirmation shows and sends, whatever the next read gives. */
type Shown = { approval: string | null; covers: CoveredFeature[] };

type Read = { kind: 'none' } | { kind: 'read'; start: BuildStart } | { kind: 'failed'; message: string };

/**
 * The start of a build on the page of its build brief (Reshape Features REQ-16). It reads `GET /api/build-briefs/<id>/start`
 * when it mounts, at each new value of `reads`, and after a start or a refusal; an answer of an earlier read is ignored. A
 * refusal stays over the read that it causes, until a new value of `reads`, and never shows beside the same `missing`. It
 * lists the covered features, then "Start this build" or `missing` with the link to the task. "Start this build" opens a
 * confirmation in place, which keeps what it showed when it opened, whatever a read gives meanwhile, and sends those keys.
 * The document view mounts it again for another brief, so a confirmation never shows for, or starts, another brief.
 */
export function StartBuild({
  briefId,
  reads,
  itemLink,
  featureLink,
}: {
  briefId: string;
  /** Each new value reads the start again: the view became active again, a status was set, a merge ran. */
  reads: number;
  itemLink: (id: string) => string;
  featureLink: (key: string) => string;
}) {
  const [read, setRead] = useState<Read>({ kind: 'none' });
  const [shown, setShown] = useState<Shown | null>(null);
  const [sending, setSending] = useState(false);
  const [lost, setLost] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [task, setTask] = useState<string | null>(null);
  // A ref as well as the state, so that a second press before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  // The number of the last read; an answer of any other read is ignored.
  const lastRead = useRef(0);
  const openButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const refused = useRef<HTMLParagraphElement>(null);
  const missing = useRef<HTMLParagraphElement>(null);
  const done = useRef<HTMLParagraphElement>(null);
  // Where the focus goes after the next render: the confirmation when it opens, "Start this build" after "Cancel" or a refusal.
  const focusNext = useRef<'confirmation' | 'open' | null>(null);
  const ids = useId();

  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);

  const readAgain = useCallback(async () => {
    const number = ++lastRead.current;
    let next: Read;
    try {
      next = { kind: 'read', start: await readBuildStart(briefId) };
    } catch (err) {
      if (err instanceof GateError) return;
      next = { kind: 'failed', message: refusalText(err) };
    }
    if (live.current && number === lastRead.current) setRead(next);
  }, [briefId]);

  useEffect(() => {
    setRefusal(null);
    void readAgain();
  }, [readAgain, reads]);

  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    if (next === 'confirmation') confirmation.current?.focus();
    // After a refusal the focus goes to Core's sentence, which stands just before the button.
    else if (next === 'open') (refused.current ?? openButton.current)?.focus();
  });
  useEffect(() => {
    if (task !== null) done.current?.focus();
  }, [task]);
  useSendFocus(lost ? 'lost' : null, sending, sendButton);
  // `missing` can be the refusal's own sentence, which then shows once; the focus goes with it.
  const refusalIsMissing = refusal !== null && read.kind === 'read' && !read.start.offered && read.start.missing === refusal;
  useSwapFocus(refusalIsMissing, missing, refused);

  const open = () => {
    if (read.kind !== 'read' || !read.start.offered) return;
    setShown({ approval: read.start.approval, covers: read.start.covers });
    setLost(false);
    setRefusal(null);
    focusNext.current = 'confirmation';
  };
  const cancel = () => {
    if (busy.current) return;
    setShown(null);
    setLost(false);
    focusNext.current = 'open';
  };
  const send = async () => {
    if (busy.current || task !== null || shown === null) return;
    busy.current = true;
    setSending(true);
    setLost(false);
    let made: string;
    try {
      made = (await startBuild(briefId, shown.covers.map((f) => f.key))).task;
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError) {
        // A refusal closes the confirmation and reads again, so the next confirmation lists the present features.
        setRefusal(refusalText(err));
        setShown(null);
        focusNext.current = 'open';
        void readAgain();
      } else setLost(true);
      return;
    } finally {
      if (live.current) {
        busy.current = false;
        setSending(false);
      }
    }
    if (!live.current) return;
    setTask(made);
    setShown(null);
    void readAgain();
    // The announcement reads the views that list work items again.
    try {
      const item = await readWorkItem(made);
      if (live.current) announceWorkItem(listedOf(item));
    } catch {
      // The start is made; the task link is enough without the announcement.
    }
  };

  const taskLink = (id: string) => (
    <a href={itemLink(id)} data-field="start-task" className={link}>
      {TASK_LINK_TEXT}
    </a>
  );

  if (read.kind === 'none' && task === null) return null;

  const covers = read.kind === 'read' ? read.start.covers : [];
  let action;
  if (task !== null) {
    action = (
      <p ref={done} role="status" tabIndex={-1} data-field="start-done" className="m-0 min-w-0 break-words outline-none">
        {REQUESTED_TEXT} {taskLink(task)}
      </p>
    );
  } else if (shown !== null) {
    action = (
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
        {shown.approval !== null && (
          <blockquote data-field="start-approval" className="m-0 min-w-0 whitespace-pre-wrap break-words border-l-2 border-border pl-2">
            {shown.approval}
          </blockquote>
        )}
        {shown.covers.length > 0 && (
          <div className="min-w-0">
            <p className="m-0 mb-1">The brief covers:</p>
            <ul aria-label="Features to start" className="m-0 flex list-disc flex-col gap-0.5 pl-5">
              {shown.covers.map((f) => (
                <li key={f.key} data-confirmed={f.key} className="min-w-0 break-words">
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
        {lost && (
          <p role="alert" data-field="start-notice" className="m-0 min-w-0 break-words text-[13px] text-destructive">
            {START_LOST}
          </p>
        )}
      </div>
    );
  } else if (read.kind === 'failed') {
    action = (
      <p role="alert" data-field="start-read-failed" className="m-0 min-w-0 break-words text-[13px] text-destructive">
        {read.message}
      </p>
    );
  } else if (read.kind === 'read' && read.start.offered) {
    action = (
      <button ref={openButton} type="button" onClick={open} className={button}>
        {START_LABEL}
      </button>
    );
  } else if (read.kind === 'read') {
    action = (
      <p ref={missing} tabIndex={-1} data-field="start-missing" className="m-0 min-w-0 break-words outline-none">
        {read.start.missing}
        {read.start.task !== null && <> {taskLink(read.start.task)}</>}
      </p>
    );
  }

  return (
    <section aria-label="Start of the build" data-field="start" className="mx-auto box-border flex w-full min-w-0 max-w-[760px] shrink-0 flex-col gap-2 px-4 pt-3 md:px-10">
      {covers.length > 0 && (
        <ul aria-label="Covered features" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {covers.map((f) => (
            <li key={f.key} data-covered={f.key} className="min-w-0 break-words">
              <a href={featureLink(f.key)} className={link}>
                {f.name}
              </a>
              {' — '}
              <span data-field="covered-state">{f.state === null ? NO_STATE : STATE_WORDS[f.state]}</span>
              {', '}
              <span data-field="covered-status">{f.status ?? NO_STATUS}</span>
            </li>
          ))}
        </ul>
      )}
      {refusal !== null && !refusalIsMissing && (
        <p ref={refused} role="alert" tabIndex={-1} data-field="start-refusal" className="m-0 min-w-0 break-words text-[13px] text-destructive outline-none">
          {refusal}
        </p>
      )}
      {action}
    </section>
  );
}

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { endSession, eventsUrl, interruptSession, listSessions, sendMessage, startSession, type ChatEvent, type ChatSession } from './api';
import { applyEvent, emptyTranscript, withPrompt, type Entry, type Transcript } from './transcript';
import { useSendFocus } from '../components/useSendFocus';
import { MarkdownView } from '../components/MarkdownView';

/**
 * `EventSource.CLOSED`: the browser has given up. It does so for any answer but a stream: a 404 (the session is gone),
 * and also a 503 (Core cannot reach its event store) or a 400, so CLOSED alone does not say the session ended.
 */
const CLOSED = 2;

/** Shown when a live session's stream was refused: the session stays listed, and opening it again retries. */
const STREAM_LOST = "The session's events could not be read. Open it again to retry.";

const button = 'score-ui cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground disabled:cursor-default disabled:opacity-50';

/**
 * How often, at most, a reply that is still growing is drawn again. MarkdownView builds a new editor view for each new
 * text, so a stream of small chunks is drawn at this pace rather than once per chunk; the latest text always follows.
 */
const REDRAW_MS = 120;

/** `text`, passed on at once when it has not changed for REDRAW_MS, and otherwise at most once per REDRAW_MS, the latest always last. */
function usePaced(text: string): string {
  const [shown, setShown] = useState(text);
  const drawn = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const show = () => {
      drawn.current = Date.now();
      setShown(text);
    };
    const wait = drawn.current + REDRAW_MS - Date.now();
    if (wait <= 0) {
      show();
      return;
    }
    const timer = setTimeout(show, wait);
    return () => clearTimeout(timer);
  }, [text, shown]);
  return shown;
}

/**
 * The agent's reply, drawn as Markdown. HTML in it appears as characters. `onDrawn` runs after each drawing, which can
 * come up to REDRAW_MS after the event that brought the text, so that the panel can keep the reply's last line in view.
 */
function AssistantReply({ text, onDrawn }: { text: string; onDrawn: () => void }) {
  const shown = usePaced(text);
  useEffect(() => onDrawn(), [shown, onDrawn]);
  return (
    <div data-entry="assistant" className="px-2 py-1">
      <MarkdownView text={shown} links />
    </div>
  );
}

function EntryLine({ entry, onDrawn }: { entry: Entry; onDrawn: () => void }) {
  switch (entry.kind) {
    case 'user':
      return <p data-entry="user" className="m-0 whitespace-pre-wrap rounded-control bg-surface-sunken px-2 py-1">{entry.text}</p>;
    case 'assistant':
      return <AssistantReply text={entry.text} onDrawn={onDrawn} />;
    case 'tool':
      return <p data-entry="tool" className="m-0 px-2 text-[12px] text-muted-foreground" title={entry.input}>Tool: {entry.name}</p>;
    case 'error':
      return <p data-entry="error" role="alert" className="m-0 px-2 py-1 text-destructive">{entry.message}</p>;
    case 'turn-end':
      return <p data-entry="turn-end" className="m-0 px-2 text-[12px] text-muted-foreground">{entry.interrupted ? 'Turn interrupted.' : 'Turn finished.'}</p>;
  }
}

/**
 * The Chat panel (Chat Panel REQ-01), in the document view's left panel below the tree. It shows the conversation with
 * one agent session and streams the session's events as they arrive. It offers four controls: start a session, send,
 * interrupt (which ends the current turn) and end session (which stops the session). It lists the person's live
 * sessions, from which the person reopens or ends each one, and shows Core's reason when a start is refused.
 */
export function ChatPanel({ repos }: { repos: string[] }) {
  const [sessions, setSessions] = useState<ChatSession[] | null>(null);
  const [listNote, setListNote] = useState<string | null>(null);
  const [endedNote, setEndedNote] = useState<string | null>(null);
  const [open, setOpen] = useState<ChatSession | null>(null);
  const [transcript, setTranscript] = useState<Transcript>(emptyTranscript);
  const [reconnecting, setReconnecting] = useState(false);
  const [text, setText] = useState('');
  const [repo, setRepo] = useState<string>('');
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const log = useRef<HTMLDivElement>(null);
  // A pressed button is disabled while its request runs, so a browser gives the focus to the page's body. Each value is null
  // until the person presses the control, so the panel never takes the focus by itself.
  const startButton = useRef<HTMLButtonElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [startPressed, setStartPressed] = useState<true | null>(null);
  const [sendOutcome, setSendOutcome] = useState<'sent' | 'refused' | null>(null);
  // The session whose "Interrupt" the person pressed, until its turn ends.
  const [interruptPressed, setInterruptPressed] = useState<string | null>(null);

  const fail = useCallback((e: unknown, set: (text: string) => void) => {
    // A gate replaces the whole page; every other refusal is shown in Core's words.
    if (!(e instanceof GateError)) set(refusalText(e));
  }, []);

  const refresh = useCallback(async (): Promise<ChatSession[] | null> => {
    try {
      const list = await listSessions();
      setSessions(list);
      setListNote(null);
      return list;
    } catch (e) {
      setSessions((s) => s ?? []);
      fail(e, setListNote);
      return null;
    }
  }, [fail]);

  // The person's live sessions: after a reload the panel lists whatever is still live.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The chosen repository: the first one, until the person picks another.
  const repoChoice = repos.includes(repo) ? repo : (repos[0] ?? '');

  // The open session's events. A new connection starts at the session's first event, so reopening shows them all;
  // the browser's own reconnect sends Last-Event-ID, so none repeats.
  const openId = open?.sessionId ?? null;
  useEffect(() => {
    if (openId === null) return;
    setTranscript(emptyTranscript);
    setReconnecting(false);
    const source = new EventSource(eventsUrl(openId));
    let lastId: string | null = null;
    source.onopen = () => setReconnecting(false);
    source.onmessage = (message: MessageEvent<string>) => {
      if (message.lastEventId !== '' && message.lastEventId === lastId) return;
      lastId = message.lastEventId;
      let event: ChatEvent;
      try {
        event = JSON.parse(message.data) as ChatEvent;
      } catch {
        return;
      }
      setReconnecting(false);
      setTranscript((t) => applyEvent(t, event));
    };
    source.onerror = () => {
      if (source.readyState !== CLOSED) {
        setReconnecting(true);
        return;
      }
      // Whether the session ended is Core's answer, not the closed stream's: re-read the list. Only a list that was
      // read and lacks the session means it ended; a failed read keeps the session listed, with the list's error.
      setReconnecting(false);
      void refresh().then((live) => {
        if (openRef.current?.sessionId !== openId) return;
        setOpen(null);
        if (live !== null && !live.some((s) => s.sessionId === openId)) setEndedNote('The session has ended.');
        else setRefusal(STREAM_LOST);
      });
    };
    return () => source.close();
  }, [openId, refresh]);

  // After "Start session" the focus goes back to it. After a refused send the text is still there, so it goes back to
  // "Send"; after a sent message the field is empty and "Send" is disabled, so it goes to the field.
  useSendFocus(startPressed, starting, startButton);
  useSendFocus(sendOutcome === 'refused' ? sendOutcome : null, busy, sendButton);
  useSendFocus(sendOutcome === 'sent' ? sendOutcome : null, busy, field);
  // "Interrupt" is disabled once the turn has ended; when the person had pressed it, the focus goes to the field.
  const interrupting = interruptPressed !== null && interruptPressed === openId ? interruptPressed : null;
  useSendFocus(interrupting, transcript.running, field);
  useEffect(() => {
    if (interruptPressed !== null && (interruptPressed !== openId || !transcript.running)) setInterruptPressed(null);
  }, [interruptPressed, openId, transcript.running]);

  // Keep the newest line in view: on each event, and again after each delayed drawing of a reply.
  const scrollToEnd = useCallback(() => {
    const el = log.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(() => scrollToEnd(), [transcript, scrollToEnd]);

  async function start() {
    setStarting(true);
    setStartPressed(true);
    setRefusal(null);
    try {
      const made = await startSession(repos.length > 1 ? repoChoice : null);
      const session: ChatSession = { sessionId: made.sessionId, repo: made.repo, startedAt: new Date().toISOString() };
      setSessions((list) => [...(list ?? []).filter((s) => s.sessionId !== session.sessionId), session]);
      setEndedNote(null);
      setOpen(session);
    } catch (e) {
      fail(e, setRefusal);
    } finally {
      setStarting(false);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const message = text.trim();
    if (open === null || message === '' || busy) return;
    const id = open.sessionId;
    setBusy(true);
    setSendOutcome(null);
    setRefusal(null);
    try {
      await sendMessage(id, message);
      setText('');
      setTranscript((t) => withPrompt(t, message));
      setSendOutcome('sent');
    } catch (err) {
      setSendOutcome('refused');
      fail(err, setRefusal);
      void refresh();
    } finally {
      setBusy(false);
    }
  }

  async function interrupt() {
    if (open === null) return;
    const id = open.sessionId;
    setRefusal(null);
    setInterruptPressed(id);
    try {
      await interruptSession(id);
    } catch (err) {
      // A refused interrupt did not end the turn, and the button keeps the focus.
      setInterruptPressed((p) => (p === id ? null : p));
      fail(err, setRefusal);
    }
  }

  async function end(session: ChatSession) {
    setRefusal(null);
    try {
      await endSession(session.sessionId);
    } catch (err) {
      fail(err, setRefusal);
      // A 404 means the session is already gone; any other refusal leaves it where it is.
      const live = await refresh();
      if (live !== null && !live.some((s) => s.sessionId === session.sessionId)) setOpen((o) => (o?.sessionId === session.sessionId ? null : o));
      return;
    }
    setSessions((list) => (list === null ? list : list.filter((s) => s.sessionId !== session.sessionId)));
    if (openRef.current?.sessionId === session.sessionId) setOpen(null);
  }

  return (
    <section aria-label="Chat" className="flex max-h-[55%] min-h-[220px] shrink-0 flex-col gap-2 border-t border-border bg-background p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="score-subheading m-0 flex-1">Chat</h2>
        {repos.length > 1 && (
          <label className="flex items-center gap-1">
            <span className="sr-only">Repository</span>
            <select value={repoChoice} onChange={(e) => setRepo(e.target.value)} className="score-ui rounded-control border border-border bg-surface-sunken px-1 py-0.5">
              {repos.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
        )}
        <button ref={startButton} type="button" className={button} disabled={starting} onClick={() => void start()}>
          {starting ? 'Starting…' : 'Start session'}
        </button>
      </div>
      {refusal !== null && (
        <p role="alert" className="m-0 text-destructive">
          {refusal}
        </p>
      )}
      {(listNote ?? endedNote) !== null && (
        <p data-chat-note aria-live="polite" className="score-ui m-0 text-muted-foreground">
          {listNote ?? endedNote}
        </p>
      )}
      {sessions !== null && sessions.length > 0 && (
        <ol aria-label="Chat sessions" className="m-0 flex list-none flex-col gap-1 p-0">
          {sessions.map((s) => {
            const current = s.sessionId === openId;
            return (
              <li key={s.sessionId} data-session={s.sessionId} className="score-ui flex items-center gap-2">
                <span className={`min-w-0 flex-1 truncate ${current ? 'font-semibold' : ''}`} title={s.startedAt}>
                  {s.repo} · {new Date(s.startedAt).toLocaleTimeString()}
                </span>
                <button type="button" className={button} aria-label={`Open session in ${s.repo} started ${s.startedAt}`} aria-pressed={current} disabled={current} onClick={() => {
                    setEndedNote(null);
                    setRefusal(null);
                    setOpen(s);
                  }}>
                  Open
                </button>
                <button type="button" className={button} aria-label={`End session in ${s.repo} started ${s.startedAt}`} onClick={() => void end(s)}>
                  End session
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {open !== null && (
        <>
          <div ref={log} role="log" aria-label="Conversation" aria-live="polite" className="score-ui min-h-[80px] flex-1 overflow-auto rounded-control border border-border">
            {transcript.entries.map((entry, i) => (
              <EntryLine key={i} entry={entry} onDrawn={scrollToEnd} />
            ))}
            {reconnecting && <p className="m-0 px-2 text-[12px] text-muted-foreground">Reconnecting…</p>}
          </div>
          <form onSubmit={(e) => void send(e)} className="flex flex-col gap-1">
            <label className="flex flex-col gap-1">
              <span className="sr-only">Message</span>
              <textarea
                ref={field}
                value={text}
                rows={2}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send(e);
                }}
                className="score-ui resize-none rounded-control border border-border bg-surface-sunken p-1 text-foreground"
              />
            </label>
            <div className="flex gap-2">
              <button ref={sendButton} type="submit" className={button} disabled={busy || text.trim() === ''}>
                Send
              </button>
              <button type="button" className={button} disabled={!transcript.running} onClick={() => void interrupt()}>
                Interrupt
              </button>
            </div>
          </form>
        </>
      )}
    </section>
  );
}

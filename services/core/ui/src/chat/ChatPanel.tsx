import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Entry } from './transcript';
import { useChat } from './useChat';
import { useSendFocus } from '../components/useSendFocus';
import { MarkdownView } from '../components/MarkdownView';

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
 * The Chat panel (Chat Panel REQ-01, REQ-05), in the document view's left panel below the tree. It draws the state that
 * `useChat` holds: the person's live chats, from which each is opened or ended, the open chat's conversation as its
 * stream gives it, and the message box. With no chat open, "Send" starts a chat and sends the message to it. A message
 * Core did not accept stays in the box, with Core's reason beside it. "Interrupt" ends the current turn.
 */
export function ChatPanel({ repos }: { repos: string[] }) {
  const chat = useChat(repos);
  const { open, transcript, sending, sendOutcome } = chat;
  const openId = open?.sessionId ?? null;
  const log = useRef<HTMLDivElement>(null);
  // A pressed button is disabled while its request runs, so a browser gives the focus to the page's body. Each value is null
  // until the person presses the control, so the panel never takes the focus by itself.
  const sendButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // The session whose "Interrupt" the person pressed, until its turn ends.
  const [interruptPressed, setInterruptPressed] = useState<string | null>(null);

  // After a refused send the text is still there, so the focus goes back to "Send"; after a sent message the field is
  // empty and "Send" is disabled, so it goes to the field.
  useSendFocus(sendOutcome === 'refused' ? sendOutcome : null, sending, sendButton);
  useSendFocus(sendOutcome === 'sent' ? sendOutcome : null, sending, field);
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

  function send(e: FormEvent) {
    e.preventDefault();
    void chat.send();
  }

  async function interrupt() {
    if (openId === null) return;
    const id = openId;
    setInterruptPressed(id);
    // A refused interrupt did not end the turn, and the button keeps the focus.
    if (!(await chat.interrupt())) setInterruptPressed((p) => (p === id ? null : p));
  }

  const note = chat.listNote ?? chat.endedNote;
  return (
    <section aria-label="Chat" className="flex max-h-[55%] min-h-[220px] shrink-0 flex-col gap-2 border-t border-border bg-background p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="score-subheading m-0 flex-1">Chat</h2>
        {open === null && chat.repos.length > 1 && (
          <label className="flex items-center gap-1">
            <span className="sr-only">Repository</span>
            <select value={chat.repo} onChange={(e) => chat.setRepo(e.target.value)} className="score-ui rounded-control border border-border bg-surface-sunken px-1 py-0.5">
              {chat.repos.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
        )}
        {open !== null && (
          <button type="button" className={button} onClick={chat.closeChat}>
            All chats
          </button>
        )}
      </div>
      {chat.refusal !== null && (
        <p role="alert" className="m-0 text-destructive">
          {chat.refusal}
        </p>
      )}
      {note !== null && (
        <p data-chat-note aria-live="polite" className="score-ui m-0 text-muted-foreground">
          {note}
        </p>
      )}
      {chat.sessions !== null && chat.sessions.length > 0 && (
        <ol aria-label="Chat sessions" className="m-0 flex list-none flex-col gap-1 p-0">
          {chat.sessions.map((s) => {
            const current = s.sessionId === openId;
            return (
              <li key={s.sessionId} data-session={s.sessionId} className="score-ui flex items-center gap-2">
                <span className={`min-w-0 flex-1 truncate ${current ? 'font-semibold' : ''}`} title={s.startedAt}>
                  {s.repo} · {new Date(s.startedAt).toLocaleTimeString()}
                </span>
                <button type="button" className={button} aria-label={`Open session in ${s.repo} started ${s.startedAt}`} aria-pressed={current} disabled={current} onClick={() => chat.openChat(s)}>
                  Open
                </button>
                <button type="button" className={button} aria-label={`End session in ${s.repo} started ${s.startedAt}`} onClick={() => void chat.end(s)}>
                  End session
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {open !== null && (
        <div ref={log} role="log" aria-label="Conversation" aria-live="polite" className="score-ui min-h-[80px] flex-1 overflow-auto rounded-control border border-border">
          {transcript.entries.map((entry, i) => (
            <EntryLine key={i} entry={entry} onDrawn={scrollToEnd} />
          ))}
          {chat.reconnecting && <p className="m-0 px-2 text-[12px] text-muted-foreground">Reconnecting…</p>}
        </div>
      )}
      <form onSubmit={send} className="flex flex-col gap-1">
        <label className="flex flex-col gap-1">
          <span className="sr-only">Message</span>
          <textarea
            ref={field}
            value={chat.text}
            rows={2}
            placeholder={open === null ? 'A message starts a new chat' : undefined}
            onChange={(e) => chat.setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(e);
            }}
            className="score-ui resize-none rounded-control border border-border bg-surface-sunken p-1 text-foreground"
          />
        </label>
        <div className="flex gap-2">
          <button ref={sendButton} type="submit" className={button} disabled={sending || chat.text.trim() === ''}>
            {sending && open === null ? 'Starting…' : 'Send'}
          </button>
          {open !== null && (
            <button type="button" className={button} disabled={!transcript.running} onClick={() => void interrupt()}>
              Interrupt
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

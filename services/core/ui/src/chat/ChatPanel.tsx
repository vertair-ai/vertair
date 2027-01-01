import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { Entry } from './transcript';
import type { ChatSession } from './api';
import type { Chat } from './useChat';
import { ChatList } from './ChatList';
import { useSendFocus } from '../components/useSendFocus';
import { MarkdownView } from '../components/MarkdownView';
import { ReferenceLine } from './ReferenceLine';
import { referenceWords, type Reference } from './reference';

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

/** The page that a message of the person named, as a link to its address inside Vertair. The words are text. */
function MessageReference({ reference }: { reference: Reference }) {
  return (
    <a data-entry-reference href={reference.address} className="block truncate text-[12px] text-muted-foreground underline">
      About: {referenceWords(reference)}
    </a>
  );
}

function EntryLine({ entry, onDrawn }: { entry: Entry; onDrawn: () => void }) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="rounded-control bg-surface-sunken px-2 py-1">
          <p data-entry="user" className="m-0 whitespace-pre-wrap">
            {entry.text}
          </p>
          {entry.reference !== undefined && <MessageReference reference={entry.reference} />}
        </div>
      );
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
 * The Chat panel (Chat on every page, REQ-02, REQ-06). It only draws the state that `useChat` holds, which its caller
 * passes as `chat`. With no chat open it shows the person's live chats, from which each is opened or ended, and the
 * message box, whose first "Send" starts a new chat; a choice of repository shows only when the library has several.
 * An open chat shows its conversation as its stream gives it, "All chats" back to the list (which ends nothing), "End
 * chat", and "Stop" while a turn runs. A chat that ended keeps its messages on the screen, with "This chat has ended.",
 * and the box is then for a new chat. A message Core did not accept stays in the box, with Core's reason beside it.
 * Above the box the line "About: …" names the page that the next message carries (REQ-07), with "Remove"; each message of
 * the person shows the page it carried, as a link to its address.
 *
 * The message box carries `data-chat-focus`, or the list's first control when the list shows before it.
 *
 * It fills the frame of `ChatDock`, whose header names it. `onLink` runs when the person follows a link in the
 * conversation to a page of Vertair, before the address changes, so that the caller can close the panel on a phone.
 */
export function ChatPanel({ chat, onLink }: { chat: Chat; onLink?: () => void }) {
  const { open, transcript, sending, sendOutcome } = chat;
  const openId = open?.sessionId ?? null;
  const log = useRef<HTMLDivElement>(null);
  // A pressed button is disabled while its request runs, so a browser gives the focus to the page's body. Each value is null
  // until the person presses the control, so the panel never takes the focus by itself.
  const sendButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  // True from a press on a control that can leave the panel ("Open", "All chats", "End chat", "Stop") until the list or the
  // open chat changes.
  const leaving = useRef(false);
  // The element of the panel that has the focus. An element that is taken off the page with the focus stays here.
  const focused = useRef<HTMLElement | null>(null);
  // The chat whose "Stop" the person pressed, until no turn runs.
  const [stopPressed, setStopPressed] = useState<string | null>(null);

  // After a refused send the text is still there, so the focus goes back to "Send"; after a sent message the field is
  // empty and "Send" is disabled, so it goes to the field.
  useSendFocus(sendOutcome === 'refused' ? sendOutcome : null, sending, sendButton);
  useSendFocus(sendOutcome === 'sent' ? sendOutcome : null, sending, field);
  // "Stop" leaves once no turn runs; when the person had pressed it, the focus goes to the field.
  const stopping = stopPressed !== null && stopPressed === openId ? stopPressed : null;
  useSendFocus(stopping, transcript.running, field);
  useEffect(() => {
    if (stopPressed !== null && (stopPressed !== openId || !transcript.running)) setStopPressed(null);
  }, [stopPressed, openId, transcript.running]);

  // A control that left, by its press or with its chat when the list was read again, took the focus with it, to the page's
  // body, where Escape would reach the layer under the chat. The focus then goes to the message box, or to the list's first
  // control. A focus that the person moved stays.
  useEffect(() => {
    const left = leaving.current || focused.current?.isConnected === false;
    leaving.current = false;
    if (!left) return;
    focused.current = null;
    if (document.activeElement === null || document.activeElement === document.body) panel.current?.querySelector<HTMLElement>('[data-chat-focus]')?.focus();
  }, [openId, chat.sessions]);

  // Keep the newest line in view: on each event, and again after each delayed drawing of a reply.
  const scrollToEnd = useCallback(() => {
    const el = log.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(() => scrollToEnd(), [transcript, scrollToEnd]);

  // A link to a page of Vertair changes the address in this window; a link to another site opens in a new tab.
  function onLogClick(e: MouseEvent<HTMLDivElement>) {
    const link = (e.target as Element | null)?.closest?.('a[href]');
    if (link === null || link === undefined || link.getAttribute('target') === '_blank') return;
    onLink?.();
  }

  function send(e: FormEvent) {
    e.preventDefault();
    void chat.send();
  }

  // "Remove" leaves with its line, so the focus goes to the message box.
  function removeReference() {
    chat.removeReference();
    field.current?.focus();
  }

  async function stop() {
    if (openId === null) return;
    const id = openId;
    setStopPressed(id);
    leaving.current = true;
    // A refused stop did not end the turn, and the button keeps the focus, unless the chat has ended.
    if (await chat.interrupt()) leaving.current = false;
    else setStopPressed((p) => (p === id ? null : p));
  }

  function openChat(session: ChatSession) {
    leaving.current = true;
    chat.openChat(session);
  }

  function showList() {
    leaving.current = true;
    chat.closeChat();
  }

  function end(session: ChatSession) {
    leaving.current = true;
    void chat.end(session);
  }

  const listShown = open === null && chat.sessions !== null && chat.sessions.length > 0;
  // An open chat's conversation, or an ended chat's, which keeps its messages.
  const logShown = open !== null || (chat.endedNote !== null && transcript.entries.length > 0);
  return (
    <section
      ref={panel}
      aria-label="Chat"
      onFocus={(e) => (focused.current = e.target)}
      onBlur={() => (focused.current = null)}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 bg-background p-3"
    >
      <div className="flex flex-wrap items-center justify-end gap-2 empty:hidden">
        {open === null && chat.repos.length > 1 && (
          <label className="flex min-w-0 items-center gap-1">
            <span className="sr-only">Repository</span>
            <select value={chat.repo} onChange={(e) => chat.setRepo(e.target.value)} className="score-ui min-w-0 rounded-control border border-border bg-surface-sunken px-1 py-0.5">
              {chat.repos.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
        )}
        {open !== null && (
          <>
            <span className="score-ui min-w-0 flex-1 truncate text-muted-foreground" title={open.startedAt}>
              {open.repo}
            </span>
            <button type="button" className={button} onClick={showList}>
              All chats
            </button>
            <button type="button" className={button} onClick={() => end(open)}>
              End chat
            </button>
          </>
        )}
      </div>
      {chat.refusal !== null && (
        <p role="alert" className="m-0 text-destructive">
          {chat.refusal}
        </p>
      )}
      {chat.listNote !== null && (
        <p data-chat-note aria-live="polite" className="score-ui m-0 text-muted-foreground">
          {chat.listNote}
        </p>
      )}
      {listShown && <ChatList sessions={chat.sessions!} onOpen={openChat} onEnd={end} focusMark />}
      {logShown && (
        <div ref={log} role="log" onClick={onLogClick} aria-label="Conversation" aria-live="polite" className="score-ui min-h-[80px] flex-1 overflow-auto rounded-control border border-border">
          {transcript.entries.map((entry, i) => (
            <EntryLine key={i} entry={entry} onDrawn={scrollToEnd} />
          ))}
          {chat.reconnecting && <p className="m-0 px-2 text-[12px] text-muted-foreground">Reconnecting…</p>}
        </div>
      )}
      {chat.endedNote !== null && (
        <p data-chat-note aria-live="polite" className="score-ui m-0 text-muted-foreground">
          {chat.endedNote}
        </p>
      )}
      <form onSubmit={send} className="flex flex-col gap-1">
        {!chat.referenceRemoved && <ReferenceLine onRemove={removeReference} />}
        <label className="flex flex-col gap-1">
          <span className="sr-only">Message</span>
          <textarea
            ref={field}
            data-chat-focus={listShown ? undefined : ''}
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
          {open !== null && transcript.running && (
            <button type="button" className={button} onClick={() => void stop()}>
              Stop
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

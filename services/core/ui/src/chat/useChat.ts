import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { newRequestId } from '../platform/prdRequests';
import { endSession, eventsUrl, interruptSession, listSessions, sendMessage, startSession, type ChatEvent, type ChatSession, type OutgoingMessage } from './api';
import { applyEvent, emptyTranscript, type Transcript } from './transcript';
import { parseHash } from '../route';
import { useOpenThing } from './openThing';
import { makeReference } from './reference';

/**
 * `EventSource.CLOSED`: the browser has given up. It does so for any answer but a stream: a 404 (the session is gone),
 * and also a 503 (Core cannot reach its event store) or a 400, so CLOSED alone does not say the session ended.
 */
const CLOSED = 2;

/** Shown when a live session's stream was refused: the session stays listed, and opening it again retries. */
export const STREAM_LOST = "The session's events could not be read. Open it again to retry.";

/** Shown when a message's answer never came: a repeat sends the same id, so Core starts no second turn for it. */
export const MESSAGE_LOST = 'No answer came from Core, so the message may not have arrived. Send it again: it will not be sent twice.';

/** Shown when the answer to a start never came: the list was read again, and holds the chat if it started. */
export const START_LOST = 'No answer came from Core to the start of the chat. If it started, it is in the list.';

/** Shown when the stream or a call shows that the open chat has ended: its messages stay, and the box is for a new chat. */
export const CHAT_ENDED = 'This chat has ended.';

/** The chat's state and its acts (the contract "The chat's state"): a panel only draws what this holds. */
export interface Chat {
  /** The person's live chats, oldest first; null until the first read. */
  sessions: ChatSession[] | null;
  /** The library's repositories in order, from the list's answer, for the start of a chat. */
  repos: string[];
  /** The repository a new chat starts in. */
  repo: string;
  setRepo: (repo: string) => void;
  /** Why the list could not be read, or null. */
  listNote: string | null;
  /** Set when the open chat ended, or null. The transcript then still holds the ended chat's messages. */
  endedNote: string | null;
  open: ChatSession | null;
  /** The open chat's conversation, or the ended chat's while `endedNote` is set. */
  transcript: Transcript;
  reconnecting: boolean;
  /** The text in the message box. */
  text: string;
  setText: (text: string) => void;
  /** Core's reason for the last refusal, or null. */
  refusal: string | null;
  /** True after "Remove": the next message carries no reference, and the line above the box is away until Core accepts one. */
  referenceRemoved: boolean;
  /** Takes the page reference out of the next message. */
  removeReference: () => void;
  /** True while a send (and the start before it) runs. */
  sending: boolean;
  /** How the last send ended, null while one runs or before the first. */
  sendOutcome: 'sent' | 'refused' | null;
  /** Opens a live chat from the list. Opening starts nothing. */
  openChat: (session: ChatSession) => void;
  /** Goes back to the list and reads it again; the chat stays live, and a running turn goes on. */
  closeChat: () => void;
  /** Reads the list of live chats again, and resolves to it, or to null when it could not be read. */
  refresh: () => Promise<ChatSession[] | null>;
  /** Sends the box's text, and first starts a chat when none is open. */
  send: () => Promise<void>;
  /** Ends the open chat's current turn; resolves true when Core accepted it. */
  interrupt: () => Promise<boolean>;
  /** Ends a chat. */
  end: (session: ChatSession) => Promise<void>;
}

/**
 * The chat's state (Chat Panel REQ-05): the list of live chats, the open chat, its one `EventSource` with the browser's
 * reconnect, the transcript folded from that stream, the text in the box and the last refusal.
 *
 * Each message gets an id, made at the first press and kept until Core accepts or refuses it or the person changes the text,
 * so a repeat after a lost answer or a 5xx sends the same id and Core starts no second turn. After a failed start or a 4xx
 * Core does not have the message, and the next press makes a new one. The page reference (Chat on every page,
 * REQ-07) is made at that same press, from the address and the open thing as they are then, and a repeat sends it
 * unchanged. After "Remove" the message goes without one, and the reference is back once Core has accepted that message. The person's message shows when its `user`
 * event arrives in the stream, so every panel on the same chat shows the same order.
 *
 * The repositories come from the list's answer. A new chat starts in the one the person chose, else in `project` when the
 * library has a repository of that name, else in the first.
 *
 * When the stream or a call shows that the open chat has ended, the chat closes with CHAT_ENDED: its messages stay in
 * the transcript, the text stays in the box, and the next "Send" starts a new chat.
 */
export function useChat(project?: string | null): Chat {
  const [sessions, setSessions] = useState<ChatSession[] | null>(null);
  const [listedRepos, setListedRepos] = useState<string[]>([]);
  const [listNote, setListNote] = useState<string | null>(null);
  const [endedNote, setEndedNote] = useState<string | null>(null);
  const [open, setOpenState] = useState<ChatSession | null>(null);
  const [transcript, setTranscript] = useState<Transcript>(emptyTranscript);
  const [reconnecting, setReconnecting] = useState(false);
  const [text, setTextState] = useState('');
  const [repo, setRepo] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendOutcome, setSendOutcome] = useState<'sent' | 'refused' | null>(null);
  const [referenceRemoved, setReferenceRemoved] = useState(false);
  const removedRef = useRef(false);
  // The open thing of the latest drawing, read at the press of "Send".
  const openThing = useOpenThing();
  const openThingRef = useRef(openThing);
  openThingRef.current = openThing;
  const openRef = useRef(open);
  const sendingRef = useRef(false);
  // The message that waits for Core's 202, or for its repeat, with its id.
  const pending = useRef<OutgoingMessage | null>(null);

  const setOpen = useCallback((s: ChatSession | null) => {
    openRef.current = s;
    setOpenState(s);
  }, []);

  const setText = useCallback((value: string) => {
    // A changed text is a new message, with a new id.
    if (pending.current !== null && value.trim() !== pending.current.text) pending.current = null;
    setTextState(value);
  }, []);

  const removeReference = useCallback(() => {
    removedRef.current = true;
    setReferenceRemoved(true);
    // A message that waits for a repeat goes without its reference too, with the same id.
    if (pending.current?.reference !== undefined) pending.current = { id: pending.current.id, text: pending.current.text };
  }, []);

  const fail = useCallback((e: unknown, set: (text: string | null) => void, lost: string) => {
    // A gate replaces the whole page; Core's refusal is shown in its words; anything else is an answer that never came.
    if (e instanceof GateError) return;
    set(e instanceof ApiError ? e.message : lost);
  }, []);

  const refresh = useCallback(async (): Promise<ChatSession[] | null> => {
    try {
      const list = await listSessions();
      setSessions(list.sessions);
      if (list.repos !== undefined) setListedRepos(list.repos);
      setListNote(null);
      return list.sessions;
    } catch (e) {
      setSessions((s) => s ?? []);
      fail(e, setListNote, 'The list of chats could not be read.');
      return null;
    }
  }, [fail]);

  // The person's live chats: after a reload the panel lists whatever is still live.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const libraryRepos = listedRepos;
  // The chosen repository: the page's project when the library has it, else the first, until the person picks another.
  const repoChoice = libraryRepos.includes(repo) ? repo : project != null && libraryRepos.includes(project) ? project : (libraryRepos[0] ?? '');

  /** The chat `id` has ended: when it is the open one, it closes with CHAT_ENDED and keeps its transcript. */
  const ended = useCallback(
    (id: string) => {
      if (openRef.current?.sessionId !== id) return;
      setOpen(null);
      setEndedNote(CHAT_ENDED);
      // The next "Send" goes to a new chat, with a new id.
      pending.current = null;
    },
    [setOpen],
  );

  /** After a refused call on `id`: reads the list again, and a list that was read and lacks the chat means it ended. */
  const checkEnded = useCallback(
    async (id: string) => {
      const live = await refresh();
      if (live !== null && !live.some((s) => s.sessionId === id)) ended(id);
    },
    [refresh, ended],
  );

  // The open chat's events. A new connection starts at the chat's first event, so reopening shows them all; the
  // browser's own reconnect sends Last-Event-ID, so none repeats.
  const openId = open?.sessionId ?? null;
  useEffect(() => {
    setReconnecting(false);
    // A chat that closed keeps its transcript, so an ended chat's messages stay; opening one starts afresh.
    if (openId === null) return;
    setTranscript(emptyTranscript);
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
      // Whether the chat ended is Core's answer, not the closed stream's: re-read the list. Only a list that was read
      // and lacks the chat means it ended; a failed read keeps the chat listed, with the list's error.
      setReconnecting(false);
      void refresh().then((live) => {
        if (openRef.current?.sessionId !== openId) return;
        if (live !== null && !live.some((s) => s.sessionId === openId)) {
          ended(openId);
          return;
        }
        setOpen(null);
        setTranscript(emptyTranscript);
        setRefusal(STREAM_LOST);
      });
    };
    return () => source.close();
  }, [openId, refresh, setOpen, ended]);

  const openChat = useCallback(
    (s: ChatSession) => {
      setEndedNote(null);
      setRefusal(null);
      setOpen(s);
    },
    [setOpen],
  );

  const closeChat = useCallback(() => {
    setOpen(null);
    setEndedNote(null);
    setTranscript(emptyTranscript);
    void refresh();
  }, [setOpen, refresh]);

  const send = useCallback(async () => {
    const message = text.trim();
    if (message === '' || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSendOutcome(null);
    setRefusal(null);
    if (pending.current?.text !== message) {
      // The reference is made now, from the page as it is at the press.
      const id = newRequestId();
      pending.current = removedRef.current ? { id, text: message } : { id, text: message, reference: makeReference(parseHash(window.location.hash), openThingRef.current) };
    }
    const outgoing = pending.current;
    // The open chat the message went to, when there was one: a refusal can show that it ended.
    let sentTo: string | null = null;
    try {
      let target = openRef.current;
      sentTo = target?.sessionId ?? null;
      if (target === null) {
        // The first "Send" starts the chat, and then sends to it.
        let made: { sessionId: string; repo: string };
        try {
          made = await startSession(libraryRepos.length > 1 ? repoChoice : null);
        } catch (e) {
          // The message was never sent, so the next press makes its reference from the page as it is then.
          pending.current = null;
          setSendOutcome('refused');
          fail(e, setRefusal, START_LOST);
          void refresh();
          return;
        }
        const session: ChatSession = { sessionId: made.sessionId, repo: made.repo, startedAt: new Date().toISOString() };
        target = session;
        setSessions((list) => [...(list ?? []).filter((s) => s.sessionId !== session.sessionId), session]);
        setEndedNote(null);
        setOpen(session);
      }
      await sendMessage(target.sessionId, outgoing);
      // Core holds the message: the box empties, unless the person has already written something else.
      // The id decides, because "Remove" during the send makes a new object for the same message.
      if (pending.current?.id === outgoing.id) pending.current = null;
      // A message without its reference was accepted: the next one carries the page again.
      if (outgoing.reference === undefined) {
        removedRef.current = false;
        setReferenceRemoved(false);
      }
      setTextState((t) => (t.trim() === message ? '' : t));
      setSendOutcome('sent');
    } catch (err) {
      // A 4xx says that Core did not take the message. After a lost answer or a 5xx Core may have it, so the repeat is the same one.
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) pending.current = null;
      setSendOutcome('refused');
      fail(err, setRefusal, MESSAGE_LOST);
      if (sentTo !== null) void checkEnded(sentTo);
      else void refresh();
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [text, libraryRepos.length, repoChoice, fail, refresh, checkEnded, setOpen]);

  const interrupt = useCallback(async (): Promise<boolean> => {
    const target = openRef.current;
    if (target === null) return false;
    setRefusal(null);
    try {
      await interruptSession(target.sessionId);
      return true;
    } catch (err) {
      fail(err, setRefusal, 'No answer came from Core to the interrupt.');
      void checkEnded(target.sessionId);
      return false;
    }
  }, [fail, checkEnded]);

  const end = useCallback(
    async (session: ChatSession) => {
      setRefusal(null);
      try {
        await endSession(session.sessionId);
      } catch (err) {
        fail(err, setRefusal, 'No answer came from Core to the end of the chat.');
        // A 404 means the chat is already gone; any other refusal leaves it where it is.
        await checkEnded(session.sessionId);
        return;
      }
      setSessions((list) => (list === null ? list : list.filter((s) => s.sessionId !== session.sessionId)));
      ended(session.sessionId);
    },
    [fail, checkEnded, ended],
  );

  return {
    sessions,
    repos: libraryRepos,
    repo: repoChoice,
    setRepo,
    listNote,
    endedNote,
    open,
    transcript,
    reconnecting,
    text,
    setText,
    refusal,
    referenceRemoved,
    removeReference,
    sending,
    sendOutcome,
    openChat,
    closeChat,
    refresh,
    send,
    interrupt,
    end,
  };
}

// The Chat panel's calls (Chat Panel REQ-01, REQ-02): only Core's chat routes under /api/chat/. The browser never
// reaches the agent session itself; Core relays it.
import { call, getJson, postJson } from './../platform/api';
import type { Reference } from './reference';

/** One live session in GET /api/chat/sessions. */
export interface ChatSession {
  sessionId: string;
  repo: string;
  startedAt: string;
}

/** One event of a session's stream: the entry's fields as the chat process wrote them, which Core relays verbatim. */
export interface ChatEvent {
  type: string;
  /** A `user` event's message id, the one the browser sent or Core made. */
  id?: string;
  text?: string;
  name?: string;
  input?: string;
  message?: string;
  reason?: string;
  /** A `user` event's page reference, as JSON text; absent when the message carried none. */
  reference?: string;
}

const base = (id: string) => `/api/chat/sessions/${encodeURIComponent(id)}`;

/** The person's live sessions, oldest first, and the library's repositories in order (`repos`, absent from an older Core). */
export async function listSessions(): Promise<{ sessions: ChatSession[]; repos?: string[] }> {
  return getJson<{ sessions: ChatSession[]; repos?: string[] }>('/api/chat/sessions');
}

/** Starts a session. `repo` is left out when the library has one repository. The answer can take up to 30 seconds. */
export async function startSession(repo: string | null): Promise<{ sessionId: string; repo: string }> {
  return postJson('/api/chat/sessions', repo === null ? {} : { repo });
}

/** One message to send: `id` is the browser's UUID for it, the same again when a send without an answer is repeated. */
export interface OutgoingMessage {
  id: string;
  text: string;
  /** The page the message is about, made at the press of "Send"; absent after "Remove". */
  reference?: Reference;
}

/**
 * Sends one message, with the key `reference` only when the message has one. Core answers 202 once it has written the message's `user` event, and again with 202, starting no
 * second turn, for an id it already holds.
 */
export async function sendMessage(sessionId: string, message: OutgoingMessage): Promise<void> {
  const body = message.reference === undefined ? { id: message.id, text: message.text } : { id: message.id, text: message.text, reference: message.reference };
  await postJson(`${base(sessionId)}/messages`, body);
}

/** Ends the current turn; the session still takes a prompt. */
export async function interruptSession(id: string): Promise<void> {
  await call(`${base(id)}/interrupt`, { method: 'POST' });
}

/** Stops the session, which removes it from the list. */
export async function endSession(id: string): Promise<void> {
  await call(base(id), { method: 'DELETE' });
}

/** The server-sent events stream. The browser's own reconnect sends `Last-Event-ID`, so no event repeats. */
export function eventsUrl(id: string): string {
  return `${base(id)}/events`;
}

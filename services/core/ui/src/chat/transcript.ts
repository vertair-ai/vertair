import type { ChatEvent } from './api';
import type { Reference } from './reference';

/** One line of the conversation the panel shows. */
export type Entry =
  | { kind: 'user'; id: string; text: string; reference?: Reference }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; name: string; input: string }
  | { kind: 'error'; message: string }
  | { kind: 'turn-end'; interrupted: boolean };

export interface Transcript {
  entries: Entry[];
  /** True from the person's message, or any agent output, until the turn ends or fails. It stays true at the end of a turn while another message waits, because its turn starts at once. */
  running: boolean;
}

const KINDS = ['work-item', 'document', 'feature'];
const isText = (v: unknown): v is string => typeof v === 'string';

/**
 * The reference of a `user` event, from its JSON text: only its known fields, and only an address inside Vertair. Text that is
 * not a reference gives none, so the message still shows.
 */
export function parseReference(json: string | undefined): Reference | undefined {
  if (json === undefined || json === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { page, address, open, unsaved } = value as Record<string, unknown>;
  if (!isText(page) || !isText(address) || !address.startsWith('#/')) return undefined;
  const reference: Reference = { page, address };
  if (typeof open === 'object' && open !== null) {
    const { kind, id, title, type } = open as Record<string, unknown>;
    if (isText(kind) && KINDS.includes(kind) && isText(id) && isText(title)) {
      reference.open = { kind: kind as NonNullable<Reference['open']>['kind'], id, title, ...(isText(type) ? { type } : {}) };
    }
  }
  if (typeof unsaved === 'boolean') reference.unsaved = unsaved;
  return reference;
}

/** The person's message from its `user` event, with the reference it carried when it had one. */
function userEntry(event: ChatEvent): Entry {
  const reference = parseReference(event.reference);
  const entry = { kind: 'user' as const, id: event.id ?? '', text: event.text ?? '' };
  return reference === undefined ? entry : { ...entry, reference };
}

/** True while the person's messages are more than the ended turns. An error is no end: a failed turn also gives its `turn_end`. */
function messageWaits(entries: Entry[]): boolean {
  const count = (kind: Entry['kind']) => entries.filter((e) => e.kind === kind).length;
  return count('user') > count('turn-end');
}

export const emptyTranscript: Transcript = { entries: [], running: false };

/**
 * Folds one event into the conversation: the person's message (`user`, which Core writes when it accepts one),
 * and the agent's output, where consecutive text chunks become one reply. An unknown type is ignored.
 */
export function applyEvent(t: Transcript, event: ChatEvent): Transcript {
  const last = t.entries[t.entries.length - 1];
  switch (event.type) {
    case 'user':
      return { entries: [...t.entries, userEntry(event)], running: true };
    case 'text': {
      const chunk = event.text ?? '';
      if (last?.kind === 'assistant') return { entries: [...t.entries.slice(0, -1), { kind: 'assistant', text: last.text + chunk }], running: true };
      return { entries: [...t.entries, { kind: 'assistant', text: chunk }], running: true };
    }
    case 'tool_use':
      return { entries: [...t.entries, { kind: 'tool', name: event.name ?? 'tool', input: event.input ?? '' }], running: true };
    case 'turn_end': {
      const entries: Entry[] = [...t.entries, { kind: 'turn-end', interrupted: event.reason === 'interrupted' }];
      return { entries, running: messageWaits(entries) };
    }
    case 'error':
      return { entries: [...t.entries, { kind: 'error', message: event.message ?? 'The session reported an error.' }], running: false };
    default:
      return t;
  }
}

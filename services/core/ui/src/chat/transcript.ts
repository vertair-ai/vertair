import type { ChatEvent } from './api';

/** One line of the conversation the panel shows. */
export type Entry =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; name: string; input: string }
  | { kind: 'error'; message: string }
  | { kind: 'turn-end'; interrupted: boolean };

export interface Transcript {
  entries: Entry[];
  /** True from the person's message, or any agent output, until the turn ends or fails. */
  running: boolean;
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
      return { entries: [...t.entries, { kind: 'user', id: event.id ?? '', text: event.text ?? '' }], running: true };
    case 'text': {
      const chunk = event.text ?? '';
      if (last?.kind === 'assistant') return { entries: [...t.entries.slice(0, -1), { kind: 'assistant', text: last.text + chunk }], running: true };
      return { entries: [...t.entries, { kind: 'assistant', text: chunk }], running: true };
    }
    case 'tool_use':
      return { entries: [...t.entries, { kind: 'tool', name: event.name ?? 'tool', input: event.input ?? '' }], running: true };
    case 'turn_end':
      return { entries: [...t.entries, { kind: 'turn-end', interrupted: event.reason === 'interrupted' }], running: false };
    case 'error':
      return { entries: [...t.entries, { kind: 'error', message: event.message ?? 'The session reported an error.' }], running: false };
    default:
      return t;
  }
}

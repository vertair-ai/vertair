// The reader of a turn's structured output (Quota-Aware Dispatch REQ-01).
//
// The harness prints one event per line. The binding's `output` entry
// (setup/binding/tables.json) says where each part of the answer is, and this
// module applies it: it holds no field name and no value of the harness's own,
// so every one of them comes from the entry it is given.
//
// The reader takes one line at a time and keeps only what its result needs,
// however long the output is: the version, the closing event's parts, the main
// agent's last message when it carries an error, and a bounded tail of the
// lines that are not events.
//
// - The closing event's other fields decide nothing. Its text is the final
//   text when its error flag is not `true`, and the readable error when it is.
// - An event that names a parent is a message of a subagent, never the main
//   agent's message.
// - No text that an agent or a tool wrote is matched: only the fields the
//   entry names are read, and only kinds are compared with the entry's values.
// - A line that is not JSON, or is JSON but not an object with a string kind,
//   is not an event. It never throws; it joins the tail.

export type Path = readonly string[];

export interface OutputEntry {
  flags: readonly string[];
  event: { kind: Path };
  version: Path;
  closing: { kind: string; text: Path; isError: Path; answer: Path };
  message: MessageEntry;
}

export interface MessageEntry {
  kind: string;
  parent: Path;
  error: Path;
  content: Path;
  part: { kind: Path; value: string; text: Path };
}

export interface OutputReading {
  /** The agent's final text: empty when the run did not end in one. */
  text: string;
  /** The harness's own readable error message: empty when it gave none. */
  error: string;
  /** A decision turn's answer, as the closing event carries it; null when absent. */
  answer: unknown;
  /** The harness's version, from the first event; null when it named none. */
  version: string | null;
  /** The end of the lines that were not events, at most the tail limit in characters. */
  tail: string;
  /** How many lines were events. */
  events: number;
}

export interface OutputReader {
  line(text: string): void;
  end(): OutputReading;
}

/** The longest tail of non-event lines a reader keeps, in characters. */
const TAIL_LIMIT = 4096;

function at(value: unknown, path: Path): unknown {
  let here = value;
  for (const key of path) {
    if (here === null || typeof here !== 'object' || Array.isArray(here)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(here, key)) return undefined;
    here = (here as Record<string, unknown>)[key];
  }
  return here;
}

function parse(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function messageText(event: Record<string, unknown>, message: MessageEntry): string {
  const content = at(event, message.content);
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (at(part, message.part.kind) !== message.part.value) continue;
    const text = at(part, message.part.text);
    if (typeof text === 'string') parts.push(text);
  }
  return parts.join('\n');
}

/** A reader that applies `entry` to a turn's output, one line at a time. */
export function outputReader(entry: OutputEntry, { tailLimit = TAIL_LIMIT }: { tailLimit?: number } = {}): OutputReader {
  let events = 0;
  let version: string | null = null;
  let closing: { text: string; isError: boolean; answer: unknown } | null = null;
  // The main agent's last message, kept only as far as the result needs it:
  // its text when it carries an error, null when it carries none.
  let lastMessageError: string | null = null;
  let tail = '';

  function keepTail(line: string): void {
    if (line.trim() === '') return;
    tail = tail === '' ? line : `${tail}\n${line}`;
    if (tail.length > tailLimit) tail = tail.slice(tail.length - tailLimit);
  }

  return {
    line(raw: string): void {
      const line = String(raw).replace(/\r$/, '');
      const event = parse(line);
      const kind = event === null ? undefined : at(event, entry.event.kind);
      if (event === null || typeof kind !== 'string') {
        keepTail(line);
        return;
      }
      events += 1;
      if (events === 1) {
        const named = at(event, entry.version);
        if (typeof named === 'string' && named !== '') version = named;
      }
      if (kind === entry.closing.kind) {
        const text = at(event, entry.closing.text);
        const answer = at(event, entry.closing.answer);
        closing = {
          text: typeof text === 'string' ? text : '',
          isError: at(event, entry.closing.isError) === true,
          answer: answer === undefined ? null : answer,
        };
      } else if (kind === entry.message.kind) {
        const parent = at(event, entry.message.parent);
        if (parent !== undefined && parent !== null) return;
        const error = at(event, entry.message.error);
        lastMessageError = error === undefined || error === null ? null : messageText(event, entry.message);
      }
    },

    end(): OutputReading {
      const text = closing !== null && !closing.isError ? closing.text : '';
      const closingError = closing !== null && closing.isError ? closing.text : '';
      return {
        text,
        error: closingError !== '' ? closingError : (lastMessageError ?? ''),
        answer: closing === null ? null : closing.answer,
        version,
        tail,
        events,
      };
    },
  };
}

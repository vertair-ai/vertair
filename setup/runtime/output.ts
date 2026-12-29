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
//
// The limit (Quota-Aware Dispatch REQ-02), only when the entry has `limit`:
// the stop is the main agent's last message with the entry's error, and the
// limit information is the one on that message when it carries one, and
// otherwise the last event of its own kind. Information on an earlier message
// never counts, nor does a subagent's message. The reader says whether each
// condition holds and gives the reset time as the harness wrote it; what
// they mean for the turn is decided in setup/runtime/turn.ts.
//
// The counts (Build Cost Telemetry REQ-01), only when the entry has `tokens`:
// the last closing event's totals for each model, each of the four counts
// summed over the models. The totals are running totals, so an earlier closing
// event never counts, and no other event's counts are read. They are unknown,
// null, when there is no closing event, when its totals are missing, are not
// an object or name no model, when a model lacks one of the four or has one
// that is not a whole number of zero or more, and when all four sums are zero:
// a harness that stops before its first answer prints zeros. An unread count
// throws nothing and changes no other part of the result.
//
// The raw lines: each line that holds a message with an error field, and each
// that holds limit information whose status is not the entry's `allowed`
// value, cut to the line limit; with neither, the output's last line. They
// are for the runtime's own log, never for a step or a diagnostic.

export type Path = readonly string[];

export interface OutputEntry {
  flags: readonly string[];
  event: { kind: Path };
  version: Path;
  closing: { kind: string; text: Path; isError: Path; answer: Path };
  message: MessageEntry;
  limit?: LimitEntry;
  tokens?: TokensEntry;
}

/** Where the closing event holds a turn's counts (Build Cost Telemetry REQ-01). */
export interface TokensEntry {
  /** The path in the closing event to its totals: an object with one key for each model. */
  models: Path;
  /** These paths start at one model's totals. */
  input: Path;
  output: Path;
  cacheWrite: Path;
  cacheRead: Path;
}

/** A turn's four counts, each summed over the models. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Where the binding says a limit stop and its information are (REQ-02). */
export interface LimitEntry {
  /** The value of the message's error field that marks a limit. */
  error: string;
  information: {
    /** The event of its own: its kind, and the path to the information in it. */
    event: { kind: string; path: Path };
    /** The path to the same information on a message. */
    message: Path;
  };
  /** These paths start at the information. */
  status: Path;
  rejected: string;
  allowed: string;
  kind: Path;
  /** The kinds that are a usage limit. */
  kinds: string[];
  /** The reset time, in whole seconds since the epoch. */
  reset: Path;
}

/** What the reader found of a limit stop: all false and null without `limit`. */
export interface LimitReading {
  /** The main agent's last message has the entry's error (condition 1). */
  stop: boolean;
  /** The turn's limit information is rejected (condition 2) and of a listed kind (condition 3). */
  recognised: boolean;
  /** The reset time as that information holds it, unchecked; null when it has none. */
  reset: unknown;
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
  /** The limit's conditions, as far as the output shows them (REQ-02). */
  limit: LimitReading;
  /** The raw lines for the runtime's log, each cut to the line limit. Never a diagnostic. */
  raw: string[];
  /** The last closing event's four counts, summed over its models; null when unknown. */
  tokens: TokenCounts | null;
}

export interface OutputReader {
  line(text: string): void;
  end(): OutputReading;
}

/** The longest tail of non-event lines a reader keeps, in characters. */
const TAIL_LIMIT = 4096;

/** The longest raw line a reader keeps for the log, in bytes. */
const RAW_LINE_LIMIT = 4096;

/** How many raw lines a reader keeps, the last ones, however long the output is. */
const RAW_LINES_KEPT = 64;

/** `line` cut to `limit` bytes of UTF-8, never in the middle of a character. */
export function cutLine(line: string, limit: number = RAW_LINE_LIMIT): string {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= limit) return line;
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

const present = (value: unknown): boolean => value !== undefined && value !== null;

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

const COUNTS = ['input', 'output', 'cacheWrite', 'cacheRead'] as const;

/** The four counts of `totals`, the closing event's totals for each model, as `entry` reads them; null when unknown. */
function tokenCounts(totals: unknown, entry: TokensEntry): TokenCounts | null {
  if (totals === null || typeof totals !== 'object' || Array.isArray(totals)) return null;
  const models = Object.values(totals as Record<string, unknown>);
  if (models.length === 0) return null;
  const sums: TokenCounts = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const model of models) {
    for (const count of COUNTS) {
      const value = at(model, entry[count]);
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
      sums[count] += value;
    }
  }
  if (COUNTS.every(count => sums[count] === 0)) return null;
  if (!COUNTS.every(count => Number.isSafeInteger(sums[count]))) return null;
  return sums;
}

/** A reader that applies `entry` to a turn's output, one line at a time. */
export function outputReader(entry: OutputEntry, { tailLimit = TAIL_LIMIT }: { tailLimit?: number } = {}): OutputReader {
  let events = 0;
  let version: string | null = null;
  let closing: { text: string; isError: boolean; answer: unknown; tokens: TokenCounts | null } | null = null;
  // The main agent's last message, kept only as far as the result needs it:
  // its text when it carries an error, null when it carries none.
  let lastMessageError: string | null = null;
  let tail = '';
  const limit = entry.limit;
  // The main agent's last message: whether it has the limit's error, and the
  // limit information it carries, null when it carries none.
  let lastMessageStop = false;
  let lastMessageInformation: unknown = null;
  // The last limit information in an event of its own.
  let lastEventInformation: unknown = null;
  const raw: string[] = [];
  let lastLine = '';

  function keepRaw(line: string): void {
    raw.push(cutLine(line));
    if (raw.length > RAW_LINES_KEPT) raw.shift();
  }

  function notAllowed(information: unknown): boolean {
    return limit !== undefined && present(information) && at(information, limit.status) !== limit.allowed;
  }

  function keepTail(line: string): void {
    if (line.trim() === '') return;
    tail = tail === '' ? line : `${tail}\n${line}`;
    if (tail.length > tailLimit) tail = tail.slice(tail.length - tailLimit);
  }

  function limitReading(): LimitReading {
    if (limit === undefined) return { stop: false, recognised: false, reset: null };
    const information = lastMessageInformation ?? lastEventInformation;
    const recognised = present(information)
      && at(information, limit.status) === limit.rejected
      && limit.kinds.includes(at(information, limit.kind) as string);
    const reset = present(information) ? at(information, limit.reset) : undefined;
    return { stop: lastMessageStop, recognised, reset: reset === undefined ? null : reset };
  }

  return {
    line(given: string): void {
      const line = String(given).replace(/\r$/, '');
      if (line.trim() !== '') lastLine = cutLine(line);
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
          tokens: entry.tokens === undefined ? null : tokenCounts(at(event, entry.tokens.models), entry.tokens),
        };
      } else if (kind === entry.message.kind) {
        const error = at(event, entry.message.error);
        const information = limit === undefined ? undefined : at(event, limit.information.message);
        if (present(error) || notAllowed(information)) keepRaw(line);
        const parent = at(event, entry.message.parent);
        if (parent !== undefined && parent !== null) return;
        lastMessageError = present(error) ? messageText(event, entry.message) : null;
        lastMessageStop = limit !== undefined && error === limit.error;
        lastMessageInformation = present(information) ? information : null;
      } else if (limit !== undefined && kind === limit.information.event.kind) {
        const information = at(event, limit.information.event.path);
        if (!present(information)) return;
        lastEventInformation = information;
        if (notAllowed(information)) keepRaw(line);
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
        limit: limitReading(),
        raw: raw.length ? [...raw] : (lastLine === '' ? [] : [lastLine]),
        tokens: closing === null || closing.tokens === null ? null : { ...closing.tokens },
      };
    },
  };
}

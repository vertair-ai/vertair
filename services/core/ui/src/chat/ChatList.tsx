import type { ChatSession } from './api';

const button = 'score-ui cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground disabled:cursor-default disabled:opacity-50';

/**
 * The person's live chats (Chat on every page, REQ-06), each named by its repository and the time of its start. "Open"
 * opens one, which starts nothing; "End chat" ends one. With `focusMark`, the first control carries `data-chat-focus`,
 * for a list that shows before the message box.
 */
export function ChatList({
  sessions,
  onOpen,
  onEnd,
  focusMark,
}: {
  sessions: ChatSession[];
  onOpen: (session: ChatSession) => void;
  onEnd: (session: ChatSession) => void;
  focusMark: boolean;
}) {
  return (
    <ol aria-label="Live chats" className="m-0 flex list-none flex-col gap-1 p-0">
      {sessions.map((s, i) => (
        <li key={s.sessionId} data-session={s.sessionId} className="score-ui flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate" title={s.startedAt}>
            {s.repo} · {new Date(s.startedAt).toLocaleTimeString()}
          </span>
          <button type="button" className={button} data-chat-focus={focusMark && i === 0 ? '' : undefined} aria-label={`Open chat in ${s.repo} started ${s.startedAt}`} onClick={() => onOpen(s)}>
            Open
          </button>
          <button type="button" className={button} aria-label={`End chat in ${s.repo} started ${s.startedAt}`} onClick={() => onEnd(s)}>
            End chat
          </button>
        </li>
      ))}
    </ol>
  );
}

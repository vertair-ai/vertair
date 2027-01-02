import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Trash2, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from './ui/alert-dialog';
import { preview, relativeTime, type ThreadItem } from './threads';
import { useOpenQuestion } from '../chat/openQuestion';
import { EditMessageDialog } from './EditMessageDialog';
import { CHAT_SPACE } from '../chat/space';

function Badge({ status }: { status: 'open' | 'resolved' }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
        status === 'open'
          ? 'bg-accent text-accent-foreground'
          : 'border border-solid border-border bg-surface-sunken text-foreground'
      }`}
    >
      {status === 'open' ? 'Open' : 'Resolved'}
    </span>
  );
}

function Anchor({ text }: { text: string }) {
  return <blockquote className="m-0 border-l-2 border-accent pl-2 text-[12.5px] italic text-muted-foreground">{text}</blockquote>;
}

function ThreadList({
  threads,
  onOpen,
  onAdd,
  canAdd,
}: {
  threads: ThreadItem[];
  onOpen: (key: string) => void;
  onAdd: () => void;
  canAdd: boolean;
}) {
  return (
    <>
      <div className="px-4 pb-3">
        <button
          type="button"
          disabled={!canAdd}
          onClick={onAdd}
          className="w-full cursor-pointer rounded-control border-0 bg-accent px-3.5 py-2.5 font-sans text-[13.5px] font-semibold text-accent-foreground disabled:cursor-default disabled:opacity-50"
        >
          Add comment
        </button>
      </div>
      {threads.length === 0 ? (
        <p className="m-0 px-4 text-[13px] text-muted-foreground">No comments yet.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {threads.map(({ key, thread }) => (
            <li key={key}>
              <button
                type="button"
                onClick={() => onOpen(key)}
                className="flex w-full flex-col items-start gap-1.5 border-0 border-t border-solid border-border bg-transparent px-4 py-3 text-left font-sans text-foreground hover:bg-surface"
              >
                <span className="flex items-center gap-2">
                  <Badge status={thread.status} />
                  <span className="text-[11px] text-muted-foreground">
                    {thread.messages[0] ? relativeTime(thread.messages[0].timestamp) : ''}
                  </span>
                </span>
                {thread.anchor !== undefined && <Anchor text={thread.anchor} />}
                <span className="text-[13.5px]">{thread.messages[0] ? preview(thread.messages[0].body) : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ReplyBox({
  status,
  body,
  onBody,
  onReply,
  onToggleStatus,
}: {
  status: 'open' | 'resolved';
  /** The reply being written; the panel keeps it per thread, so a step to another thread and back keeps it. */
  body: string;
  onBody: (body: string) => void;
  onReply: (body: string) => void;
  onToggleStatus: () => void;
}) {
  const setBody = onBody;
  return (
    <div className="flex flex-col gap-2">
      <textarea
        aria-label="Reply"
        placeholder="Reply…"
        rows={3}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        className="box-border w-full rounded-control border border-border bg-background p-3 font-sans text-[13.5px] text-foreground outline-none focus:border-ring"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onToggleStatus}
          className="cursor-pointer rounded-control border border-solid border-border bg-transparent px-3 py-1.5 font-sans text-[12.5px] font-semibold text-foreground"
        >
          {status === 'open' ? 'Resolve' : 'Reopen'}
        </button>
        <button
          type="button"
          onClick={() => {
            if (body.trim() === '') return;
            onReply(body);
            setBody('');
          }}
          className="cursor-pointer rounded-control border-0 bg-primary px-3.5 py-2 font-sans text-[13px] font-semibold text-primary-foreground"
        >
          Reply
        </button>
      </div>
    </div>
  );
}

const iconButton =
  'flex h-6 w-6 cursor-pointer items-center justify-center rounded-control border-0 bg-transparent p-0 text-muted-foreground hover:bg-surface';

function EditBox({
  initial,
  onCancel,
  onSave,
  onChanged,
  stale = false,
}: {
  initial: string;
  /** The message changed in the document while the box was open; the box stays, and says so. */
  stale?: boolean;
  onCancel: () => void;
  onSave: (body: string) => void;
  /** Told whether the box holds a change; told false again when the box goes. */
  onChanged: (changed: boolean) => void;
}) {
  const [body, setBody] = useState(initial);
  const changed = body !== initial;
  const blank = body.trim() === '';
  useEffect(() => onChanged(changed), [changed, onChanged]);
  useEffect(() => () => onChanged(false), [onChanged]);
  return (
    <div className="flex flex-col gap-2">
      <textarea
        aria-label="Edit comment"
        rows={4}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        value={body}
        onChange={(e) => setBody(e.target.value)}
        className="box-border w-full rounded-control border border-ring bg-background p-3 font-sans text-[13.5px] text-foreground outline-none"
      />
      {stale && (
        <p role="alert" className="m-0 text-[12.5px] text-destructive">
          This message changed while you were writing. Copy your text and start again.
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-control border border-solid border-border bg-transparent px-3 py-1.5 font-sans text-[12.5px] font-semibold text-foreground"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={blank}
          onClick={() => !blank && onSave(body)}
          className="cursor-pointer rounded-control border-0 bg-primary px-3.5 py-2 font-sans text-[13px] font-semibold text-primary-foreground disabled:cursor-default disabled:opacity-50"
        >
          Save
        </button>
      </div>
    </div>
  );
}

function DeleteDialog({ item, onChoose }: { item: ThreadItem; onChoose: (confirmed: boolean) => void }) {
  // A blocking question while it is mounted (Chat on every page, REQ-01). Its dialog is drawn outside the view, so it
  // counts whether the view is active or not.
  useOpenQuestion(true);
  const { thread } = item;
  const label = thread.anchor !== undefined && thread.anchor !== '' ? `\u201c${preview(thread.anchor)}\u201d` : thread.messages[0] ? `\u201c${preview(thread.messages[0].body)}\u201d` : 'this thread';
  return (
    <AlertDialog open onOpenChange={(open) => !open && onChoose(false)}>
      {/* Radix focuses Cancel by default, which is the safe choice for a destructive action. */}
      <AlertDialogContent>
        <AlertDialogTitle>Delete thread {label}?</AlertDialogTitle>
        <AlertDialogDescription>The whole thread, including its replies, is removed from the document.</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onChoose(true)}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A message as it stood when its edit box opened; the write goes ahead only while the document still holds it. */
export interface MessageSnapshot {
  author: string;
  timestamp: string;
  body: string;
}

/** What became of an edit: written, refused because the message changed meanwhile, or failed with a shown error. */
export type EditOutcome = 'saved' | 'changed' | 'failed';

type Message = ThreadItem['thread']['messages'][number];

/** One message with its pencil, or its edit box while it is being edited; the same for the first message and the others. */
function MessageItem({
  message,
  initial,
  index,
  editing,
  locked,
  stale,
  onStart,
  onCancel,
  onSave,
  onEditChanged,
}: {
  message: Message;
  /** The text the edit box starts with: the message's text when the box opened. */
  initial: string;
  index: number;
  editing: boolean;
  /** Another message is being edited, so this pencil waits. */
  locked: boolean;
  stale: boolean;
  onStart: () => void;
  onCancel: () => void;
  onSave: (body: string) => void;
  onEditChanged: (changed: boolean) => void;
}) {
  return (
    <li>
      <div className="flex items-center gap-1 text-[11.5px] font-semibold text-muted-foreground">
        <span className="min-w-0 break-words">
          <span>{message.author}</span> · <span title={message.timestamp}>{relativeTime(message.timestamp)}</span>
        </span>
        <button
          type="button"
          aria-label={`Edit message ${index + 1}`}
          title={`Edit message ${index + 1}`}
          disabled={editing || locked}
          onClick={onStart}
          className={`${iconButton} ml-auto shrink-0 disabled:cursor-default disabled:opacity-50`}
        >
          <Pencil size={14} aria-hidden />
        </button>
      </div>
      {editing ? (
        <EditBox initial={initial} stale={stale} onChanged={onEditChanged} onCancel={onCancel} onSave={onSave} />
      ) : (
        <div className="whitespace-pre-wrap text-[13.5px]">{message.body}</div>
      )}
    </li>
  );
}

function SingleThread({
  item,
  self,
  reply,
  onReplyText,
  onEditChanged,
  onClose,
  onReply,
  onSetStatus,
  onEdit,
  onDelete,
}: {
  item: ThreadItem;
  /** The signed-in account's name, as written in the person's own messages; another author's message asks first. */
  self: string | undefined;
  reply: string;
  onReplyText: (body: string) => void;
  onEditChanged: (changed: boolean) => void;
  onClose: () => void;
  onReply: (body: string) => void;
  onSetStatus: (status: 'open' | 'resolved') => void;
  onEdit: (index: number, body: string, was: MessageSnapshot) => EditOutcome;
  onDelete: () => void;
}) {
  const { thread } = item;
  // The message being edited, with the text it had when its box opened.
  const [editing, setEditing] = useState<{ index: number; was: MessageSnapshot } | null>(null);
  // The message whose author is someone else, while the question before its edit is open. Asked each time.
  const [asking, setAsking] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  // A guard for two quick presses, which see the same state.
  const busy = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const open = (index: number) => {
    const m = thread.messages[index];
    if (m === undefined) return;
    busy.current = false;
    setStale(false);
    setEditing({ index, was: { author: m.author, timestamp: m.timestamp, body: m.body } });
  };
  const start = (index: number) => {
    if (busy.current || editing !== null) return;
    const m = thread.messages[index];
    if (m === undefined) return;
    if (m.author === self) return open(index);
    busy.current = true;
    setAsking(index);
  };
  const stop = () => {
    busy.current = false;
    setStale(false);
    setEditing(null);
  };
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-2">
        <Badge status={thread.status} />
        <span className="text-[11px] text-muted-foreground">{thread.messages[0] ? relativeTime(thread.messages[0].timestamp) : ''}</span>
        <span className="ml-auto flex gap-1">
          <button type="button" aria-label="Delete thread" onClick={() => setConfirming(true)} className={iconButton}>
            <Trash2 size={14} aria-hidden />
          </button>
          <button type="button" aria-label="Close thread" onClick={onClose} className={iconButton}>
            <X size={16} aria-hidden />
          </button>
        </span>
      </div>
      {thread.anchor !== undefined && <Anchor text={thread.anchor} />}
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {thread.messages.map((m, i) => (
          <MessageItem
            key={i}
            message={m}
            initial={editing?.index === i ? editing.was.body : m.body}
            index={i}
            editing={editing?.index === i}
            locked={editing !== null || asking !== null}
            stale={editing?.index === i && stale}
            onStart={() => start(i)}
            onEditChanged={onEditChanged}
            onCancel={stop}
            onSave={(b) => {
              if (editing === null) return;
              const outcome = onEdit(editing.index, b, editing.was);
              if (outcome === 'changed') setStale(true);
              else stop();
            }}
          />
        ))}
      </ol>
      {editing === null && (
        <ReplyBox
          key={item.key}
          status={thread.status}
          body={reply}
          onBody={onReplyText}
          onReply={onReply}
          onToggleStatus={() => onSetStatus(thread.status === 'open' ? 'resolved' : 'open')}
        />
      )}
      {asking !== null && thread.messages[asking] !== undefined && (
        <EditMessageDialog
          author={thread.messages[asking].author}
          onCancel={() => {
            busy.current = false;
            setAsking(null);
          }}
          onEdit={() => {
            const index = asking;
            setAsking(null);
            open(index);
          }}
        />
      )}
      {confirming && (
        <DeleteDialog
          item={item}
          onChoose={(ok) => {
            setConfirming(false);
            if (ok) onDelete();
          }}
        />
      )}
    </div>
  );
}

function Draft({ anchor, onCancel, onSubmit }: { anchor?: string; onCancel: () => void; onSubmit: (body: string) => void }) {
  const [body, setBody] = useState('');
  return (
    <div className="flex flex-col gap-3.5 p-5">
      <span className="text-sm font-semibold">New comment</span>
      {anchor !== undefined && <Anchor text={`On: '${anchor}'`} />}
      <textarea
        aria-label="Comment"
        placeholder="Write a comment…"
        rows={4}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        value={body}
        onChange={(e) => setBody(e.target.value)}
        className="box-border w-full rounded-control border border-ring bg-background p-3 font-sans text-[13.5px] text-foreground outline-none"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-control border border-solid border-border bg-transparent px-3.5 py-2 font-sans text-[13px] font-semibold text-foreground"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => body.trim() !== '' && onSubmit(body)}
          className="cursor-pointer rounded-control border-0 bg-primary px-3.5 py-2 font-sans text-[13px] font-semibold text-primary-foreground"
        >
          Submit
        </button>
      </div>
    </div>
  );
}

/** Where the shown thread stands among the open threads in the order of the text (REQ-14). */
export interface OpenPlace {
  /** The open threads that have a marker in the text. */
  total: number;
  /** The shown thread's place among them, from 0; null in the list or for a resolved thread or one without a marker. */
  index: number | null;
}

function placeText({ total, index }: OpenPlace): string {
  if (index !== null) return `Open comment ${index + 1} of ${total}`;
  if (total === 0) return 'No open comments';
  return total === 1 ? '1 open comment' : `${total} open comments`;
}

/** Lists threads, shows one, and drafts a new one; writing the document is the caller's. */
export function CommentsSidebar({
  threads,
  selectedKey,
  onOpen,
  onClose,
  onDismiss,
  draft = null,
  canAdd = false,
  onAdd,
  onCancelDraft,
  onSubmitDraft,
  onReply,
  onSetStatus,
  onEdit,
  onDelete,
  self,
  place,
  onStep,
}: {
  threads: ThreadItem[];
  selectedKey: string | null;
  onOpen: (key: string) => void;
  onClose: () => void;
  /** Closes the whole panel; given, a narrow window shows a button for it, since the panel then lies over the document. */
  onDismiss?: () => void;
  /** The comment being written, if any; `anchor` is the quoted text for a selection. */
  draft?: { anchor?: string } | null;
  canAdd?: boolean;
  onAdd?: () => void;
  onCancelDraft?: () => void;
  onSubmitDraft?: (body: string) => void;
  onReply?: (key: string, body: string) => void;
  onSetStatus?: (key: string, status: 'open' | 'resolved') => void;
  /**
   * Replaces the text of the thread's message `index` (the first is 0), unless that message no longer matches `was`,
   * the message as it stood when its box opened.
   */
  onEdit?: (key: string, index: number, body: string, was: MessageSnapshot) => EditOutcome;
  /** The signed-in account's name; a message by another author asks before its edit box opens. */
  self?: string;
  /** Removes the thread; the sidebar has already confirmed. */
  onDelete?: (key: string) => void;
  /** Given with `onStep`, the head shows Previous and Next open comment and the place among the open comments. */
  place?: OpenPlace;
  /** Shows the previous or next open comment; the focus stays on the pressed button. */
  onStep?: (direction: 'next' | 'previous') => void;
}) {
  const selected = selectedKey === null ? undefined : threads.find((t) => t.key === selectedKey);
  // The reply being written to each thread, by its key. The panel is mounted afresh for each document, which empties it.
  const [replies, setReplies] = useState<Record<string, string>>({});
  const setReply = (key: string, body: string) =>
    setReplies((r) => {
      if (body === '') {
        const { [key]: _gone, ...rest } = r;
        return rest;
      }
      return { ...r, [key]: body };
    });
  // An open edit box with a change stops the steps, so the change is not dropped.
  const [editChanged, setEditChanged] = useState(false);
  const stepping = draft === null && place !== undefined && onStep !== undefined;
  const stepDisabled = place === undefined || place.total === 0 || (selected !== undefined && editChanged);
  return (
    // Narrower than 768 pixels the panel lies over the document from the right edge, never wider than the window.
    <aside aria-label="Comments" className="absolute inset-y-0 right-0 z-30 flex w-[340px] max-w-full shrink-0 overflow-hidden bg-background shadow-lg md:static md:z-auto md:bg-transparent md:shadow-none">
      <div className="w-px shrink-0" style={{ background: 'var(--brass-hairline-v)' }} />
      {/* The scrolling list ends with the space under the Chat button. */}
      <div className={`min-w-0 flex-1 overflow-y-auto ${CHAT_SPACE}`}>
        {/* One head for the list and for one thread, so the step buttons stay mounted and keep the focus (REQ-14). */}
        {draft === null && (
          <div className="flex flex-col gap-1 px-4 pb-3 pt-4">
            <div className="flex items-center gap-1">
              <h2 className="m-0 mr-auto text-sm font-semibold">Comments</h2>
              {stepping && (
                <>
                  <button
                    type="button"
                    aria-label="Previous open comment"
                    title="Previous open comment"
                    disabled={stepDisabled}
                    onClick={() => onStep('previous')}
                    className={`${iconButton} disabled:cursor-default disabled:opacity-50`}
                  >
                    <ArrowUp size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Next open comment"
                    title="Next open comment"
                    disabled={stepDisabled}
                    onClick={() => onStep('next')}
                    className={`${iconButton} disabled:cursor-default disabled:opacity-50`}
                  >
                    <ArrowDown size={16} aria-hidden="true" />
                  </button>
                </>
              )}
              {onDismiss !== undefined && (
                <button type="button" aria-label="Close comments" onClick={onDismiss} className={`${iconButton} md:hidden`}>
                  <X size={18} aria-hidden="true" />
                </button>
              )}
            </div>
            {stepping && (
              <p role="status" className="m-0 text-[12px] text-muted-foreground">
                {placeText(place)}
              </p>
            )}
          </div>
        )}
        {draft !== null && onDismiss !== undefined && (
          <div className="flex justify-end px-2 pt-2 md:hidden">
            <button type="button" aria-label="Close comments" onClick={onDismiss} className={iconButton}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        )}
        {draft !== null ? (
          <Draft anchor={draft.anchor} onCancel={() => onCancelDraft?.()} onSubmit={(b) => onSubmitDraft?.(b)} />
        ) : selected !== undefined ? (
          <SingleThread
            key={selected.key}
            item={selected}
            self={self}
            reply={replies[selected.key] ?? ''}
            onReplyText={(b) => setReply(selected.key, b)}
            onEditChanged={setEditChanged}
            onClose={onClose}
            onReply={(b) => onReply?.(selected.key, b)}
            onSetStatus={(st) => onSetStatus?.(selected.key, st)}
            onEdit={(i, b, was) => onEdit?.(selected.key, i, b, was) ?? 'failed'}
            onDelete={() => onDelete?.(selected.key)}
          />
        ) : (
          <ThreadList threads={threads} onOpen={onOpen} onAdd={() => onAdd?.()} canAdd={canAdd} />
        )}
      </div>
    </aside>
  );
}

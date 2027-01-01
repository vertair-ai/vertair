import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setCsrfToken } from '../platform/api';
import { mockApi } from '../testing/mockApi';
import { ChatPanel } from './ChatPanel';
import { mockChat } from './mockChat';
import { CHAT_ENDED, MESSAGE_LOST, START_LOST, useChat } from './useChat';
import { useReportOpen, type OpenThing } from './openThing';
import type { Reference } from './reference';

const UUID_FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The reference of the page that jsdom shows when no test sets the address (Chat on every page, REQ-07). */
const OVERVIEW = { page: 'Overview', address: '#/overview' };

/** The hook against a mock of Core's chat routes, with the CSRF token that the page's start would have set. */
function setup(options: { repos?: string[]; limit?: number } = {}) {
  const api = mockApi({ repos: options.repos });
  const chat = mockChat(api, options);
  setCsrfToken('tok');
  return { api, chat };
}

/** The bodies of the message posts, in order. */
const messageBodies = (api: ReturnType<typeof mockApi>) =>
  api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages')).map((r) => JSON.parse(String(r.body)) as { id: string; text: string; reference?: Reference });

/** The panel as a view holds it: the view calls the hook and passes its value. */
function Panel() {
  return <ChatPanel chat={useChat()} />;
}

async function mounted(project?: string) {
  const hook = renderHook(() => useChat(project));
  await waitFor(() => expect(hook.result.current.sessions).not.toBeNull());
  return hook;
}

async function type(hook: Awaited<ReturnType<typeof mounted>>, text: string) {
  act(() => hook.result.current.setText(text));
}

async function send(hook: Awaited<ReturnType<typeof mounted>>) {
  await act(() => hook.result.current.send());
}

describe('the first "Send" starts the chat (REQ-05)', () => {
  it('starts a chat and then sends the message to it, and the box empties once Core answered 202', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    expect(chat.calls).toEqual(['GET /api/chat/sessions']);
    await type(hook, '  Summarise the doc ');
    await send(hook);
    const id = [...chat.sessions.keys()][0];
    expect(chat.calls).toEqual(['GET /api/chat/sessions', 'POST /api/chat/sessions', `POST /api/chat/sessions/${id}/messages`]);
    expect(messageBodies(api)).toEqual([{ id: expect.stringMatching(UUID_FORM), text: 'Summarise the doc', reference: OVERVIEW }]);
    expect(hook.result.current.open?.sessionId).toBe(id);
    expect(hook.result.current.text).toBe('');
    expect(hook.result.current.refusal).toBeNull();
    expect(chat.messages).toEqual(['Summarise the doc']);
  });

  it('sends on a page without a secure context, where the browser has no crypto.randomUUID', async () => {
    const { api } = setup();
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const hook = await mounted();
    await type(hook, 'Hello');
    await send(hook);
    expect(messageBodies(api)).toEqual([{ id: expect.stringMatching(UUID_FORM), text: 'Hello', reference: OVERVIEW }]);
    expect(hook.result.current.sending).toBe(false);
    vi.unstubAllGlobals();
  });

  it('starts nothing on opening, or on a send with an empty box', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, '   ');
    await send(hook);
    expect(chat.calls).toEqual(['GET /api/chat/sessions']);
  });

  it.each([
    ['409', 409, 'You already have 2 chat sessions; end one first.'],
    ['503', 503, 'The chat service did not answer in time.'],
  ])('keeps the text and shows the reason when the start is refused with %s', async (_n, status, reason) => {
    const { chat } = setup();
    const hook = await mounted();
    chat.refuseNext('start', status, { error: reason });
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe(reason);
    expect(hook.result.current.text).toBe('Hello');
    expect(hook.result.current.open).toBeNull();
    expect(chat.messages).toEqual([]);
  });

  it('reads the list again and keeps the text when the answer to the start is lost', async () => {
    const { chat } = setup();
    const hook = await mounted();
    chat.loseNext('start');
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe(START_LOST);
    expect(hook.result.current.text).toBe('Hello');
    expect(hook.result.current.open).toBeNull();
    await waitFor(() => expect(chat.calls.filter((c) => c === 'GET /api/chat/sessions')).toHaveLength(2));
    // The chat did start, and the list that was read again holds it; no message was sent.
    await waitFor(() => expect(hook.result.current.sessions?.map((s) => s.sessionId)).toEqual([...chat.sessions.keys()]));
    expect(chat.messages).toEqual([]);
  });
});

describe('the message\'s id (REQ-05)', () => {
  it('sends the same id again when it repeats a send after a lost answer, and Core starts one turn', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    chat.loseNext('message');
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe(MESSAGE_LOST);
    expect(hook.result.current.text).toBe('Hello');
    await send(hook);
    const [, lost, repeat] = messageBodies(api);
    expect(repeat).toEqual(lost);
    expect(repeat.id).toMatch(UUID_FORM);
    // Core accepted the first post; the repeat started no second turn and wrote no second event.
    expect(chat.messages).toEqual(['first', 'Hello']);
    expect(hook.result.current.text).toBe('');
    expect(hook.result.current.refusal).toBeNull();
    await waitFor(() => expect(hook.result.current.transcript.entries.filter((e) => e.kind === 'user')).toHaveLength(2));
  });

  it('makes a new id once Core answered 202, and when the person changes the text', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'one');
    await send(hook);
    chat.refuseNext('message', 503, { error: 'Chat is unavailable.' });
    await type(hook, 'two');
    await send(hook);
    await type(hook, 'two, changed');
    await send(hook);
    const ids = messageBodies(api).map((b) => b.id);
    expect(new Set(ids).size).toBe(3);
  });
});

describe('what the panel shows (REQ-05)', () => {
  it('shows the person\'s message when its user event arrives in the stream, with the id it was sent with', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'Hello');
    await send(hook);
    const [{ id }] = messageBodies(api);
    await waitFor(() => expect(hook.result.current.transcript.entries).toEqual([{ kind: 'user', id, text: 'Hello', reference: OVERVIEW }]));
    expect(hook.result.current.transcript.running).toBe(true);
    // The stream holds it, so a reopened chat shows it too.
    const session = [...chat.sessions.values()][0];
    expect(session.events.map((e) => e.fields)).toEqual([{ type: 'user', id, text: 'Hello', reference: JSON.stringify(OVERVIEW) }]);
  });

  it.each([
    ['409', (chat: ReturnType<typeof mockChat>) => chat.refuseNext('message', 409, { error: 'the session is busy' }), 'the session is busy'],
    ['503', (chat: ReturnType<typeof mockChat>) => chat.refuseNext('message', 503, { error: 'Chat is unavailable.' }), 'Chat is unavailable.'],
    ['404', (chat: ReturnType<typeof mockChat>) => chat.sessions.clear(), 'no such session'],
    // The request never reached Core.
    ['a lost connection', () => void vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch')), MESSAGE_LOST],
  ])('keeps a failed message in the box with the reason, for %s, and shows no message for it', async (_n, fail, reason) => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(1));
    fail(chat);
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe(reason);
    expect(hook.result.current.text).toBe('Hello');
    expect(hook.result.current.sendOutcome).toBe('refused');
    expect(chat.messages).toEqual(['first']);
    expect(hook.result.current.transcript.entries.filter((e) => e.kind === 'user')).toHaveLength(1);
  });

  it('shows the same order in two hooks on one chat', async () => {
    const { chat } = setup();
    const a = await mounted();
    const b = await mounted();
    await type(a, 'from a');
    await send(a);
    const session = [...chat.sessions.values()][0];
    act(() => b.result.current.openChat({ sessionId: session.sessionId, repo: session.repo, startedAt: session.startedAt }));
    chat.emit(session.sessionId, { type: 'text', text: 'reply one' });
    await type(b, 'from b');
    await send(b);
    await type(a, 'again from a');
    await send(a);
    chat.emit(session.sessionId, { type: 'turn_end' });
    const kinds = ['user', 'assistant', 'user', 'user', 'turn-end'];
    await waitFor(() => expect(a.result.current.transcript.entries.map((e) => e.kind)).toEqual(kinds));
    await waitFor(() => expect(b.result.current.transcript.entries).toEqual(a.result.current.transcript.entries));
    expect(a.result.current.transcript.entries.filter((e) => e.kind === 'user').map((e) => (e.kind === 'user' ? e.text : ''))).toEqual(['from a', 'from b', 'again from a']);
  });

  it('opens a failed stream again after its last event, and repeats none', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'Hello');
    await send(hook);
    const session = [...chat.sessions.values()][0];
    chat.emit(session.sessionId, { type: 'text', text: 'one ' });
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(2));
    const stream = chat.streams(session.sessionId)[0];
    act(() => stream.drop());
    expect(hook.result.current.reconnecting).toBe(true);
    session.events.push({ id: String(session.events.length + 1), fields: { type: 'text', text: 'two' } });
    chat.reconnect();
    await waitFor(() => expect(hook.result.current.transcript.entries).toEqual([
      { kind: 'user', id: expect.stringMatching(UUID_FORM), text: 'Hello', reference: OVERVIEW },
      { kind: 'assistant', text: 'one two' },
    ]));
    expect(stream.connections).toEqual([null, '2']);
    expect(hook.result.current.reconnecting).toBe(false);
  });
});

describe('waiting messages and the keyboard (REQ-05)', () => {
  it('sends while a turn runs, and each message gets its turn in order', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    const session = [...chat.sessions.values()][0];
    chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await waitFor(() => expect(hook.result.current.transcript.running).toBe(true));
    await type(hook, 'second');
    await send(hook);
    await type(hook, 'third');
    await send(hook);
    expect(chat.messages).toEqual(['first', 'second', 'third']);
    expect(hook.result.current.refusal).toBeNull();
  });

  it.each([
    ['Ctrl+Enter', '{Control>}{Enter}{/Control}'],
    ['Cmd+Enter', '{Meta>}{Enter}{/Meta}'],
  ])('%s sends', async (_n, keys) => {
    const { chat } = setup();
    const user = userEvent.setup();
    render(<Panel />);
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(box, 'By keyboard');
    await user.type(box, keys);
    await waitFor(() => expect(chat.messages).toEqual(['By keyboard']));
    await waitFor(() => expect(box).toHaveValue(''));
    expect(await screen.findByText('By keyboard')).toBeInTheDocument();
  });

  it('Enter alone sends nothing', async () => {
    const { chat } = setup();
    const user = userEvent.setup();
    render(<Panel />);
    const box = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(box, 'Line{Enter}');
    expect(box).toHaveValue('Line\n');
    expect(chat.calls).toEqual(['GET /api/chat/sessions']);
  });
});

describe('the repository (REQ-06)', () => {
  it('reads the repositories from the list, and offers no choice and sends no repo with one', async () => {
    const { api } = setup();
    const hook = await mounted('library');
    expect(hook.result.current.repos).toEqual(['library']);
    await type(hook, 'Hello');
    await send(hook);
    const post = api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post.body))).toEqual({});
  });

  it.each([
    ['the page\'s project when the library has it', 'notes', 'notes'],
    ['the first when the library has no repository of the project\'s name', 'elsewhere', 'library'],
    ['the first with no project', undefined, 'library'],
  ])('preselects %s', async (_n, project, selected) => {
    const { api } = setup({ repos: ['library', 'notes'] });
    const hook = await mounted(project);
    await waitFor(() => expect(hook.result.current.repos).toEqual(['library', 'notes']));
    expect(hook.result.current.repo).toBe(selected);
    await type(hook, 'Hello');
    await send(hook);
    const post = api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post.body))).toEqual({ repo: selected });
  });

  it('keeps the person\'s choice over the project', async () => {
    setup({ repos: ['library', 'notes'] });
    const hook = await mounted('notes');
    await waitFor(() => expect(hook.result.current.repo).toBe('notes'));
    act(() => hook.result.current.setRepo('library'));
    expect(hook.result.current.repo).toBe('library');
  });
});

describe('the end of a chat (REQ-06)', () => {
  it('keeps the messages and the unsent text when the stream shows the chat ended, and the next "Send" starts a new chat', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    const session = [...chat.sessions.values()][0];
    chat.emit(session.sessionId, { type: 'text', text: 'a reply' });
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(2));
    await type(hook, 'unsent');
    chat.vanish(session.sessionId);
    chat.reconnect();
    await waitFor(() => expect(hook.result.current.endedNote).toBe(CHAT_ENDED));
    expect(hook.result.current.open).toBeNull();
    expect(hook.result.current.transcript.entries.map((e) => e.kind)).toEqual(['user', 'assistant']);
    expect(hook.result.current.text).toBe('unsent');
    await send(hook);
    expect(chat.sessions.size).toBe(1);
    const next = [...chat.sessions.values()][0];
    expect(next.sessionId).not.toBe(session.sessionId);
    expect(hook.result.current.open?.sessionId).toBe(next.sessionId);
    expect(hook.result.current.endedNote).toBeNull();
    await waitFor(() => expect(hook.result.current.transcript.entries).toEqual([{ kind: 'user', id: expect.stringMatching(UUID_FORM), text: 'unsent', reference: OVERVIEW }]));
  });

  it('says the chat ended when a send answers 404 and the list no longer holds it', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(1));
    chat.sessions.clear();
    await type(hook, 'Hello');
    await send(hook);
    await waitFor(() => expect(hook.result.current.endedNote).toBe(CHAT_ENDED));
    expect(hook.result.current.text).toBe('Hello');
    expect(hook.result.current.transcript.entries).toHaveLength(1);
    expect(hook.result.current.sessions).toEqual([]);
  });

  it('ends the open chat on "End chat", keeps its messages, and removes it from the list', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    const open = hook.result.current.open!;
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(1));
    await act(() => hook.result.current.end(open));
    expect(chat.sessions.size).toBe(0);
    expect(hook.result.current.sessions).toEqual([]);
    expect(hook.result.current.open).toBeNull();
    expect(hook.result.current.endedNote).toBe(CHAT_ENDED);
    expect(hook.result.current.transcript.entries).toHaveLength(1);
  });

  it('going back to the list ends nothing and clears the conversation', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    await waitFor(() => expect(hook.result.current.transcript.entries).toHaveLength(1));
    act(() => hook.result.current.closeChat());
    expect(hook.result.current.open).toBeNull();
    expect(hook.result.current.endedNote).toBeNull();
    expect(hook.result.current.transcript.entries).toEqual([]);
    expect(chat.sessions.size).toBe(1);
    expect(chat.calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
  });

  it('going back to the list reads it again, so a chat that started elsewhere shows', async () => {
    const { chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    const other = chat.seed();
    act(() => hook.result.current.closeChat());
    await waitFor(() => expect(hook.result.current.sessions?.map((s) => s.sessionId)).toContain(other.sessionId));
    expect(hook.result.current.sessions).toHaveLength(2);
  });

  it('refuses a third chat with Core\'s 409, keeping the text and the two live chats', async () => {
    const { chat } = setup({ limit: 2 });
    chat.seed();
    chat.seed();
    const hook = await mounted();
    await waitFor(() => expect(hook.result.current.sessions).toHaveLength(2));
    await type(hook, 'a third');
    await send(hook);
    expect(hook.result.current.refusal).toBe('You already have 2 chat sessions; end one first.');
    expect(hook.result.current.text).toBe('a third');
    expect(hook.result.current.open).toBeNull();
    expect(chat.sessions.size).toBe(2);
    expect(hook.result.current.sessions).toHaveLength(2);
  });
});

describe('the page reference of each message (Chat on every page, REQ-07)', () => {
  const TASK: OpenThing = { kind: 'work-item', id: 'a2', title: 'Repair the search', type: 'task' };

  /** The hook beside a layer that reports `open`, as the page's modal would. */
  async function mountedWith(open: OpenThing | null) {
    const hook = renderHook(() => {
      useReportOpen('work-item', open);
      return useChat();
    });
    await waitFor(() => expect(hook.result.current.sessions).not.toBeNull());
    return hook;
  }

  it('makes the reference at the press, from the address and the open thing as they are then', async () => {
    const { api } = setup();
    window.location.hash = '#/tasks?project=shop&status=ready';
    const hook = await mountedWith(TASK);
    // A move after the drawing and before the press: the press reads the page as it is.
    window.location.hash = '#/tasks?project=shop&item=a2';
    await type(hook, 'Why is it stuck?');
    await send(hook);
    expect(messageBodies(api)).toEqual([
      { id: expect.stringMatching(UUID_FORM), text: 'Why is it stuck?', reference: { page: 'Tasks', address: '#/tasks?project=shop&item=a2', open: TASK } },
    ]);
  });

  it('sends the same reference with the same id when it repeats a send after a lost answer', async () => {
    const { api, chat } = setup();
    window.location.hash = '#/tasks';
    const hook = await mounted();
    chat.loseNext('message');
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe(MESSAGE_LOST);
    window.location.hash = '#/decisions';
    await send(hook);
    const [lost, repeat] = messageBodies(api);
    expect(lost.reference).toEqual({ page: 'Tasks', address: '#/tasks' });
    expect(repeat).toEqual(lost);
    expect(chat.messages).toEqual(['Hello']);
  });

  it('makes a new message from the present page after a refused start', async () => {
    const { api, chat } = setup();
    window.location.hash = '#/tasks';
    const hook = await mounted();
    chat.refuseNext('start', 409, { error: 'You already have 2 chat sessions; end one first.' });
    await type(hook, 'This is wrong');
    await send(hook);
    window.location.hash = '#/decisions';
    await send(hook);
    expect(messageBodies(api).map((m) => m.reference)).toEqual([{ page: 'Decisions', address: '#/decisions' }]);
  });

  it.each([
    ['a 4xx, with a new id and the present page', 400, true],
    ['a 5xx, with the same id and the same page', 503, false],
  ])('sends again after %s', async (_n, status, renewed) => {
    const { api, chat } = setup();
    window.location.hash = '#/tasks';
    const hook = await mounted();
    chat.refuseNext('message', status, { error: 'refused' });
    await type(hook, 'This is wrong');
    await send(hook);
    expect(hook.result.current.refusal).toBe('refused');
    window.location.hash = '#/decisions';
    await send(hook);
    const [refused, again] = messageBodies(api);
    expect(refused.reference).toEqual({ page: 'Tasks', address: '#/tasks' });
    if (renewed) {
      expect(again.id).not.toBe(refused.id);
      expect(again.reference).toEqual({ page: 'Decisions', address: '#/decisions' });
    } else expect(again).toEqual(refused);
  });

  it('after "Remove" sends the next message with no key `reference`, and the one after it with the key', async () => {
    const { api } = setup();
    const hook = await mounted();
    expect(hook.result.current.referenceRemoved).toBe(false);
    act(() => hook.result.current.removeReference());
    expect(hook.result.current.referenceRemoved).toBe(true);
    await type(hook, 'without');
    await send(hook);
    // Core accepted the message, so the line is back.
    expect(hook.result.current.referenceRemoved).toBe(false);
    await type(hook, 'with');
    await send(hook);
    const [without, withRef] = messageBodies(api);
    expect(Object.keys(without)).toEqual(['id', 'text']);
    expect(withRef.reference).toEqual(OVERVIEW);
    await waitFor(() => expect(hook.result.current.transcript.entries.filter((e) => e.kind === 'user')).toHaveLength(2));
    const [first, second] = hook.result.current.transcript.entries;
    expect(first).toEqual({ kind: 'user', id: without.id, text: 'without' });
    expect(second).toEqual({ kind: 'user', id: withRef.id, text: 'with', reference: OVERVIEW });
  });

  it('keeps the line away after a failed message, and the repeat also goes without the reference', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    act(() => hook.result.current.removeReference());
    chat.refuseNext('message', 503, { error: 'The chat service did not answer in time.' });
    await type(hook, 'Hello');
    await send(hook);
    expect(hook.result.current.refusal).toBe('The chat service did not answer in time.');
    expect(hook.result.current.referenceRemoved).toBe(true);
    await send(hook);
    expect(hook.result.current.referenceRemoved).toBe(false);
    const [, refused, repeat] = messageBodies(api);
    expect('reference' in refused).toBe(false);
    expect(repeat).toEqual(refused);
  });

  it('gives the same words a new id after "Remove" was pressed while the first message was on its way', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'Go on');
    await act(async () => {
      const sent = hook.result.current.send();
      hook.result.current.removeReference();
      await sent;
    });
    await type(hook, 'Go on');
    await send(hook);
    const [first, second] = messageBodies(api);
    expect(first.reference).toEqual(OVERVIEW);
    expect(second.id).not.toBe(first.id);
    expect('reference' in second).toBe(false);
    expect(chat.messages).toEqual(['Go on', 'Go on']);
  });

  it('takes the reference out of a message that waits for its repeat, with the same id', async () => {
    const { api, chat } = setup();
    const hook = await mounted();
    await type(hook, 'first');
    await send(hook);
    chat.loseNext('message');
    await type(hook, 'Hello');
    await send(hook);
    act(() => hook.result.current.removeReference());
    await send(hook);
    const [, lost, repeat] = messageBodies(api);
    expect(lost.reference).toEqual(OVERVIEW);
    expect(repeat).toEqual({ id: lost.id, text: 'Hello' });
  });
});

import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import type { WorkItem } from '../platform/workItems';

/** The page at `hash`, with the chat panel opened by its button (Chat on every page, REQ-02). */
async function renderOpen(hash: string) {
  const user = renderApp(hash);
  await user.click(await screen.findByRole('button', { name: 'Chat' }));
  return user;
}
import { FakeEventSource, mockChat } from './mockChat';

/** Chat Panel REQ-01, through the whole page against a mock of Core's chat routes (the contract's routes and statuses). */
async function setup(options: { repos?: string[]; limit?: number; before?: (api: ReturnType<typeof mockApi>) => void } = {}) {
  const repos = options.repos ?? ['library'];
  const api = mockApi({ repos, files: Object.fromEntries(repos.map((r) => [`git/${r}/docs/a.md`, '# A\n'])) });
  // A hook on the requests that runs before the chat mock answers them.
  options.before?.(api);
  const chat = mockChat(api, { repos, limit: options.limit });
  const user = await renderOpen('#/documents?list=folders');
  const panel = await screen.findByRole('region', { name: 'Chat' });
  return { api, chat, user, panel };
}

const message = () => screen.getByRole('textbox', { name: 'Message' });

/** The first "Send" with no chat open starts a chat and sends `text` to it; the chat is then open. */
async function startAndOpen(env: Awaited<ReturnType<typeof setup>>, text = 'Hello') {
  const before = env.chat.messages.length;
  await env.user.type(message(), text);
  await env.user.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByRole('log', { name: 'Conversation' });
  await waitFor(() => expect(env.chat.messages.length).toBe(before + 1));
  await waitFor(() => expect(message()).toHaveValue(''));
  return [...env.chat.sessions.values()][env.chat.sessions.size - 1];
}

describe('the Chat panel (REQ-01)', () => {
  it('stands in the Chat dock, outside the left panel of Documents', async () => {
    const { panel } = await setup();
    expect(screen.getByRole('dialog', { name: 'Chat' })).toContainElement(panel);
    const left = screen.getByRole('complementary', { name: 'Library' });
    expect(left).not.toContainElement(panel);
    expect(await within(left).findByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  });

  it('offers the message box for a new chat with no "Start session", and "Stop" during a turn and "End chat" once a chat is open', async () => {
    const env = await setup();
    expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull();
    expect(message()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'End chat' })).toBeNull();
    const session = await startAndOpen(env);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    // The message's user event started the turn.
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    // "Stop" stands only during a turn.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
    expect(screen.getByRole('button', { name: 'End chat' })).toBeInTheDocument();
    expect(session.repo).toBe('library');
  });

  it('starts with no repo when the library has one repository, and names the chosen one when it has several', async () => {
    const one = await setup();
    await startAndOpen(one);
    const post = one.api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post.body))).toEqual({});
    expect(post.headers.get('X-CSRFToken')).toBe('tok');
    cleanup();

    const two = await setup({ repos: ['library', 'notes'] });
    await two.user.selectOptions(screen.getByRole('combobox', { name: 'Repository' }), 'notes');
    await startAndOpen(two);
    const post2 = two.api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post2.body))).toEqual({ repo: 'notes' });
  });

  it('sends a prompt and shows the streamed reply before the turn finishes', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'Summarise the doc');
    expect(env.chat.messages).toEqual(['Summarise the doc']);
    expect(message()).toHaveValue('');
    // The person's message is drawn from its user event in the stream.
    expect(session.events[0].fields).toMatchObject({ type: 'user', text: 'Summarise the doc' });
    expect(screen.getByText('Summarise the doc')).toBeInTheDocument();

    env.chat.emit(session.sessionId, { type: 'text', text: 'The doc ' });
    expect(await screen.findByText('The doc')).toBeInTheDocument();
    // The reply shows while the turn is still running.
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    env.chat.emit(session.sessionId, { type: 'text', text: 'is short.' });
    expect(await screen.findByText('The doc is short.')).toBeInTheDocument();
    expect(screen.queryByText('Turn finished.')).toBeNull();

    env.chat.emit(session.sessionId, { type: 'tool_use', name: 'read_file', input: '{"path":"a.md"}' });
    expect(await screen.findByText('Tool: read_file')).toBeInTheDocument();
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    expect(await screen.findByText('Turn finished.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('shows a Markdown reply formatted, with HTML in it as characters, and the person\'s prompt as plain text', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'Plain **prompt**');
    act(() => env.chat.emit(session.sessionId, { type: 'text', text: '## Summary\n\n- one **bold** point\n- the `code` span\n\nbefore <script>alert(1)</script> after' }));
    act(() => env.chat.emit(session.sessionId, { type: 'turn_end' }));
    await screen.findByText('Turn finished.');

    const log = screen.getByRole('log', { name: 'Conversation' });
    const reply = log.querySelector<HTMLElement>('[data-entry="assistant"]')!;
    // The live preview styles the text once the view has measured it, a moment after the text itself shows.
    const shown = await waitFor(() => {
      const c = reply.querySelector<HTMLElement>('.cm-content')!;
      expect(c.textContent).toContain('Summary');
      expect(c.textContent).not.toContain('**');
      expect(c.textContent).not.toContain('`');
      return c;
    });
    expect(shown.textContent).not.toContain('##');
    expect(shown.textContent).not.toContain('**');
    expect(shown.textContent).not.toContain('`');
    expect(within(shown).getByText('bold')).toBeInTheDocument();
    expect(within(shown).getByText('code')).toBeInTheDocument();
    // The heading, the bold text and the code span are styled, and the list's items are list lines.
    expect(within(shown).getByText('Summary').closest('.cm-heading-2')).not.toBeNull();
    expect(shown.querySelectorAll('.cm-bullet')).toHaveLength(2);
    expect(within(shown).getByText('bold').closest('.cm-strong')).not.toBeNull();
    expect(within(shown).getByText('code').closest('.cm-code')).not.toBeNull();
    // HTML appears as characters and creates no element.
    expect(log.querySelector('script')).toBeNull();
    expect(shown.textContent).toContain('<script>alert(1)</script>');
    // The person's own prompt stays plain text.
    const prompt = log.querySelector<HTMLElement>('[data-entry="user"]')!;
    expect(prompt.tagName).toBe('P');
    expect(prompt).toHaveTextContent('Plain **prompt**');
    expect(prompt.querySelector('.cm-content')).toBeNull();
  });

  it('draws a web address in a reply as a link that a click opens', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    act(() => env.chat.emit(session.sessionId, { type: 'text', text: 'See [the guide](https://example.com/guide).' }));
    const log = screen.getByRole('log', { name: 'Conversation' });
    expect(await within(log).findByRole('link', { name: 'the guide' })).toHaveAttribute('href', 'https://example.com/guide');
  });

  it('a reply streamed in many quick chunks ends on its whole text in one editor view', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    const words = Array.from({ length: 40 }, (_, i) => `w${i}`);
    for (const w of words) act(() => env.chat.emit(session.sessionId, { type: 'text', text: `${w} ` }));
    const reply = screen.getByRole('log', { name: 'Conversation' }).querySelector<HTMLElement>('[data-entry="assistant"]')!;
    await waitFor(() => expect(reply.querySelector('.cm-content')!.textContent!.trim()).toBe(words.join(' ')));
    expect(reply.querySelectorAll('.cm-editor')).toHaveLength(1);
  });

  it('scrolls to the end again after a chunk that arrived inside the waiting time is drawn', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    const log = screen.getByRole('log', { name: 'Conversation' });
    // jsdom lays nothing out, so each scroll records the reply's drawn text at that moment.
    const scrolls: string[] = [];
    const drawn = () => log.querySelector('[data-entry="assistant"] .cm-content')?.textContent ?? '';
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => 0, set: () => void scrolls.push(drawn()) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      act(() => env.chat.emit(session.sessionId, { type: 'text', text: 'first ' }));
      act(() => env.chat.emit(session.sessionId, { type: 'text', text: 'second ' }));
      // This chunk arrives inside the waiting time after the drawing of "second", so it is drawn later.
      act(() => env.chat.emit(session.sessionId, { type: 'text', text: 'third' }));
      expect(drawn()).not.toContain('third');
      const before = scrolls.length;
      act(() => vi.advanceTimersByTime(200));
      expect(drawn()).toContain('first second third');
      expect(scrolls.slice(before).some((text) => text.includes('third'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the current turn on "Stop", and the chat stays live and takes a prompt', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'First');
    env.chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await screen.findByText('working');

    await env.user.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(env.chat.interrupts).toBe(1));
    const call = env.api.requests.find((r) => r.path.endsWith('/interrupt'))!;
    expect(call.method).toBe('POST');
    expect(call.headers.get('X-CSRFToken')).toBe('tok');
    env.chat.emit(session.sessionId, { type: 'turn_end', reason: 'interrupted' });
    expect(await screen.findByText('Turn interrupted.')).toBeInTheDocument();

    // "Stop" did not end the chat: it is live, open, and takes a prompt.
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'End chat' })).toBeInTheDocument();
    expect(screen.queryByText('This chat has ended.')).toBeNull();
    expect(env.chat.sessions.has(session.sessionId)).toBe(true);
    await env.user.type(message(), 'Second');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.messages).toEqual(['First', 'Second']));
  });

  it('"End chat" ends the chat and removes it from the list, and its messages stay with "This chat has ended."', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    const stream = env.chat.streams(session.sessionId)[0];
    await env.user.click(screen.getByRole('button', { name: 'End chat' }));

    expect(await screen.findByText('This chat has ended.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Live chats' })).toBeNull();
    expect(within(screen.getByRole('log', { name: 'Conversation' })).getByText('Hello')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End chat' })).toBeNull();
    expect(message()).toHaveAttribute('placeholder', 'A message starts a new chat');
    const del = env.api.requests.find((r) => r.method === 'DELETE')!;
    expect(del.path).toBe(`/api/chat/sessions/${session.sessionId}`);
    expect(del.headers.get('X-CSRFToken')).toBe('tok');
    expect(stream.readyState).toBe(2);
    // Core's own list no longer holds it.
    const listed = await (await fetch('/api/chat/sessions')).json();
    expect(listed).toEqual({ sessions: [], repos: ['library'] });
  });

  it('lists a live session after a reload, and reopening it shows its events from the first', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'Earlier reply.' });
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    await screen.findByText('Earlier reply.');

    // The page reloads: the panel is new, the session is still live in Core.
    cleanup();
    FakeEventSource.instances.length = 0;
    await renderOpen('#/documents');
    const item = within(await screen.findByRole('list', { name: 'Live chats' })).getByRole('listitem');
    expect(item).toHaveTextContent('library');
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();

    await env.user.click(within(item).getByRole('button', { name: /^Open chat/ }));
    expect(await screen.findByText('Earlier reply.')).toBeInTheDocument();
    expect(await screen.findByText('Turn finished.')).toBeInTheDocument();
    expect(env.chat.streams()[0].connections).toEqual([null]);
  });

  it('lists several sessions and opens or ends each one on its own', async () => {
    const env = await setup();
    const a = env.chat.seed();
    const b = env.chat.seed();
    cleanup();
    await renderOpen('#/documents');
    const items = within(await screen.findByRole('list', { name: 'Live chats' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    env.chat.emit(b.sessionId, { type: 'text', text: 'from b' });
    await env.user.click(within(items[1]).getByRole('button', { name: /^Open chat/ }));
    expect(await screen.findByText('from b')).toBeInTheDocument();
    // An open chat hides the list; "All chats" leads back to it and ends nothing.
    expect(screen.queryByRole('list', { name: 'Live chats' })).toBeNull();
    await env.user.click(screen.getByRole('button', { name: 'All chats' }));
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();
    expect(env.chat.calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
    const again = within(screen.getByRole('list', { name: 'Live chats' })).getAllByRole('listitem');
    await env.user.click(within(again[0]).getByRole('button', { name: /^End chat/ }));
    await waitFor(() => expect(env.chat.sessions.has(a.sessionId)).toBe(false));
    // The other chat stays listed, and opens again with its events.
    const left = within(screen.getByRole('list', { name: 'Live chats' })).getAllByRole('listitem');
    expect(left.map((li) => li.getAttribute('data-session'))).toEqual([b.sessionId]);
    await env.user.click(within(left[0]).getByRole('button', { name: /^Open chat/ }));
    expect(await screen.findByText('from b')).toBeInTheDocument();
  });

  it.each([
    ['409', 409, { error: 'You already have 2 chat sessions; end one first.' }, 'You already have 2 chat sessions; end one first.'],
    ['503', 503, { error: 'The chat service did not answer in time.' }, 'The chat service did not answer in time.'],
    ['404', 404, { error: 'no such repository' }, 'no such repository'],
  ])('shows Core\'s reason when the start of a first message is refused with %s, and keeps the text', async (_n, status, body, reason) => {
    const env = await setup();
    env.chat.refuseNext('start', status, body);
    await env.user.type(message(), 'Hello');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();
    expect(message()).toHaveValue('Hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(env.chat.messages).toEqual([]);
  });

  it('refuses a third session through Core\'s limit and shows the reason it gives', async () => {
    const env = await setup({ limit: 1 });
    await startAndOpen(env);
    // Back to the list, where the message box is for a new chat.
    await env.user.click(screen.getByRole('button', { name: 'All chats' }));
    await env.user.type(message(), 'Another');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have 1 chat sessions; end one first.');
    expect(message()).toHaveValue('Another');
    expect(env.chat.sessions.size).toBe(1);
  });

  it('shows "Starting" while the start waits, and disables a second send', async () => {
    const env = await setup();
    const release = env.chat.holdStart();
    await env.user.type(message(), 'Hello');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeDisabled();
    release();
    await screen.findByRole('log', { name: 'Conversation' });
    await waitFor(() => expect(env.chat.messages).toEqual(['Hello']));
  });

  it('resumes a dropped stream after the last event it saw, and repeats none', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'one ' });
    await screen.findByText('one');
    const stream = env.chat.streams(session.sessionId)[0];
    const seen = String(session.events.length);
    act(() => stream.drop());
    expect(await screen.findByText('Reconnecting…')).toBeInTheDocument();
    // The agent writes while the connection is down.
    session.events.push({ id: String(session.events.length + 1), fields: { type: 'text', text: 'two ' } });
    session.events.push({ id: String(session.events.length + 1), fields: { type: 'text', text: 'three' } });
    env.chat.reconnect();
    expect(await screen.findByText('one two three')).toBeInTheDocument();
    expect(stream.connections).toEqual([null, seen]);
    expect(screen.getAllByText('Hello')).toHaveLength(1);
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  it('says "This chat has ended." when the stream answers 404, and keeps the messages and the unsent text', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'hello' });
    await screen.findByText('hello');
    await env.user.type(message(), 'not sent yet');
    env.chat.vanish(session.sessionId);
    env.chat.reconnect();
    expect(await screen.findByText('This chat has ended.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Live chats' })).toBeNull());
    const log = screen.getByRole('log', { name: 'Conversation' });
    expect(within(log).getByText('Hello')).toBeInTheDocument();
    expect(within(log).getByText('hello')).toBeInTheDocument();
    expect(message()).toHaveValue('not sent yet');
    // The box is now for a new chat.
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.messages).toEqual(['Hello', 'not sent yet']));
    expect(env.chat.sessions.size).toBe(1);
    expect(env.chat.sessions.has(session.sessionId)).toBe(false);
    await waitFor(() => expect(screen.queryByText('This chat has ended.')).toBeNull());
    expect(screen.queryByText('hello')).toBeNull();
  });

  it.each([
    ['503 (Redis down)', 503, { error: 'Chat is unavailable.' }],
    ['400', 400, { error: 'bad request' }],
  ])('keeps a live session listed when its stream answers %s, and opening it again retries', async (_n, status, body) => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'hello' });
    await screen.findByText('hello');
    env.chat.refuseNext('events', status, body);
    act(() => env.chat.streams(session.sessionId)[0].drop());
    env.chat.reconnect();
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read. Open it again to retry.");
    // Core's list still holds the session, so the panel does too, and says nothing about it ending.
    const item = within(screen.getByRole('list', { name: 'Live chats' })).getByRole('listitem');
    expect(item).toHaveAttribute('data-session', session.sessionId);
    expect(screen.queryByText('This chat has ended.')).toBeNull();
    expect(env.chat.sessions.has(session.sessionId)).toBe(true);
    // Opening it again connects afresh and shows its events from the first.
    await env.user.click(within(item).getByRole('button', { name: /^Open chat/ }));
    expect(await screen.findByText('hello')).toBeInTheDocument();
    expect(env.chat.streams(session.sessionId)).toHaveLength(2);
    // The retry worked, so the alert that asked for it is gone.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText("The session's events could not be read. Open it again to retry.")).toBeNull();
  });

  it('keeps the session listed and shows both errors when the stream and the list read both fail', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.refuseNext('events', 503, { error: 'Chat is unavailable.' });
    env.chat.refuseNext('list', 503, { error: 'Chat is unavailable.' });
    act(() => env.chat.streams(session.sessionId)[0].drop());
    env.chat.reconnect();
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read. Open it again to retry.");
    expect(screen.getByText('Chat is unavailable.')).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Live chats' })).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-session'))).toEqual([session.sessionId]);
    expect(screen.queryByText('This chat has ended.')).toBeNull();
  });

  it('keeps a reopened session listed when its first connection is refused with 503', async () => {
    const env = await setup();
    const session = env.chat.seed();
    cleanup();
    await renderOpen('#/documents');
    const item = within(await screen.findByRole('list', { name: 'Live chats' })).getByRole('listitem');
    env.chat.refuseNext('events', 503, { error: 'Chat is unavailable.' });
    await env.user.click(within(item).getByRole('button', { name: /^Open chat/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read.");
    expect(within(screen.getByRole('list', { name: 'Live chats' })).getByRole('listitem')).toHaveAttribute('data-session', session.sessionId);
  });

  it('shows an error event from the session in the conversation', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'error', message: 'the tool crashed' });
    expect(await screen.findByRole('alert')).toHaveTextContent('the tool crashed');
  });

  it('shows Core\'s refusal of a message and refreshes the list when the session is gone', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.sessions.delete(session.sessionId);
    await env.user.type(message(), 'hello?');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no such session');
    // The list read again lacks the chat, so it ended.
    expect(await screen.findByText('This chat has ended.')).toBeInTheDocument();
    // The text stays for the person to copy; nothing was sent.
    expect(message()).toHaveValue('hello?');
    expect(env.chat.messages).toEqual(['Hello']);
  });

  it('tells the person when the session list cannot be read (Redis down)', async () => {
    const api = mockApi({});
    const chat = mockChat(api, {});
    const user = renderApp('#/documents');
    const button = await screen.findByRole('button', { name: 'Chat' });
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.refuseNext('list', 503, { error: 'Chat is unavailable.' });
    await user.click(button);
    expect(await screen.findByText('Chat is unavailable.')).toBeInTheDocument();
    expect(message()).toBeEnabled();
  });

  it('uses only Core\'s chat routes for the whole flow', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'x');
    env.chat.emit(session.sessionId, { type: 'text', text: 'y' });
    await env.user.click(screen.getByRole('button', { name: 'Stop' }));
    await env.user.click(screen.getByRole('button', { name: 'End chat' }));
    await waitFor(() => expect(env.chat.sessions.size).toBe(0));
    const id = session.sessionId;
    expect(env.chat.calls).toEqual([
      // The page's load and the opening of the panel each read the list.
      'GET /api/chat/sessions',
      'GET /api/chat/sessions',
      'POST /api/chat/sessions',
      `POST /api/chat/sessions/${id}/messages`,
      `POST /api/chat/sessions/${id}/interrupt`,
      `DELETE /api/chat/sessions/${id}`,
    ]);
    // The stream is opened by the browser's EventSource at the events route.
    expect(env.chat.streams().map((s) => s.url)).toEqual([`/api/chat/sessions/${id}/events`]);
  });
});


describe('the repository and the focus mark (REQ-02, REQ-06)', () => {
  const combo = () => screen.queryByRole('combobox', { name: 'Repository' });

  it('offers no choice of repository with one, and a choice of the library\'s repositories with two', async () => {
    await setup();
    expect(combo()).toBeNull();
    cleanup();
    await setup({ repos: ['library', 'notes'] });
    await waitFor(() => expect(combo()).not.toBeNull());
    expect(within(combo()!).getAllByRole('option').map((o) => o.textContent)).toEqual(['library', 'notes']);
    // Documents names no project, so the first is preselected.
    expect(combo()).toHaveValue('library');
  });

  it('hides the choice while a chat is open, and shows the open chat\'s repository', async () => {
    const env = await setup({ repos: ['library', 'notes'] });
    await env.user.selectOptions(await screen.findByRole('combobox', { name: 'Repository' }), 'notes');
    await startAndOpen(env);
    expect(combo()).toBeNull();
    expect(within(env.panel).getByText('notes')).toBeInTheDocument();
  });

  it('marks the message box for the focus when no chat is listed', async () => {
    const { panel } = await setup();
    await waitFor(() => expect(panel.querySelectorAll('[data-chat-focus]')).toHaveLength(1));
    expect(panel.querySelector('[data-chat-focus]')).toBe(message());
  });

  it('marks the list\'s first control for the focus when the list shows first, and the box once a chat is open', async () => {
    const env = await setup();
    env.chat.seed();
    env.chat.seed();
    cleanup();
    await renderOpen('#/documents');
    const items = within(await screen.findByRole('list', { name: 'Live chats' })).getAllByRole('listitem');
    const panel = screen.getByRole('region', { name: 'Chat' });
    expect([...panel.querySelectorAll('[data-chat-focus]')]).toEqual([within(items[0]).getByRole('button', { name: /^Open chat/ })]);
    await env.user.click(within(items[0]).getByRole('button', { name: /^Open chat/ }));
    await waitFor(() => expect([...panel.querySelectorAll('[data-chat-focus]')]).toEqual([message()]));
  });

  it('refuses a third chat with Core\'s 409 from the list, and keeps both live chats listed', async () => {
    const env = await setup({ limit: 2 });
    env.chat.seed();
    env.chat.seed();
    cleanup();
    await renderOpen('#/documents');
    await screen.findByRole('list', { name: 'Live chats' });
    await env.user.type(message(), 'A third');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have 2 chat sessions; end one first.');
    expect(message()).toHaveValue('A third');
    expect(within(screen.getByRole('list', { name: 'Live chats' })).getAllByRole('listitem')).toHaveLength(2);
    expect(env.chat.sessions.size).toBe(2);
  });
});

describe('the keyboard focus after a request (build brief 12, X35)', () => {
  const sendButton = () => screen.getByRole('button', { name: 'Send' });
  const stopButton = () => screen.getByRole('button', { name: 'Stop' });
  /** jsdom leaves the focus on a button that becomes disabled; a browser does not. Each test blurs it while the request runs. */
  const blurWhile = (method: string, path: RegExp) => (api: ReturnType<typeof mockApi>) =>
    api.on((req) => {
      if (req.method === method && path.test(req.path)) (document.activeElement as HTMLElement | null)?.blur();
      return undefined;
    });
  const START = /^\/api\/chat\/sessions$/;
  const MESSAGE = /\/messages?$/;
  const INTERRUPT = /\/interrupt$/;

  it('takes no focus while closed, and gives it to the message box only when the person opens the panel (REQ-02)', async () => {
    const api = mockApi({});
    mockChat(api, {});
    const user = renderApp('#/documents?list=folders');
    const open = await screen.findByRole('button', { name: 'Chat' });
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/chat/sessions')).toBe(true));
    expect(document.activeElement).toBe(document.body);
    await user.click(open);
    expect(message()).toHaveFocus();
  });

  it('after a refused start of a first message the text is still there and the focus is on "Send"', async () => {
    const env = await setup({ before: blurWhile('POST', START) });
    env.chat.refuseNext('start', 409, { error: 'You already have 3 chat sessions; end one first.' });
    await env.user.type(message(), 'Hello');
    await env.user.click(sendButton());
    expect(await within(env.panel).findByRole('alert')).toHaveTextContent('You already have 3 chat sessions');
    expect(message()).toHaveValue('Hello');
    await waitFor(() => expect(sendButton()).toHaveFocus());
  });

  it('after a first message started a chat the focus is in the field', async () => {
    const env = await setup({ before: blurWhile('POST', START) });
    await startAndOpen(env);
    await waitFor(() => expect(message()).toHaveFocus());
  });

  it('after a refused "Send" the text is still there and the focus is on "Send"', async () => {
    const env = await setup({ before: blurWhile('POST', MESSAGE) });
    await startAndOpen(env);
    env.chat.refuseNext('message', 409, { error: 'the session is busy' });
    await env.user.type(message(), 'Hello');
    await env.user.click(sendButton());
    expect(await within(env.panel).findByRole('alert')).toHaveTextContent('the session is busy');
    expect(message()).toHaveValue('Hello');
    await waitFor(() => expect(sendButton()).toHaveFocus());
  });

  it('after a sent message the field is empty, "Send" is disabled, and the focus is in the field', async () => {
    const env = await setup({ before: blurWhile('POST', MESSAGE) });
    await startAndOpen(env, 'First');
    await env.user.type(message(), 'Hello');
    await env.user.click(sendButton());
    await waitFor(() => expect(env.chat.messages).toEqual(['First', 'Hello']));
    expect(message()).toHaveValue('');
    expect(sendButton()).toBeDisabled();
    await waitFor(() => expect(message()).toHaveFocus());
  });

  it('after a refused "Stop" the turn still runs and the focus stays on "Stop"', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'First');
    env.chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await screen.findByText('working');
    env.chat.refuseNext('interrupt', 409, { error: 'no turn to interrupt' });
    await env.user.click(stopButton());
    expect(await within(env.panel).findByRole('alert')).toHaveTextContent('no turn to interrupt');
    expect(stopButton()).toBeEnabled();
    expect(stopButton()).toHaveFocus();
  });

  it('when "Stop" was pressed and the turn ends, "Stop" leaves and the focus goes to the field', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'First');
    env.chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await screen.findByText('working');
    await env.user.click(stopButton());
    await waitFor(() => expect(env.chat.interrupts).toBe(1));
    act(() => env.chat.emit(session.sessionId, { type: 'turn_end', reason: 'interrupted' }));
    expect(await screen.findByText('Turn interrupted.')).toBeInTheDocument();
    // The turn's end removes the button, and the focus with it.
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    await waitFor(() => expect(message()).toHaveFocus());
  });

  it('a control that leaves after its press passes the focus on inside the panel', async () => {
    const env = await setup();
    env.chat.seed();
    env.chat.seed();
    cleanup();
    await renderOpen('#/documents');
    const first = async () => within(await screen.findByRole('list', { name: 'Live chats' })).getAllByRole('button', { name: /^Open chat/ })[0];
    await env.user.click(await first());
    await waitFor(() => expect(message()).toHaveFocus());
    await env.user.click(screen.getByRole('button', { name: 'All chats' }));
    await waitFor(async () => expect(await first()).toHaveFocus());
    await env.user.click(screen.getAllByRole('button', { name: /^End chat in/ })[1]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^End chat in/ })).toHaveLength(1));
    expect(await first()).toHaveFocus();
    await env.user.click(screen.getByRole('button', { name: /^End chat in/ }));
    await waitFor(() => expect(message()).toHaveFocus());
  });

  it('a turn that ends without "Stop" pressed does not move the focus', async () => {
    const env = await setup();
    const session = await startAndOpen(env, 'First');
    env.chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await screen.findByText('working');
    // The focus is on the page's body, as a browser leaves it after a disabled button.
    stopButton().focus();
    stopButton().blur();
    act(() => env.chat.emit(session.sessionId, { type: 'turn_end' }));
    expect(await screen.findByText('Turn finished.')).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it('a person who moved to another control while a request ran keeps the focus there', async () => {
    const env = await setup({
      before: (api) =>
        api.on((req) => {
          // The first message, which starts the chat, comes before the chat is listed.
          if (req.method === 'POST' && MESSAGE.test(req.path)) screen.queryByRole('button', { name: 'End chat' })?.focus();
          return undefined;
        }),
    });
    await startAndOpen(env);
    env.chat.refuseNext('message', 409, { error: 'the session is busy' });
    await env.user.type(message(), 'Hello');
    await env.user.click(sendButton());
    await within(env.panel).findByRole('alert');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(screen.getByRole('button', { name: 'End chat' })).toHaveFocus();
  });
});

describe('the page reference above the box and in the conversation (Chat on every page, REQ-07)', () => {
  const TASK: WorkItem = {
    id: 'a2',
    project: 'alpha',
    type: 'task',
    display_name: 'Repair the search',
    status: 'ready',
    assignee_user: null,
    assignee_agent_id: null,
    priority: 0,
  } as WorkItem;

  /** The page at `hash` with one task, and the chat panel open. */
  async function setupAt(hash: string) {
    const api = mockApi({ workItems: [TASK], details: { a2: { description: 'Short.' } } });
    const chat = mockChat(api, {});
    const user = await renderOpen(hash);
    const panel = await screen.findByRole('region', { name: 'Chat' });
    return { api, chat, user, panel };
  }

  const line = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[data-chat-reference]');
  const bodies = (api: ReturnType<typeof mockApi>) =>
    api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages')).map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);

  it('the line follows a move from the Tasks view to an open task, and back', async () => {
    const { panel } = await setupAt('#/tasks?project=alpha');
    expect(line(panel)).toHaveTextContent('About: Tasks');
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await screen.findByRole('dialog', { name: 'Repair the search' });
    await waitFor(() => expect(line(panel)).toHaveTextContent('About: task · Repair the search'));
    act(() => {
      window.location.hash = '#/tasks?project=alpha';
    });
    await waitFor(() => expect(line(panel)).toHaveTextContent('About: Tasks'));
  });

  it('a message after "Remove" has no key `reference` in its request, the line is back once Core accepted it, and the next one has it', async () => {
    const env = await setupAt('#/tasks?project=alpha');
    await env.user.click(within(env.panel).getByRole('button', { name: 'Remove' }));
    expect(line(env.panel)).toBeNull();
    expect(message()).toHaveFocus();
    const session = await startAndOpen(env, 'without');
    expect(line(env.panel)).toHaveTextContent('About: Tasks');
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    await env.user.type(message(), 'with');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.messages).toEqual(['without', 'with']));
    const [without, withRef] = bodies(env.api);
    expect('reference' in without).toBe(false);
    expect(withRef.reference).toEqual({ page: 'Tasks', address: '#/tasks?project=alpha' });
  });

  it('a refused message after "Remove" leaves the line away', async () => {
    const env = await setupAt('#/tasks');
    await startAndOpen(env, 'first');
    await env.user.click(within(env.panel).getByRole('button', { name: 'Remove' }));
    env.chat.refuseNext('message', 503, { error: 'The chat service did not answer in time.' });
    await env.user.type(message(), 'second');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(env.panel).findByRole('alert')).toHaveTextContent('The chat service did not answer in time.');
    expect(line(env.panel)).toBeNull();
  });

  it('after a reload each message still shows its own reference, as a link to its address, in plain words', async () => {
    const env = await setupAt('#/tasks?project=alpha&item=a2');
    await screen.findByRole('dialog', { name: 'Repair the search' });
    await waitFor(() => expect(line(env.panel)).toHaveTextContent('About: task · Repair the search'));
    const session = await startAndOpen(env, 'About this task');
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    // A later message, from another page, with a title that holds markup.
    env.chat.emit(session.sessionId, { type: 'user', id: '00000000-0000-4000-8000-000000000099', text: 'And this one', reference: JSON.stringify({ page: 'Features', address: '#/features?open=row-3', open: { kind: 'feature', id: 'row-3', title: '<b>Bold</b> feature' } }) });

    // The page reloads: the panel is new, and the chat is still live in Core.
    cleanup();
    FakeEventSource.instances.length = 0;
    await renderOpen('#/overview');
    const listed = within(await screen.findByRole('list', { name: 'Live chats' })).getByRole('listitem');
    await env.user.click(within(listed).getByRole('button', { name: /^Open chat/ }));
    const log = await screen.findByRole('log', { name: 'Conversation' });
    await waitFor(() => expect(within(log).getAllByRole('link')).toHaveLength(2));
    const [first, second] = within(log).getAllByRole('link');
    expect(first).toHaveTextContent('About: task · Repair the search');
    expect(first).toHaveAttribute('href', '#/tasks?project=alpha&item=a2');
    expect(second).toHaveTextContent('About: feature · <b>Bold</b> feature');
    expect(second).toHaveAttribute('href', '#/features?open=row-3');
    expect(log.querySelector('b')).toBeNull();
    // The line above the box names the page now shown, not the messages' pages.
    expect(screen.getByRole('region', { name: 'Chat' }).querySelector('[data-chat-reference]')).toHaveTextContent('About: Overview');
  });
});

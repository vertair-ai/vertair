import { act, screen, waitFor, within } from '@testing-library/react';
import { mockApi, openDocument, renderApp } from './testing/mockApi';
import { caretAt, docText, type as typeText } from './testing/editor';
import { FakeEventSource, mockChat } from './chat/mockChat';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('./platform/activity', async (actual) => ({ ...(await actual<typeof import('./platform/activity')>()), readActivity: () => Promise.resolve([]) }));

/** Chat on every page (REQ-01 to REQ-04), through the whole application against a mock of Core's chat routes. */

const WORK = [
  { id: 'w1', project: 'alpha', type: 'story', display_name: 'Story one', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 2 },
];

let wide = true;
let mediaListeners: Array<() => void> = [];

beforeEach(() => {
  wide = true;
  mediaListeners = [];
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (media: string) => ({
      get matches() {
        return wide;
      },
      media,
      addEventListener: (_: string, l: () => void) => mediaListeners.push(l),
      removeEventListener: (_: string, l: () => void) => (mediaListeners = mediaListeners.filter((x) => x !== l)),
    }),
  });
});

function setWide(next: boolean) {
  wide = next;
  act(() => mediaListeners.forEach((l) => l()));
}

const chatButton = () => screen.getByRole('button', { name: 'Chat' });
const chatPanel = () => screen.getByRole('dialog', { name: 'Chat' });
const message = () => screen.getByRole('textbox', { name: 'Message' });
const shell = () => screen.getByRole('banner').closest<HTMLElement>('.isolate')!;
/** The one element around the four layers, between the shell and the dock. */
const layers = () => shell().nextElementSibling as HTMLElement;

function setup(hash: string) {
  const api = mockApi({ workItems: WORK });
  const chat = mockChat(api, {});
  const user = renderApp(hash);
  return { api, chat, user };
}

const VIEWS = ['#/overview', '#/features', '#/tasks', '#/decisions', '#/documents', '#/graph', '#/workflow', '#/prototypes'];

describe('the Chat button (REQ-01)', () => {
  it('shows on every view, outside the shell and after the layers', async () => {
    setup('#/overview');
    for (const hash of VIEWS) {
      await act(async () => {
        window.location.hash = hash;
      });
      const button = await screen.findByRole('button', { name: 'Chat' });
      expect(shell().contains(button)).toBe(false);
      expect(layers().compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});

describe('the panel (REQ-02, REQ-04)', () => {
  it('opened and closed ten times starts no chat and sends only reads', async () => {
    const { chat, user } = setup('#/tasks');
    for (let i = 0; i < 10; i++) {
      await user.click(await screen.findByRole('button', { name: 'Chat' }));
      expect(message()).toHaveFocus();
      await user.click(within(chatPanel()).getByRole('button', { name: 'Close chat' }));
    }
    expect(chat.sessions.size).toBe(0);
    expect(chat.calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it('reads the live chats again at each opening, and the focus stays in the panel when a listed chat is gone', async () => {
    const { chat, user } = setup('#/tasks');
    await user.click(await screen.findByRole('button', { name: 'Chat' }));
    await user.click(within(chatPanel()).getByRole('button', { name: 'Close chat' }));
    const elsewhere = chat.seed();
    await user.click(chatButton());
    expect(await within(chatPanel()).findByRole('button', { name: /^Open chat/ })).toBeInTheDocument();
    await user.click(within(chatPanel()).getByRole('button', { name: 'Close chat' }));
    chat.sessions.delete(elsewhere.sessionId);
    await user.click(chatButton());
    await waitFor(() => expect(within(chatPanel()).queryByRole('button', { name: /^Open chat/ })).toBeNull());
    expect(message()).toHaveFocus();
  });

  it('keeps the chat, its text and its one stream over a change of view and a closed panel', async () => {
    const env = setup('#/tasks');
    await env.user.click(await screen.findByRole('button', { name: 'Chat' }));
    await env.user.type(message(), 'Hello');
    await env.user.click(within(chatPanel()).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(message()).toHaveValue(''));
    const session = [...env.chat.sessions.values()][0];
    env.chat.emit(session.sessionId, { type: 'text', text: 'Part one.' });
    await env.user.type(message(), 'not sent yet');
    await env.user.click(within(chatPanel()).getByRole('button', { name: 'Close chat' }));
    env.chat.emit(session.sessionId, { type: 'text', text: ' Part two.' });
    await env.user.click(screen.getByRole('link', { name: 'Documents' }));
    await screen.findByRole('navigation', { name: 'Documents by status' });
    await env.user.click(chatButton());
    expect(await within(chatPanel()).findByText('Part one. Part two.')).toBeInTheDocument();
    expect(message()).toHaveValue('not sent yet');
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

describe('the chat and an open layer (REQ-03)', () => {
  it('with the work item modal open, Escape closes the chat and then the layer', async () => {
    const env = setup('#/tasks?project=alpha&item=w1');
    await waitFor(() => expect(within(layers()).queryAllByRole('dialog').length).toBeGreaterThan(0));
    const layer = within(layers()).getAllByRole('dialog')[0];
    const button = await screen.findByRole('button', { name: 'Chat' });
    expect(layer.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await env.user.click(button);
    expect(message()).toHaveFocus();
    await env.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Chat' })).toBeNull();
    expect(layer).toBeInTheDocument();
    await env.user.keyboard('{Escape}');
    await waitFor(() => expect(layer).not.toBeInTheDocument());
  });
});

describe('the chat beside each other layer (REQ-03)', () => {
  it.each([
    ['the feature', '#/features?prd=prd-ui&open=row-3'],
    ['the document', '#/features?prd=prd-ui&doc=prd-ui'],
    ['the search', '#/overview?search=story'],
  ])('with %s open, the button is in reach, and Escape closes the chat and then the layer', async (_name, hash) => {
    const env = setup(hash);
    await waitFor(() => expect(within(layers()).queryAllByRole('dialog')).toHaveLength(1));
    const layer = within(layers()).getByRole('dialog');
    expect(shell()).toHaveAttribute('inert');
    expect(layers()).not.toHaveAttribute('inert');
    await env.user.click(await screen.findByRole('button', { name: 'Chat' }));
    expect(message()).toHaveFocus();
    expect(layers()).not.toHaveAttribute('inert');
    await env.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Chat' })).toBeNull();
    expect(layer).toBeInTheDocument();
    await env.user.keyboard('{Escape}');
    await waitFor(() => expect(layer).not.toBeInTheDocument());
  });
});

describe('a link in the chat (REQ-03)', () => {
  async function chatWithLink() {
    const env = setup('#/overview');
    await env.user.click(await screen.findByRole('button', { name: 'Chat' }));
    await env.user.type(message(), 'Hello');
    await env.user.click(within(chatPanel()).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.sessions.size).toBe(1));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const session = [...env.chat.sessions.values()][0];
    env.chat.emit(session.sessionId, { type: 'text', text: 'See [the story](#/tasks?project=alpha&item=w1).' });
    return { ...env, link: await within(chatPanel()).findByRole('link', { name: 'the story' }) };
  }

  it('opens its address in this window, and the panel stays beside it', async () => {
    const { user, link } = await chatWithLink();
    await user.click(link);
    await waitFor(() => expect(within(layers()).queryAllByRole('dialog')).toHaveLength(1));
    expect(chatPanel()).toBeInTheDocument();
  });

  it('on a phone closes the panel first', async () => {
    wide = false;
    const { user, link } = await chatWithLink();
    await user.click(link);
    await waitFor(() => expect(within(layers()).queryAllByRole('dialog')).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: 'Chat' })).toBeNull();
    expect(layers()).not.toHaveAttribute('inert');
  });
});

describe('on a phone (REQ-02)', () => {
  it('the question of a conflict that comes while the panel is open hides the panel and can be answered', async () => {
    wide = false;
    const { user, api, ref } = await openDocument('Mine\n');
    mockChat(api, {});
    api.changeBehind(ref, 'Theirs\n');
    caretAt('Mine');
    typeText('!');
    // The answer to the save waits until the panel is open.
    const answer = window.fetch;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    window.fetch = async (...args) => {
      if (args[1]?.method === 'PUT') await held;
      return answer(...args);
    };
    try {
      await user.click(screen.getByRole('button', { name: 'Save document' }));
      await user.click(await screen.findByRole('button', { name: 'Chat' }));
      await user.type(message(), 'not sent yet');
      expect(shell()).toHaveAttribute('inert');
      release();
      const question = await screen.findByRole('dialog', { name: (name) => name !== 'Chat' });
      await waitFor(() => expect(shell()).not.toHaveAttribute('inert'));
      expect(screen.queryByRole('dialog', { name: 'Chat' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Chat' })).toBeNull();
      await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    } finally {
      window.fetch = answer;
    }
    expect(message()).toHaveValue('not sent yet');
    expect(shell()).toHaveAttribute('inert');
    expect(docText()).toBe('Mine!\n');
  });

  it('the shell and the layers are inert while the panel is open, and not once it closes or the window becomes wide', async () => {
    wide = false;
    const { user } = setup('#/overview');
    await user.click(await screen.findByRole('button', { name: 'Chat' }));
    expect(shell()).toHaveAttribute('inert');
    expect(layers()).toHaveAttribute('inert');
    await user.keyboard('{Escape}');
    expect(shell()).not.toHaveAttribute('inert');
    expect(layers()).not.toHaveAttribute('inert');
    await user.click(chatButton());
    expect(layers()).toHaveAttribute('inert');
    setWide(true);
    expect(layers()).not.toHaveAttribute('inert');
  });
});

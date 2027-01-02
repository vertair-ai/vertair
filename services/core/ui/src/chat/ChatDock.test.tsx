import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { useSetBottomBar } from '../platform/bottomBar';
import { ChatDock } from './ChatDock';
import { useOpenQuestion } from './openQuestion';
import { CHAT_SPACE } from './space';

/** Chat on every page, REQ-01 and REQ-02: the Chat button and the frame of its panel, with a stand-in for the chat. */

let wide = true;
let mediaListeners: Array<() => void> = [];

function stubMatchMedia() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (media: string) => ({
      get matches() {
        return wide;
      },
      media,
      onchange: null,
      addEventListener: (_: string, l: () => void) => mediaListeners.push(l),
      removeEventListener: (_: string, l: () => void) => (mediaListeners = mediaListeners.filter((x) => x !== l)),
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  });
}

function setWide(next: boolean) {
  wide = next;
  act(() => mediaListeners.forEach((l) => l()));
}

/** A stand-in for the visible part of the window on a phone, with the keyboard open or closed. */
function stubViewport(height: number, offsetTop = 0) {
  const target = new EventTarget();
  const viewport = Object.assign(target, { height, offsetTop, width: 360 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: viewport });
  return {
    resize(nextHeight: number, nextTop = 0) {
      viewport.height = nextHeight;
      viewport.offsetTop = nextTop;
      act(() => {
        target.dispatchEvent(new Event('resize'));
      });
    },
  };
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  wide = true;
  mediaListeners = [];
  stubMatchMedia();
  fetchSpy = vi.fn(() => Promise.reject(new Error('no request expected')));
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
  delete (window as { visualViewport?: unknown }).visualViewport;
  vi.unstubAllGlobals();
  // Nothing is asked of Core by the dock itself: opening costs nothing (REQ-02).
  expect(fetchSpy).not.toHaveBeenCalled();
});

/** A blocking question, as a later feature reports one. */
function Question({ onEscape }: { onEscape?: () => void }) {
  useOpenQuestion(true);
  return (
    <div role="alertdialog" aria-label="Question" onKeyDown={(e) => e.key === 'Escape' && onEscape?.()}>
      <button type="button">Answer</button>
    </div>
  );
}

/** The page with the dock, a control beside it, a stand-in chat with a message box, and a question that can open. */
function Page({ startOpen = false }: { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [asking, setAsking] = useState(false);
  const [clicks, setClicks] = useState(0);
  return (
    <>
      <main className={CHAT_SPACE}>
        <button type="button" onClick={() => setClicks((c) => c + 1)}>
          Filter {clicks}
        </button>
        <button type="button" onClick={() => setAsking(true)}>
          Ask
        </button>
      </main>
      {asking && <Question onEscape={() => setAsking(false)} />}
      <ChatDock open={open} onOpen={() => setOpen(true)} onClose={() => setOpen(false)}>
        <div data-testid="stand-in">
          <textarea aria-label="Message" data-chat-focus />
          <button type="button">Send</button>
          <button type="button" onClick={() => setAsking(true)}>
            Ask from the chat
          </button>
        </div>
      </ChatDock>
    </>
  );
}

const chatButton = () => screen.queryByRole('button', { name: 'Chat' });
const panel = () => screen.queryByRole('dialog', { name: 'Chat' });
const closeButton = () => screen.getByRole('button', { name: 'Close chat' });
const message = () => screen.getByLabelText('Message') as HTMLTextAreaElement;

describe.each([
  ['wide', true],
  ['phone', false],
])('the Chat dock in a %s window', (_name, isWide) => {
  beforeEach(() => {
    wide = isWide;
  });

  it('shows one button with the word "Chat", fixed at the lower right above every layer, and the children stay mounted', () => {
    render(<Page />);
    const button = chatButton()!;
    expect(button).toHaveTextContent('Chat');
    expect(button.className).toMatch(/\bfixed\b/);
    expect(button.className).toMatch(/\bbottom-4\b/);
    expect(button.className).toMatch(/\bright-4\b/);
    const z = /\bz-\[(\d+)\]/.exec(button.className);
    expect(Number(z?.[1])).toBeGreaterThan(50);
    expect(screen.getAllByRole('button', { name: 'Chat' })).toHaveLength(1);
    // Closed: the panel is hidden, and the stand-in is in it, mounted.
    expect(panel()).toBeNull();
    expect(screen.getByTestId('stand-in')).toBeInTheDocument();
    expect(screen.getByTestId('stand-in').closest('[hidden]')).not.toBeNull();
  });

  it('opens the panel over the button, a dialog named "Chat" with no aria-modal, with the focus on the marked element', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    const dialog = panel()!;
    expect(dialog).not.toHaveAttribute('aria-modal');
    expect(dialog.className).toMatch(/\bfixed\b/);
    expect(Number(/\bz-\[(\d+)\]/.exec(dialog.className)?.[1])).toBeGreaterThan(50);
    expect(chatButton()).toBeNull();
    expect(message()).toHaveFocus();
  });

  it('closes with its close control, gives the focus back to the button, and keeps the unsent text', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    await user.type(message(), 'half a thought');
    await user.click(closeButton());
    expect(panel()).toBeNull();
    expect(chatButton()).toHaveFocus();
    await user.click(chatButton()!);
    expect(message()).toHaveValue('half a thought');
    expect(message()).toHaveFocus();
  });

  // Twenty clicks through the whole tree take longer than the default timeout on a slow runner.
  it('opens and closes ten times with no request, and the text is untouched', { timeout: 30000 }, async () => {
    const user = userEvent.setup({ delay: null });
    render(<Page />);
    await user.click(chatButton()!);
    await user.type(message(), 'kept');
    await user.click(closeButton());
    for (let i = 0; i < 10; i++) {
      await user.click(chatButton()!);
      expect(panel()).toBeInTheDocument();
      expect(message()).toHaveFocus();
      await user.click(closeButton());
      expect(panel()).toBeNull();
      expect(chatButton()).toHaveFocus();
    }
    expect(message()).toHaveValue('kept');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('hides the button while a question is open, and shows it again afterwards', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect(screen.getByRole('alertdialog', { name: 'Question' })).toBeInTheDocument();
    expect(chatButton()).toBeNull();
    expect(panel()).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Answer' }), { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(chatButton()).toBeInTheDocument();
  });

  it('hides the open panel for a question that opens over it, leaves Escape to the question, and brings the panel back as it was', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    await user.type(message(), 'unsent');
    const standIn = screen.getByTestId('stand-in');
    await user.click(screen.getByRole('button', { name: 'Ask from the chat' }));
    // Neither the button nor the panel shows; the stand-in stays mounted, the same element with the same text.
    expect(chatButton()).toBeNull();
    expect(panel()).toBeNull();
    expect(screen.getByTestId('stand-in')).toBe(standIn);
    expect(standIn.closest('[hidden]')).not.toBeNull();
    // The dock does not act on Escape while the question is open: the question receives it and closes.
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Answer' }), { key: 'Escape' });
    document.removeEventListener('keydown', onDocument);
    expect(onDocument).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Afterwards the panel is back, open, with the text as it was.
    expect(panel()).toBeInTheDocument();
    expect(chatButton()).toBeNull();
    expect(message()).toHaveValue('unsent');
  });
});

describe('the wide form', () => {
  it('stands beside the right edge, dims nothing, and a click on the page beside it changes the page and leaves it open', async () => {
    const user = userEvent.setup();
    const { container } = render(<Page />);
    await user.click(chatButton()!);
    const dialog = panel()!;
    expect(dialog.className).toMatch(/\bright-4\b/);
    expect(dialog.className).toMatch(/\bbottom-4\b/);
    expect(dialog.className).not.toMatch(/\binset-0\b/);
    // No layer over the page: the dock adds only its panel, and nothing with a backdrop colour.
    expect(container.querySelectorAll('.fixed')).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/bg-foreground\//);
    await user.click(screen.getByRole('button', { name: 'Filter 0' }));
    expect(screen.getByRole('button', { name: 'Filter 1' })).toBeInTheDocument();
    expect(panel()).toBeInTheDocument();
  });

  it('closes on Escape inside the panel and stops it before the handlers on document', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);
    await user.keyboard('{Escape}');
    document.removeEventListener('keydown', onDocument);
    expect(panel()).toBeNull();
    expect(onDocument).not.toHaveBeenCalled();
    expect(chatButton()).toHaveFocus();
  });

  it('leaves an Escape on the page beside it alone', async () => {
    const user = userEvent.setup();
    render(<Page startOpen />);
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);
    screen.getByRole('button', { name: /^Filter/ }).focus();
    await user.keyboard('{Escape}');
    document.removeEventListener('keydown', onDocument);
    expect(panel()).toBeInTheDocument();
    expect(onDocument).toHaveBeenCalledTimes(1);
  });

  it('counts a window without matchMedia as wide', async () => {
    delete (window as { matchMedia?: unknown }).matchMedia;
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    expect(panel()!.className).toMatch(/\bright-4\b/);
  });
});

describe('the phone form', () => {
  beforeEach(() => {
    wide = false;
  });

  it('fills the window, with nothing that scrolls sideways, when the browser has no visualViewport', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    const dialog = panel()!;
    expect(dialog.className).toMatch(/\binset-0\b/);
    expect(dialog.className).toMatch(/\boverflow-hidden\b/);
    expect(dialog.className).not.toMatch(/w-\[400px\]/);
    expect(screen.getByTestId('stand-in').parentElement!.className).toMatch(/\boverflow-x-hidden\b/);
  });

  it('takes its top and its height from visualViewport, and follows the keyboard', async () => {
    const viewport = stubViewport(640);
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    const dialog = panel()!;
    expect(dialog.className).toMatch(/\binset-x-0\b/);
    expect(dialog.style.top).toBe('0px');
    expect(dialog.style.height).toBe('640px');
    // The keyboard opens: the visible part shrinks, and the panel with it, so "Send" stays above the keyboard.
    viewport.resize(360, 20);
    expect(dialog.style.top).toBe('20px');
    expect(dialog.style.height).toBe('360px');
    expect(dialog).toContainElement(screen.getByRole('button', { name: 'Send' }));
  });

  it('closes on Escape wherever the focus is, and stops it in the capture phase', async () => {
    const user = userEvent.setup();
    render(<Page startOpen />);
    const onDocument = vi.fn();
    const onRoot = vi.fn();
    document.addEventListener('keydown', onDocument, true);
    document.body.addEventListener('keydown', onRoot);
    (document.activeElement as HTMLElement | null)?.blur();
    await user.keyboard('{Escape}');
    document.removeEventListener('keydown', onDocument, true);
    document.body.removeEventListener('keydown', onRoot);
    expect(panel()).toBeNull();
    expect(onDocument).not.toHaveBeenCalled();
    expect(onRoot).not.toHaveBeenCalled();
    expect(chatButton()).toHaveFocus();
  });

  it('switches form when the window narrows or widens, and stays open', async () => {
    wide = true;
    const user = userEvent.setup();
    render(<Page />);
    await user.click(chatButton()!);
    expect(panel()!.className).toMatch(/\bright-4\b/);
    setWide(false);
    expect(panel()!.className).toMatch(/\binset-0\b/);
    setWide(true);
    expect(panel()!.className).toMatch(/\bright-4\b/);
  });
});

describe('above a bar at the lower edge (REQ-21)', () => {
  /** A page that draws a bar at its lower edge and reports it. */
  function Bar({ height, typing }: { height: number; typing: boolean }) {
    useSetBottomBar({ height, typing });
    return null;
  }

  function PageWithBar() {
    const [open, setOpen] = useState(false);
    const [bar, setBar] = useState<{ height: number; typing: boolean } | null>(null);
    return (
      <>
        <button type="button" onClick={() => setBar({ height: 56, typing: false })}>
          Show bar
        </button>
        <button type="button" onClick={() => setBar({ height: 56, typing: true })}>
          Type
        </button>
        <button type="button" onClick={() => setBar(null)}>
          Leave
        </button>
        {bar && <Bar {...bar} />}
        <ChatDock open={open} onOpen={() => setOpen(true)} onClose={() => setOpen(false)}>
          <textarea aria-label="Message" data-chat-focus />
        </ChatDock>
      </>
    );
  }

  it('moves the button up above the bar, hides it while the person types, and puts it back when the page goes', async () => {
    wide = false;
    const user = userEvent.setup();
    render(<PageWithBar />);
    // Without a page that sets a bar, the button stands where it always did.
    expect(chatButton()!.style.bottom).toBe('');
    expect(chatButton()!.className).toMatch(/\bbottom-4\b/);
    await user.click(screen.getByRole('button', { name: 'Show bar' }));
    expect(chatButton()!.style.bottom).toMatch(/^calc\((1rem \+ 56px|56px \+ 1rem)\)$/);
    await user.click(screen.getByRole('button', { name: 'Type' }));
    expect(chatButton()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show bar' }));
    expect(chatButton()!.style.bottom).toMatch(/^calc\((1rem \+ 56px|56px \+ 1rem)\)$/);
    await user.click(screen.getByRole('button', { name: 'Leave' }));
    expect(chatButton()!.style.bottom).toBe('');
  });

  it('leaves an open panel as it is while the person types', async () => {
    wide = false;
    const user = userEvent.setup();
    render(<PageWithBar />);
    await user.click(chatButton()!);
    const before = panel()!.className;
    await user.click(screen.getByRole('button', { name: 'Type' }));
    expect(panel()).not.toBeNull();
    expect(panel()!.className).toBe(before);
    expect(panel()!.hasAttribute('hidden')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Leave' }));
  });
});

describe('the free space', () => {
  it('is one literal class, at least as high as the button and its margin', () => {
    // The button is h-10 (2.5rem) with bottom-4 (1rem): 3.5rem. pb-20 is 5rem.
    expect(CHAT_SPACE).toBe('pb-20');
  });
});

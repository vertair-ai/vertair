import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CHAT_SPACE } from '../chat/space';
import userEvent from '@testing-library/user-event';
import { createElement, useRef, useState } from 'react';
import { caretAt, docText, type as typeText } from '../testing/editor';
import { DEFAULT_UPDATED_AT, mockApi, openDocument, renderApp, SEEDED_FEATURES, type MockApi } from '../testing/mockApi';
import { mockSemantics } from '../views/ontology/mockSemantics';
import { FILES, semanticsOptions, SPEC } from '../views/ontology/ontologyFixture';
import type { WorkItem, WorkItemDetail } from '../platform/workItems';
import { FEATURES_UNREAD_TEXT, ITEM_CHANGED_TEXT, ITEM_CHANGED_UNREAD_TEXT, LOST_TEXT } from './ItemChange';
import { EDITOR_NAMES, PRESENT_TEXT } from './ItemEditor';
import { FOCUSABLE, listedOf, WorkItemModal, type DecisionCardProps } from './WorkItemModal';
import { useSendFocus } from './useSendFocus';

/** Work Item Modal REQ-01, REQ-02, REQ-04 and the UI half of REQ-05, through the whole page against the mocked library API. */

const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'story',
  display_name: `Item ${id}`,
  status: 'ready',
  assignee_user: 'alice',
  assignee_agent_id: null,
  priority: 3,
  ...patch,
});

const ITEMS: WorkItem[] = [
  item('a1', { display_name: 'Alpha story' }),
  item('a2', { display_name: 'Alpha task', type: 'task', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0 }),
  item('a3', { display_name: 'Alpha bare', type: 'task', assignee_user: null, priority: 0 }),
  item('d1', { display_name: 'Which database?', type: 'decision', status: 'proposed' }),
  item('d2', { display_name: 'Closed question', type: 'decision', status: 'done' }),
  item('d3', { display_name: 'Closed with proposed record', type: 'decision', status: 'cancelled' }),
  item('b1', { display_name: 'Beta bug', project: 'beta', type: 'bug' }),
];

const COMMENT = (id: string, author: string, body: string) => ({
  id,
  work_item_id: 'a1',
  author,
  body,
  reference_file: null,
  reference_function: null,
  source_message_id: null,
  relayed_by: null,
  created_at: '2026-12-20T09:30:00Z',
});

const DETAILS: Record<string, Partial<WorkItemDetail>> = {
  a1: { description: 'Plain **bold** words', comments: [COMMENT('c1', 'bob', 'first\nsecond line'), COMMENT('c2', 'carol', 'later')] },
  d1: { description: 'Question?', decision: 'open', commentable: false },
  d2: { description: 'Question?', decision: 'closed', commentable: true },
  d3: { description: 'Question?', decision: 'closed', commentable: false },
};

/** The keys that every single read holds besides the listed item's own (Act on a Work Item REQ-01), empty, for a test's own answer. */
const READ_KEYS = { updated_at: '2026-12-20T09:30:00.123456+00:00', storyDetail: null, links: [], history: [], choices: null };

function setup(hash: string, options: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ workItems: ITEMS, details: DETAILS, ...options });
  const user = renderApp(hash);
  return { api, user };
}

/** The admin's path prefix, spelled in two parts so that the source search for the admin finds no site here. */
const ADMIN = `/${['django', 'admin'].join('-')}/`;
const listReads = (api: MockApi) => api.requests.filter((r) => r.path.split('?')[0] === '/api/work-items').length;
const dialog = () => screen.findByRole('dialog');
const TASKS = '#/tasks?project=alpha&type=story&mine=1&status=ready&status=done';

describe('REQ-01: the open work item is part of the fragment', () => {
  it('opens from a card link: the fragment gains only item, the list is not read again, and the dialog is named for the item', async () => {
    const { api, user } = setup(TASKS);
    const card = await screen.findByRole('link', { name: 'Alpha story' });
    expect(card).toHaveAttribute('href', `${TASKS}&item=a1`);
    const reads = listReads(api);
    await user.click(card);
    const d = await dialog();
    expect(window.location.hash).toBe(`${TASKS}&item=a1`);
    expect(d).not.toHaveAttribute('aria-modal');
    expect(d).toHaveClass(CHAT_SPACE, 'overflow-y-auto');
    expect(d).toHaveAccessibleName('Alpha story');
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(2));
    expect(listReads(api)).toBe(reads);
    // The filters stand behind their icon: the view names the set ones in words.
    const set = within(screen.getByRole('list', { name: 'Active filters' }));
    expect(set.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Type: story', 'Assigned to me']);
  });

  it.each(['button', 'escape'])('closes by %s: the fragment is the first one, the list is not read again, and focus is on the link', async (how) => {
    const { api, user } = setup(TASKS);
    const card = await screen.findByRole('link', { name: 'Alpha story' });
    const reads = listReads(api);
    await user.click(card);
    const d = await dialog();
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(2));
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    expect(listReads(api)).toBe(reads);
    expect(card).toHaveFocus();
  });

  it('keeps one history entry for opening and one for closing: Back from an open modal closes it, and Back after Close opens it again', async () => {
    const { user } = setup(TASKS);
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    await dialog();
    const entries = window.history.length;
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    act(() => window.history.forward());
    await dialog();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.history.length).toBe(entries + 1);
    act(() => window.history.back());
    await dialog();
  });

  it('opens from a fragment that holds item, over the view that the rest names with its filters set', async () => {
    setup(`${TASKS}&item=a1`);
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    // The filters stand behind their icon: the view names the set ones in words.
    const set = within(screen.getByRole('list', { name: 'Active filters' }));
    expect(set.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Type: story', 'Assigned to me']);
  });

  it('opens and closes over the ontology view with an expanded graph: the graph is unchanged and no query is sent', async () => {
    const api = mockApi({ files: FILES, workItems: ITEMS, details: DETAILS });
    const sem = mockSemantics(api, semanticsOptions());
    const user = renderApp(`#/graph?node=${encodeURIComponent(SPEC)}`);
    const graph = await screen.findByTestId('graph');
    await waitFor(() => expect(within(graph).queryAllByRole('button', { name: /^Node / }).length).toBeGreaterThan(1));
    const before = within(graph).getAllByRole('button', { name: /^Node / }).map((b) => b.getAttribute('aria-label'));
    const queries = sem.queries.length;
    const hash = window.location.hash;
    act(() => {
      window.location.hash = `${hash}&item=a1`;
    });
    await dialog();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(hash);
    expect(screen.getByTestId('graph')).toBe(graph);
    expect(within(graph).getAllByRole('button', { name: /^Node / }).map((b) => b.getAttribute('aria-label'))).toEqual(before);
    expect(sem.queries.length).toBe(queries);
  });

  it('does not close by a click outside the dialog, and closing discards a half-written comment', async () => {
    const { user } = setup(`${TASKS}&item=a1`);
    const d = await dialog();
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), 'half written');
    await user.click(d.parentElement!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('link', { name: 'Alpha story' }));
    expect(await screen.findByRole('textbox', { name: 'Comment' })).toHaveValue('');
  });

  it('moves focus into the modal and keeps the view behind out of reach while it is open', async () => {
    const { user } = setup(`${TASKS}&item=a1`);
    const d = await dialog();
    expect(d).toHaveFocus();
    expect(screen.getByRole('navigation', { name: 'Views', hidden: true }).closest('[inert]')).not.toBeNull();
    // The dialog does not stop Tab at its ends: the browser's own order goes on to the chat, as the view behind is inert.
    const close = within(d).getByRole('button', { name: 'Close' });
    await within(d).findByRole('button', { name: 'Send comment' });
    const items = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(items[0]).toBe(close);
    close.focus();
    expect(fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(close).toHaveFocus();
    const last = items[items.length - 1];
    last.focus();
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(true);
    expect(last).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('returns focus to the card that opened it, in a browser that refuses focus inside an inert view', async () => {
    // jsdom lets an element inside an inert tree take focus; a browser does not.
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) focus.call(this, options);
    });
    try {
      const { user } = setup(TASKS);
      const card = await screen.findByRole('link', { name: 'Alpha story' });
      card.focus();
      await user.keyboard('{Enter}');
      expect(await dialog()).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(card).toHaveFocus());
    } finally {
      spy.mockRestore();
    }
  });
});

describe('REQ-01: the document behind the modal', () => {
  /** An open document with an unsaved edit, and the modal over it. */
  async function overAnEdit() {
    const doc = await openDocument('first line', { workItems: ITEMS, details: DETAILS });
    caretAt('first line');
    typeText(' edited');
    const hash = window.location.hash;
    const open = async () => {
      act(() => {
        window.location.hash = `${hash}&item=a1`;
      });
      return within(await dialog()).findByRole('textbox', { name: 'Comment' });
    };
    const close = async () => {
      await doc.user.click(screen.getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    return { ...doc, open, close };
  }

  it('keeps its unsaved edit and its scroll position, in the same editor, when the modal opens and closes', async () => {
    const { api, open, close } = await overAnEdit();
    const scroller = document.querySelector('.cm-scroller')!;
    // jsdom lays nothing out, but it keeps a scroll position for as long as the element lives.
    scroller.scrollTop = 120;
    await open();
    expect(document.querySelector('.cm-scroller')).toBe(scroller);
    await close();
    expect(document.querySelector('.cm-scroller')).toBe(scroller);
    expect(scroller.scrollTop).toBe(120);
    expect(docText()).toBe('first line edited');
    expect(screen.getAllByLabelText('unsaved changes').length).toBeGreaterThan(0);
    expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
  });

  it('gets none of its shortcuts while the modal is open, and all of them again after it closes', async () => {
    const { api, user, open, close } = await overAnEdit();
    await user.click(await open());
    await user.keyboard('{Control>}s{/Control}');
    expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
    screen.getByRole('button', { name: 'Close' }).focus();
    await user.keyboard('{Control>}z{/Control}');
    expect(docText()).toBe('first line edited');
    // One undo with the modal closed, so that there is something to redo.
    await close();
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Control>}z{/Control}');
    expect(docText()).toBe('first line');
    await open();
    screen.getByRole('button', { name: 'Close' }).focus();
    await user.keyboard('{Control>}y{/Control}{Control>}{Shift>}z{/Shift}{/Control}');
    expect(docText()).toBe('first line');
    await close();
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Control>}y{/Control}{Control>}s{/Control}');
    await waitFor(() => expect(api.lastSave()).toBe('first line edited'));
  });
});

describe('REQ-02: the three links open the modal and nothing asks for an admin path', () => {
  it('a task card opens the modal and no request names the admin', async () => {
    const { api, user } = setup('#/tasks?project=alpha');
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });

  it('a prototype preview entry opens the modal', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    api.on((req) =>
      req.path.startsWith('/api/prototypes')
        ? { status: 200, body: { project: 'alpha', beta: [], previews: [{ url: 'https://p.example.test/', candidateSha: null, id: 'a1', display_name: 'Alpha story', status: 'ready', updatedAt: '2026-12-23T12:00:00Z' }] } }
        : undefined,
    );
    const user = renderApp('#/prototypes?project=alpha');
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });

  it("an ontology work item source opens the modal", async () => {
    const api = mockApi({ files: FILES, workItems: [...ITEMS, item('w-7', { display_name: 'Gamma source' })] });
    mockSemantics(api, semanticsOptions());
    const user = renderApp(`#/graph?node=${encodeURIComponent('urn:vertair:work-item:w-7')}`);
    const link = await screen.findByRole('link', { name: 'Work item w-7' });
    await user.click(link);
    expect(await dialog()).toHaveAccessibleName('Gamma source');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });
});

describe('REQ-04: the modal shows the work item', () => {
  it('shows a story with every field: name, type, status, agent, person, priority, description as Markdown, and comments in order', async () => {
    setup(`#/tasks?project=alpha&item=a1`);
    const d = await dialog();
    await within(d).findByText('first', { exact: false });
    expect(d.querySelector('[data-field="type"]')).toHaveTextContent('story');
    expect(d.querySelector('[data-field="status"]')).toHaveTextContent('ready');
    expect(d.querySelector('[data-field="assignee"]')).toBeNull();
    expect(d.querySelector('[data-field="agent"]')).toHaveTextContent('nobody');
    expect(d.querySelector('[data-field="person"]')).toHaveTextContent('alice');
    expect(d.querySelector('[data-field="priority"]')).toHaveTextContent('3');
    const description = within(d).getByRole('region', { name: 'Description' });
    expect(description.querySelector('.cm-content')).not.toBeNull();
    expect(description.textContent).toContain('bold');
    const comments = [...d.querySelectorAll('[data-comment]')];
    expect(comments.map((c) => c.getAttribute('data-comment'))).toEqual(['c1', 'c2']);
    expect(comments[0]).toHaveTextContent('bob');
    expect((comments[0].querySelector('p:last-child') as HTMLElement).textContent).toBe('first\nsecond line');
  });

  it('lets the heading become narrower than its longest word, so Close stays inside a phone window', async () => {
    setup('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    const heading = d.querySelector('#work-item-title')!;
    expect(heading).toHaveClass('min-w-0', 'break-words');
    expect(within(d).getByRole('button', { name: 'Close' })).toHaveClass('shrink-0');
  });

  it('shows an item with no description, person or comments, and says so, with its agent as a value of its own', async () => {
    setup('#/tasks?project=alpha&item=a3');
    const d = await dialog();
    expect(await within(d).findByText('No description.')).toBeInTheDocument();
    expect(within(d).getByText('No comments.')).toBeInTheDocument();
    expect(d.querySelector('[data-field="agent"]')).toHaveTextContent('nobody');
    expect(d.querySelector('[data-field="person"]')).toHaveTextContent('nobody');
    expect(d.querySelector('[data-field="priority"]')).toHaveTextContent('none');
  });

  it('says the same for an empty and for a blank description', async () => {
    setup('#/tasks?project=alpha&item=a1', { details: { a1: { description: '' }, a2: { description: ' \n' } } });
    expect(await within(await dialog()).findByText('No description.')).toBeInTheDocument();
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task'));
    expect(within(await dialog()).getByText('No description.')).toBeInTheDocument();
  });

  it('renders a description holding **bold** as bold text, and runs nothing for a script tag', async () => {
    setup('#/tasks?project=alpha&item=a1', { details: { a1: { description: 'Plain **bold** and <script>window.__ran = 1</script>' } } });
    const d = await dialog();
    const region = await within(d).findByRole('region', { name: 'Description' });
    await waitFor(() => expect(region.querySelector('.cm-content')).not.toBeNull());
    expect(region.textContent).not.toContain('**');
    expect(region.querySelector('script')).toBeNull();
    expect(region.textContent).toContain('<script>');
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();
  });

  it('shows a link in the description as a real link, which Tab reaches and the Tab rule on the page\'s body counts', async () => {
    const { user } = setup('#/tasks?project=alpha&item=a1', { details: { a1: { description: 'See [the plan](https://plan.example.org/x) here' } } });
    const d = await dialog();
    const region = await within(d).findByRole('region', { name: 'Description' });
    const link = await within(region).findByRole('link', { name: 'the plan' });
    expect(link).toHaveAttribute('href', 'https://plan.example.org/x');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    const items = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(items).toContain(link);
    // Tab moves through the dialog's controls in order until it reaches the link.
    items[0].focus();
    for (let i = 0; i < items.length && document.activeElement !== link; i++) await user.tab();
    expect(document.activeElement).toBe(link);
    await user.tab({ shift: false });
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(link);
  });

  it('the dialog does not stop Tab at the link when it is the last and the first control', async () => {
    const { user } = setup('#/tasks?project=alpha&item=a3', { details: { a3: { description: '[the plan](https://plan.example.org/x)' } } });
    const d = await dialog();
    const link = await within(d).findByRole('link', { name: 'the plan' });
    const items = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    // Every control after the link is taken out of the list, so that the link is its last one, and then its first.
    const after = items.slice(items.indexOf(link) + 1);
    const before = items.slice(0, items.indexOf(link));
    for (const el of after) (el.setAttribute('disabled', ''), el.setAttribute('tabindex', '-1'));
    const last = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(last[last.length - 1]).toBe(link);
    link.focus();
    expect(fireEvent.keyDown(link, { key: 'Tab' })).toBe(true);
    expect(link).toHaveFocus();
    for (const el of after) (el.removeAttribute('disabled'), el.removeAttribute('tabindex'));
    for (const el of before) (el.setAttribute('disabled', ''), el.setAttribute('tabindex', '-1'));
    const first = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(first[0]).toBe(link);
    link.focus();
    expect(fireEvent.keyDown(link, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(link).toHaveFocus();
    expect(first[first.length - 1]).not.toBe(link);
  });

  it('shows the card place and no comment form for an open decision', async () => {
    setup('#/tasks?project=alpha&item=d1');
    const d = await dialog();
    await waitFor(() => expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(within(d).queryByRole('form', { name: 'Add a comment' })).toBeNull();
    expect(within(d).queryByRole('region', { name: 'Description' })).toBeNull();
  });

  it('shows the card place and the comment form for a closed decision that is commentable, and no form when it is not', async () => {
    const first = setup('#/tasks?project=alpha&item=d2');
    const d = await dialog();
    expect(await within(d).findByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
    expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull();
    first.api.requests.length = 0;
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=d3';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Closed with proposed record'));
    await waitFor(() => expect(document.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(screen.queryByRole('form', { name: 'Add a comment' })).toBeNull();
  });

  it("the card's Refresh reads the item again, and the comment form appears once the item is commentable", async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let commentable = false;
    api.on((req) => {
      if (req.path !== '/api/work-items/d3') return undefined;
      return { status: 200, body: { ...ITEMS.find((i) => i.id === 'd3'), ...READ_KEYS, description: 'Q', decision: 'closed', commentable, comments: [] } };
    });
    function TestCard({ onRefresh }: DecisionCardProps) {
      return createElement('button', { type: 'button', onClick: () => void onRefresh() }, 'Refresh');
    }
    const onClose = () => undefined;
    const user = userEvent.setup();
    render(createElement(WorkItemModal, { itemId: 'd3', username: 'alice', onClose, onAnswered: onClose, card: TestCard }));
    await screen.findByRole('button', { name: 'Refresh' });
    expect(screen.queryByRole('form', { name: 'Add a comment' })).toBeNull();
    const reads = api.requests.filter((r) => r.path === '/api/work-items/d3').length;
    commentable = true;
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
    expect(api.requests.filter((r) => r.path === '/api/work-items/d3').length).toBe(reads + 1);
  });

  it.each([['an unknown id', 'zz9'], ['a malformed id', 'not%20a%20uuid']])('says "No such work item" and offers only Close for %s, and the view behind stays usable', async (_n, id) => {
    const { user } = setup(`#/tasks?project=alpha&item=${id}`);
    const d = await dialog();
    expect(await within(d).findByRole('heading', { name: 'No such work item' })).toBeInTheDocument();
    expect(within(d).getAllByRole('button')).toHaveLength(1);
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByRole('link', { name: 'Alpha story' })).toBeInTheDocument();
  });

  it('puts a 401 to the shell: the gate page replaces the view', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    api.on((req) => (req.path === '/api/work-items/a1' ? { status: 401, body: { login: '/accounts/login/' } } : undefined));
    renderApp('#/tasks?project=alpha&item=a1');
    expect(await screen.findByRole('link', { name: 'Log in to Vertair' })).toBeInTheDocument();
  });

  it('shows another failure with its text and a control that reads again', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let fail = true;
    api.on((req) => (req.path === '/api/work-items/a1' && fail ? { status: 500, body: { error: 'The store is down.' } } : undefined));
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    expect(await within(d).findByRole('alert')).toHaveTextContent('The store is down.');
    fail = false;
    await user.click(within(d).getByRole('button', { name: 'Read again' }));
    expect(await within(d).findByRole('heading', { name: 'Alpha story' })).toBeInTheDocument();
    expect(within(d).queryByRole('alert')).toBeNull();
  });

  it("shows only the new item when item changes before the first answer arrives", async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path !== '/api/work-items/a1') return undefined;
      await held;
      return undefined;
    });
    renderApp('#/tasks?project=alpha&item=a1');
    await dialog();
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task'));
    await act(async () => release());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task');
    expect(screen.queryByText('Alpha story', { selector: 'h2' })).toBeNull();
  });
});

describe('REQ-05 (UI half): the comment form', () => {
  const type = async (user: ReturnType<typeof setup>['user'], text: string) => {
    const d = await dialog();
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), text);
    return d;
  };

  it('disables the button while sending, so a double click writes one comment; on 201 the comment joins the list and the form empties', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.method === 'POST') await held;
      return undefined;
    });
    const d = await type(user, 'Thanks');
    const send = within(d).getByRole('button', { name: 'Send comment' });
    await user.dblClick(send);
    expect(send).toBeDisabled();
    release();
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(3));
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(JSON.parse(String(api.requests.find((r) => r.method === 'POST')!.body))).toEqual({ body: 'Thanks' });
    expect(api.requests.find((r) => r.method === 'POST')!.headers.get('X-CSRFToken')).toBe('tok');
    const last = [...d.querySelectorAll('[data-comment]')].pop()!;
    expect(last).toHaveTextContent('alice');
    expect(last).toHaveTextContent('Thanks');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('');
    expect(send).toBeDisabled();
  });

  it("keeps the typed text and shows the refusal's message after a 409, else its error", async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    let body: object = { error: 'WRITE_GATE_REJECTED', message: 'The gate refused the comment.' };
    api.on((req) => (req.method === 'POST' ? { status: 409, body } : undefined));
    const d = await type(user, 'Keep me');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    expect(await within(d).findByRole('alert')).toHaveTextContent('The gate refused the comment.');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Keep me');
    expect(d.querySelectorAll('[data-comment]')).toHaveLength(2);
    body = { error: 'Decision is open.' };
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await waitFor(() => expect(within(d).getByRole('alert')).toHaveTextContent('Decision is open.'));
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Keep me');
  });

  it('keeps the text, reads the item again and says the comment may not have been sent when no answer arrives', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    api.on((req) => {
      if (req.method === 'POST') throw new TypeError('Failed to fetch');
      return undefined;
    });
    const d = await type(user, 'Maybe');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/a1').length;
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    expect(await within(d).findByRole('alert')).toHaveTextContent('may not have been sent');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Maybe');
    await waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/a1').length).toBe(reads + 1));
    expect(within(d).getByRole('button', { name: 'Send comment' })).toBeEnabled();
  });

  it.each([
    ['a refusal', () => ({ status: 409, body: { error: 'WRITE_GATE_REJECTED', message: 'The gate refused the comment.' } })],
    ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on "Send comment" again, although a browser takes it from a disabled button', async (_, answer) => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      // jsdom leaves the focus on a disabled button; a browser does not.
      (document.activeElement as HTMLElement).blur();
      return answer();
    });
    const d = await type(user, 'Keep me');
    const send = within(d).getByRole('button', { name: 'Send comment' });
    await user.click(send);
    await within(d).findByRole('alert');
    await waitFor(() => expect(send).toHaveFocus());
  });

  it('a person who moved to another control while the comment was sent keeps the focus there', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    const field = () => screen.getByRole('textbox', { name: 'Comment' });
    api.on((req) => {
      if (req.method !== 'POST') return undefined;
      field().focus();
      return { status: 409, body: { error: 'WRITE_GATE_REJECTED', message: 'The gate refused the comment.' } };
    });
    const d = await type(user, 'Keep me');
    const send = within(d).getByRole('button', { name: 'Send comment' });
    await user.click(send);
    await within(d).findByRole('alert');
    await waitFor(() => expect(send).toBeEnabled());
    expect(field()).toHaveFocus();
  });

  it('after a sent comment the focus is in the field, since the button stays disabled', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    api.on((req) => {
      // jsdom leaves the focus on a disabled button; a browser does not.
      if (req.method === 'POST') (document.activeElement as HTMLElement).blur();
      return undefined;
    });
    const d = await type(user, 'Thanks');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(3));
    await waitFor(() => expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveFocus());
  });
});

// Verdict Check and Rework REQ-10: the person writes with the modal's own comment form, then resumes; the modal keeps the comments.
describe('REQ-10 (UI half): a comment, then Resume', () => {
  const parked = { cause: 'rework-exhausted', reason: 'Two rounds used.', parkedAt: '2026-12-24T08:00:00Z', verification: null, pullRequest: null };

  it('sends the comment, then Resume, and keeps the comment and the description once the marker is gone', async () => {
    const api = mockApi({ workItems: [...ITEMS, item('p1', { display_name: 'Parked one', type: 'subtask', parked })], details: { p1: { description: 'Do the thing' } } });
    const user = renderApp('#/tasks?project=alpha&item=p1');
    const d = await screen.findByRole('dialog');
    await within(d).findByRole('region', { name: 'Parked' });
    await user.type(within(d).getByRole('textbox', { name: 'Comment' }), 'Try the other port');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await within(d).findByText('Try the other port');
    await user.click(within(d).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(within(d).queryByRole('region', { name: 'Parked' })).toBeNull());
    expect(within(d).getByText('Try the other port')).toBeInTheDocument();
    expect(within(d).getByText('Do the thing')).toBeInTheDocument();
    const posts = api.requests.filter((r) => r.method === 'POST').map((r) => r.path);
    expect(posts).toEqual(['/api/work-items/p1/comments', '/api/work-items/p1/resume']);
  });

  // Build audit F4: after a Resume the modal reads the item again, so that the history holds the Resume's row.
  it("reads the item again after a Resume, so that the history shows the Resume's row, and still tells the view behind", async () => {
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const api = mockApi({ workItems: [...ITEMS, item('p1', { display_name: 'Parked one', type: 'subtask', parked })], details: { p1: { description: 'Do the thing' } } });
    const row = { id: 'h9', work_item_id: 'p1', field: 'parked', old_value: 'rework-exhausted', new_value: null, actor: 'alice', occurred_at: '2026-12-24T09:00:00.000001+00:00' };
    api.on((req) => {
      if (req.path !== '/api/work-items/p1' || req.method !== 'GET' || api.resumes.length === 0) return undefined;
      return { status: 200, body: { ...item('p1', { display_name: 'Parked one', type: 'subtask' }), parked: null, ...READ_KEYS, history: [row], description: 'Do the thing', comments: [], decision: null, commentable: true, prdReview: null } };
    });
    const user = renderApp('#/tasks?project=alpha&item=p1');
    const d = await screen.findByRole('dialog');
    await within(d).findByRole('region', { name: 'Parked' });
    expect(within(d).getByRole('group', { name: 'History' })).toHaveTextContent('History (0)');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/p1').length;
    await user.click(within(d).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(within(d).getByRole('group', { name: 'History' })).toHaveTextContent('History (1)'));
    window.removeEventListener('vertair:work-item-changed', listen);
    expect(within(d).queryByRole('region', { name: 'Parked' })).toBeNull();
    expect(api.requests.filter((r) => r.path === '/api/work-items/p1').length).toBe(reads + 1);
    expect(announced.length).toBeGreaterThan(0);
    expect(announced.every((i) => i.id === 'p1' && i.parked === null)).toBe(true);
  });
});

// New PRD REQ-05 and REQ-06: the modal shows the review panel for a review task, and tells the board the item after an action.
describe('New PRD: the review panel in the modal', () => {
  const prdReview = {
    draftingTask: { id: 'dt9', name: 'Draft the PRD: orders', status: 'done' },
    lastComment: null,
    documents: [{ id: 'doc9', title: 'PRD: Orders', path: 'git/library/prds/orders.md', status: 'Draft' }],
    mayAct: true,
  };

  it('shows the panel only for a review task, and a send-back moves the card on the board without the review in it', async () => {
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const api = mockApi({ workItems: [...ITEMS, item('rv', { display_name: 'Review the draft', type: 'task' })], details: { ...DETAILS, rv: { prdReview } } });
    const user = renderApp('#/tasks?project=alpha&item=rv');
    const d = await screen.findByRole('dialog', { name: 'Review the draft' });
    const p = await within(d).findByRole('region', { name: 'The draft is ready to review' });
    await user.click(within(p).getByRole('button', { name: 'Send back' }));
    await user.type(within(p).getByRole('textbox', { name: 'What should change?' }), 'Shorter, please.');
    await user.click(within(p).getByRole('button', { name: 'Send to the agent' }));
    await within(d).findByRole('region', { name: 'The agent is working on the draft' });
    const board = screen.getByRole('list', { name: 'Board', hidden: true });
    await waitFor(() => expect(within(within(board).getByRole('listitem', { name: 'Column done', hidden: true })).getByText('Review the draft')).toBeInTheDocument());
    window.removeEventListener('vertair:work-item-changed', listen);
    expect(announced.map((i) => i.id)).toEqual(['rv']);
    expect(announced[0]).not.toHaveProperty('prdReview');
    expect(api.reviewWrites).toHaveLength(1);
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    const story = await screen.findByRole('dialog', { name: 'Alpha story' });
    await waitFor(() => expect(story.querySelectorAll('[data-comment]')).toHaveLength(2));
    expect(story.querySelector('[data-draft]')).toBeNull();
  });
});

// Decision and Approval Types REQ-12: the modal shows the approval's card where it shows a PRD review, and no description.
describe('Decision and Approval Types: the approval card in the modal', () => {
  const approval = {
    document: { id: 'doc7', path: 'git/library/prds/orders.md' },
    documentExists: true,
    version: { commit: 'abcdef0123456789abcdef0123456789abcdef01', sha256: '0'.repeat(64) },
    allows: 'Building it.',
    doesNotAllow: 'Billing.',
    requestedBy: 'pm-agent',
    requestedAt: '2026-12-30T09:00:00Z',
    state: 'open' as const,
    mayApprove: true,
    maySendBack: true,
    answeredBy: null,
    answeredAt: null,
    sentence: null,
  };

  it('shows the card with no description and no change control, and an answer moves the card on the board without the approval in it', async () => {
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const api = mockApi({
      workItems: [...ITEMS, item('ap', { display_name: 'Approve the PRD', type: 'approval' })],
      details: { ...DETAILS, ap: { description: 'Not shown.', approval } },
    });
    const user = renderApp('#/tasks?project=alpha&item=ap');
    const d = await screen.findByRole('dialog', { name: 'Approve the PRD' });
    const p = await within(d).findByRole('region', { name: 'Approval' });
    expect(within(d).queryByRole('region', { name: 'Description' })).toBeNull();
    expect(d).not.toHaveTextContent('Not shown.');
    expect(within(d).queryByRole('region', { name: 'The draft is ready to review' })).toBeNull();
    await user.click(within(p).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(p.querySelector('[data-field="state"]')).toHaveTextContent('Approved by alice'));
    const board = screen.getByRole('list', { name: 'Board', hidden: true });
    await waitFor(() => expect(within(within(board).getByRole('listitem', { name: 'Column done', hidden: true })).getByText('Approve the PRD')).toBeInTheDocument());
    window.removeEventListener('vertair:work-item-changed', listen);
    expect(announced.map((i) => i.id)).toEqual(['ap']);
    expect(announced[0]).not.toHaveProperty('approval');
    expect(api.approvalRequests).toHaveLength(1);
  });

  it('shows no card for an item that is not an approval', async () => {
    mockApi({ workItems: ITEMS, details: DETAILS });
    renderApp('#/tasks?project=alpha&item=a1');
    const d = await screen.findByRole('dialog', { name: 'Alpha story' });
    await within(d).findByRole('region', { name: 'Description' });
    expect(d.querySelector('[data-approval]')).toBeNull();
  });

  it('listedOf leaves the approval out', () => {
    const detail = { ...item('ap'), description: null, comments: [], decision: null, commentable: true, prdReview: null, approval, updated_at: DEFAULT_UPDATED_AT, storyDetail: null, links: [], history: [], choices: null } as WorkItemDetail;
    expect(listedOf(detail)).not.toHaveProperty('approval');
  });
});

describe('Act on a Work Item REQ-08: the record and its controls in the modal', () => {
  const CHOICES = { statuses: ['proposed', 'ready', 'in-progress', 'cancelled'], agents: ['agent-9', 'coder'], people: ['alice', 'bob'], linkTypes: ['blocks', 'relates-to'] };
  const STORY = { work_item_id: 'a1', behavior: 'It works.', acceptance_criteria: 'It is checked.', constraints: '', edge_cases: 'None known.', out_of_scope: 'More.', value_hypothesis: '', test_measurement: '' };
  const RECORD: Record<string, Partial<WorkItemDetail>> = {
    ...DETAILS,
    a1: {
      ...DETAILS.a1,
      storyDetail: STORY,
      links: [{ id: 'l1', linkType: 'blocks', direction: 'to', item: { id: 'a2', display_name: 'Alpha task', status: 'ready' } }],
      history: [{ id: 'h1', work_item_id: 'a1', field: 'status', old_value: null, new_value: 'ready', actor: 'alice', occurred_at: '2026-12-20T09:00:00.000001+00:00' }],
      choices: CHOICES,
    },
    a2: { links: [{ id: 'l1', linkType: 'blocks', direction: 'from', item: { id: 'a1', display_name: 'Alpha story', status: 'ready' } }], choices: CHOICES },
    d1: { ...DETAILS.d1, links: [{ id: 'l9', linkType: 'blocks', direction: 'from', item: { id: 'a1', display_name: 'Alpha story', status: 'ready' } }] },
    d2: { ...DETAILS.d2, choices: CHOICES },
    r1: { choices: { ...CHOICES, statuses: [] } },
  };
  const WORK = [...ITEMS, item('r1', { display_name: 'Release 1.2', type: 'release', assignee_user: null })];
  const parts = (d: HTMLElement) => ({
    change: within(d).queryByRole('form', { name: 'Change the status and assignees' }),
    status: within(d).queryByRole('combobox', { name: 'Status' }),
    links: within(d).queryByRole('region', { name: 'Links' }),
    history: within(d).queryByRole('group', { name: 'History' }),
    agent: d.querySelector('[data-field="agent"]'),
    person: d.querySelector('[data-field="person"]'),
  });

  it('shows every part for a story with a blocker, reads no list when it opens, and a link opens the other item', async () => {
    const api = mockApi({ workItems: WORK, details: RECORD });
    const user = renderApp(TASKS);
    const card = await screen.findByRole('link', { name: 'Alpha story' });
    const reads = listReads(api);
    await user.click(card);
    const d = await dialog();
    await within(d).findByRole('region', { name: 'Story' });
    const p = parts(d);
    expect(p.agent).toHaveTextContent('nobody');
    expect(p.person).toHaveTextContent('alice');
    expect(p.change).toBeInTheDocument();
    expect(p.status).toHaveValue('ready');
    expect(within(d).getByRole('combobox', { name: 'Agent' })).toHaveValue('');
    expect(within(d).getByRole('combobox', { name: 'Person' })).toHaveValue('alice');
    expect(within(within(d).getByRole('region', { name: 'Story' })).getByText('Not filled in')).toBeInTheDocument();
    expect(p.links).toHaveTextContent('Waits for');
    expect(p.history).not.toHaveAttribute('open');
    expect(within(p.links!).getByRole('button', { name: 'Add a link' })).toBeInTheDocument();
    expect(within(p.links!).getByRole('button', { name: 'Remove the link: Waits for Alpha task' })).toBeInTheDocument();
    expect(listReads(api)).toBe(reads);
    await user.click(within(p.links!).getByRole('link', { name: 'Alpha task' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task'));
    const other = await within(screen.getByRole('dialog')).findByRole('region', { name: 'Links' });
    expect(other).toHaveTextContent('Blocks');
    expect(within(screen.getByRole('dialog')).queryByRole('region', { name: 'Story' })).toBeNull();
    expect(listReads(api)).toBe(reads);
  });

  it('shows none of the parts for an open decision', async () => {
    setup('#/decisions?item=d1', { workItems: WORK, details: RECORD });
    const d = await dialog();
    await waitFor(() => expect(d.querySelector('[data-field="type"]')).not.toBeNull());
    expect(parts(d)).toEqual({ change: null, status: null, links: null, history: null, agent: null, person: null });
    expect(within(d).queryByRole('button', { name: 'Add a link' })).toBeNull();
  });

  it('shows the record and the controls for a closed decision', async () => {
    setup('#/tasks?project=alpha&item=d2', { workItems: WORK, details: RECORD });
    const d = await dialog();
    await within(d).findByRole('region', { name: 'Links' });
    const p = parts(d);
    for (const part of [p.change, p.status, p.history, p.agent, p.person]) expect(part).not.toBeNull();
  });

  it('shows no status control for a release, and still its assignees and its links', async () => {
    setup('#/tasks?project=alpha&item=r1', { workItems: WORK, details: RECORD });
    const d = await dialog();
    await within(d).findByRole('region', { name: 'Links' });
    const p = parts(d);
    expect(p.status).toBeNull();
    expect(p.change).not.toBeNull();
    expect(within(d).getByRole('combobox', { name: 'Agent' })).toBeInTheDocument();
  });

  it("shows Core's answer to an accepted change and tells the view behind, without the read's own keys", async () => {
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const api = mockApi({ workItems: WORK, details: RECORD });
    const answer = { ...item('a1', { display_name: 'Alpha story', status: 'cancelled' }), ...RECORD.a1, description: 'Plain', comments: [], decision: null, commentable: true, prdReview: null, updated_at: '2026-12-22T10:00:00.000002+00:00' };
    api.on((req) => (req.path === '/api/work-items/a1/change' ? { status: 200, body: answer } : undefined));
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await user.selectOptions(await within(d).findByRole('combobox', { name: 'Status' }), 'cancelled');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(d.querySelector('[data-field="status"]')).toHaveTextContent('cancelled'));
    window.removeEventListener('vertair:work-item-changed', listen);
    const sent = api.requests.filter((r) => r.path === '/api/work-items/a1/change').map((r) => JSON.parse(String(r.body)) as unknown);
    // Only the changed field, and the read's own text of `updated_at` to the last digit.
    expect(sent).toEqual([{ updatedAt: DEFAULT_UPDATED_AT, status: 'cancelled' }]);
    expect(announced.map((i) => [i.id, i.status])).toEqual([['a1', 'cancelled']]);
    for (const key of ['updated_at', 'storyDetail', 'links', 'history', 'choices', 'description', 'comments', 'decision', 'commentable', 'prdReview', 'approval']) expect(announced[0]).not.toHaveProperty(key);
  });

  // Build audit F7: the modal gives the control a read again that reads the item, so the second read's values show.
  it("answers a Save refused with ITEM_CHANGED by reading the item again: the second read's values show, with the person's choice kept", async () => {
    const api = mockApi({ workItems: WORK, details: RECORD });
    const SECOND = '2026-12-22T11:00:00.000003+00:00';
    let behind = false;
    api.on((req) => {
      if (req.path === '/api/work-items/a1/change') {
        // Another person assigns bob between the read and the save.
        behind = true;
        return { status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } };
      }
      if (behind && req.path === '/api/work-items/a1' && req.method === 'GET') {
        return { status: 200, body: { ...item('a1', { display_name: 'Alpha story', assignee_user: 'bob' }), ...RECORD.a1, decision: null, commentable: true, prdReview: null, updated_at: SECOND } };
      }
      return undefined;
    });
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await user.selectOptions(await within(d).findByRole('combobox', { name: 'Status' }), 'cancelled');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    const form = within(d).getByRole('form', { name: 'Change the status and assignees' });
    expect(await within(form).findByRole('alert')).toHaveTextContent(ITEM_CHANGED_TEXT);
    expect(within(d).getByRole('combobox', { name: 'Person' })).toHaveValue('bob');
    expect(d.querySelector('[data-field="person"]')).toHaveTextContent('bob');
    expect(within(d).getByRole('combobox', { name: 'Status' })).toHaveValue('cancelled');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    const sent = () => api.requests.filter((r) => r.path === '/api/work-items/a1/change').map((r) => JSON.parse(String(r.body)) as unknown);
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ updatedAt: SECOND, status: 'cancelled' });
  });

  // Build audit F8: the modal's read tells the control whether it succeeded.
  it('says after ITEM_CHANGED that the item could not be read again when the read again fails', async () => {
    const api = mockApi({ workItems: WORK, details: RECORD });
    let behind = false;
    api.on((req) => {
      if (req.path === '/api/work-items/a1/change') {
        behind = true;
        return { status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } };
      }
      if (behind && req.path === '/api/work-items/a1' && req.method === 'GET') return { status: 500, body: { error: 'database unavailable' } };
      return undefined;
    });
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await user.selectOptions(await within(d).findByRole('combobox', { name: 'Status' }), 'cancelled');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    const form = within(d).getByRole('form', { name: 'Change the status and assignees' });
    expect(await within(form).findByRole('alert')).toHaveTextContent(ITEM_CHANGED_UNREAD_TEXT);
    expect(within(d).getByRole('combobox', { name: 'Status' })).toHaveValue('cancelled');
  });

  // Build audit F4: an accepted change raises `version`, so that the card of a closed decision reads the decision again.
  it('raises the card\'s version once after an accepted change of a closed decision, with no loop and no lost comment text', async () => {
    const api = mockApi({ workItems: WORK, details: RECORD });
    const answer = { ...item('d2', { display_name: 'Closed question', type: 'decision', status: 'proposed' }), ...READ_KEYS, ...RECORD.d2, comments: [], prdReview: null, updated_at: '2026-12-22T12:00:00.000004+00:00' };
    api.on((req) => (req.path === '/api/work-items/d2/change' ? { status: 200, body: answer } : undefined));
    const versions: number[] = [];
    function TestCard({ version }: DecisionCardProps) {
      if (versions[versions.length - 1] !== version) versions.push(version);
      return createElement('span', { 'data-version': version });
    }
    const onClose = () => undefined;
    const user = userEvent.setup();
    render(createElement(WorkItemModal, { itemId: 'd2', username: 'alice', onClose, onAnswered: onClose, card: TestCard }));
    const d = await screen.findByRole('dialog');
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), 'Half a thought');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/d2').length;
    await user.selectOptions(within(d).getByRole('combobox', { name: 'Status' }), 'proposed');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(d.querySelector('[data-version]')).toHaveAttribute('data-version', '1'));
    await new Promise((r) => setTimeout(r, 50));
    expect(versions).toEqual([0, 1]);
    expect(api.requests.filter((r) => r.path === '/api/work-items/d2').length).toBe(reads);
    expect(api.requests.filter((r) => r.path === '/api/work-items/d2/change')).toHaveLength(1);
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Half a thought');
    expect(d.querySelector('[data-field="status"]')).toHaveTextContent('proposed');
  });

  it("shows Core's answer to an added link and tells the view behind", async () => {
    const announced: WorkItem[] = [];
    const listen = (e: Event) => announced.push((e as CustomEvent<WorkItem>).detail);
    window.addEventListener('vertair:work-item-changed', listen);
    const api = mockApi({ workItems: WORK, details: RECORD });
    const links = [...RECORD.a1.links!, { id: 'l2', linkType: 'relates-to', direction: 'from' as const, item: { id: 'a3', display_name: 'Alpha bare', status: 'ready' } }];
    const answer = { ...item('a1', { display_name: 'Alpha story' }), ...RECORD.a1, links, description: 'Plain', comments: [], decision: null, commentable: true, prdReview: null, updated_at: '2026-12-20T09:30:00.000001+00:00' };
    api.on((req) => (req.path === '/api/work-items/a1/links' ? { status: 200, body: answer } : undefined));
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    const region = await within(d).findByRole('region', { name: 'Links' });
    await user.click(within(region).getByRole('button', { name: 'Add a link' }));
    const form = within(region).getByRole('form', { name: 'Add a link' });
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Link' }), 'Related to');
    await user.click(await within(form).findByRole('radio', { name: /Alpha bare/ }));
    expect(within(form).queryByRole('radio', { name: /Alpha story/ })).toBeNull();
    expect(within(form).queryByRole('radio', { name: /Beta bug/ })).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(region).toHaveTextContent('Related to'));
    window.removeEventListener('vertair:work-item-changed', listen);
    expect(api.requests.filter((r) => r.path === '/api/work-items/a1/links').map((r) => JSON.parse(String(r.body)) as unknown)).toEqual([{ linkType: 'relates-to', direction: 'from', item: 'a3' }]);
    expect(announced.map((i) => i.id)).toEqual(['a1']);
    expect(announced[0]).not.toHaveProperty('links');
  });
});

describe('Complete and File a Work Item REQ-06, REQ-07: the editor in the modal', () => {
  const CHOICES = { statuses: ['in-review', 'in-progress', 'cancelled'], agents: ['coder'], people: ['alice'], linkTypes: [] };
  const STORY = { work_item_id: 'a1', behavior: 'It works.', acceptance_criteria: 'It is checked.', constraints: 'One host.', edge_cases: 'None known.', out_of_scope: 'More.', value_hypothesis: '', test_measurement: '' };
  const NEWER = '2026-12-27T11:00:00.000005+00:00';
  const WORK = [item('a1', { display_name: 'Alpha story', status: 'in-review' }), ...ITEMS.slice(1)];
  const RECORD: Record<string, Partial<WorkItemDetail>> = { ...DETAILS, a1: { ...DETAILS.a1, storyDetail: STORY, writes_files: ['services/a/'], choices: CHOICES } };
  const ACCEPTANCE = { status: 'in-review', canAccept: false, reason: 'The story has no acceptance criteria to accept.', reviewId: 'r1', deployment: null, check: null, criteria: [], records: [] };
  const full = (patch: Partial<WorkItemDetail>): WorkItemDetail => ({ ...item('a1', { display_name: 'Alpha story', status: 'in-review' }), ...READ_KEYS, ...RECORD.a1, description: null, comments: [], decision: null, commentable: true, prdReview: null, ...patch }) as WorkItemDetail;
  const acceptanceReads = (api: MockApi) => api.requests.filter((r) => r.path === '/api/work-items/a1/acceptance' && r.method === 'GET').length;
  const changes = (api: MockApi) => api.requests.filter((r) => r.path === '/api/work-items/a1/change').map((r) => JSON.parse(String(r.body)) as unknown);

  it('shows Edit on the story and on the lists of an open story, and none for a done item or an open decision', async () => {
    setup('#/tasks?project=alpha&item=a1', { workItems: WORK, details: RECORD });
    const d = await dialog();
    expect(await within(d).findByRole('button', { name: EDITOR_NAMES.story })).toBeInTheDocument();
    expect(within(d).getByRole('button', { name: EDITOR_NAMES.lists })).toBeInTheDocument();
    expect(within(d).getByRole('region', { name: 'Files and services' })).toHaveTextContent('services/a/');
  });

  it.each([
    ['a done story', 'a1', [item('a1', { display_name: 'Alpha story', status: 'done' }), ...ITEMS.slice(1)]],
    ['an open decision', 'd1', WORK],
  ])('shows no Edit for %s', async (_name, id, work) => {
    setup(`#/tasks?project=alpha&item=${id}`, { workItems: work, details: RECORD });
    const d = await dialog();
    await waitFor(() => expect(d.querySelector('[data-field="type"]')).not.toBeNull());
    if (id === 'a1') await within(d).findByRole('region', { name: 'Files and services' });
    expect(within(d).queryByRole('button', { name: /^Edit/ })).toBeNull();
  });

  it('reads the acceptance again after an accepted edit, and not after a comment', async () => {
    const api = mockApi({ workItems: WORK, details: RECORD, acceptance: { a1: ACCEPTANCE as never } });
    api.on((req) => (req.path === '/api/work-items/a1/change' ? { status: 200, body: full({ updated_at: NEWER, writes_services: ['orders'] }) } : undefined));
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await waitFor(() => expect(acceptanceReads(api)).toBe(1));
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), 'A note');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await within(d).findByText('A note');
    await new Promise((r) => setTimeout(r, 30));
    expect(acceptanceReads(api)).toBe(1);
    await user.click(within(d).getByRole('button', { name: EDITOR_NAMES.lists }));
    const form = within(d).getByRole('form', { name: EDITOR_NAMES.lists });
    await user.type(within(form).getByRole('textbox', { name: 'Services it will change' }), 'orders');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(acceptanceReads(api)).toBe(2));
    expect(changes(api)).toEqual([{ updatedAt: DEFAULT_UPDATED_AT, writesServices: ['orders'] }]);
    expect(within(d).getByRole('region', { name: 'Files and services' })).toHaveTextContent('orders');
  });

  it("keeps the typed text when the status control brings a newer item: both texts show, and an unedited field follows it and is not sent", async () => {
    const api = mockApi({ workItems: WORK, details: RECORD });
    const other = full({ status: 'in-progress', updated_at: NEWER, storyDetail: { ...STORY, constraints: 'Two hosts.', behavior: 'It works well.' } });
    api.on((req) => {
      if (req.path !== '/api/work-items/a1/change') return undefined;
      const body = JSON.parse(String(req.body)) as Record<string, unknown>;
      return { status: 200, body: body.status !== undefined ? other : { ...other, updated_at: '2026-12-27T12:00:00.000006+00:00' } };
    });
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: EDITOR_NAMES.story }));
    const form = () => within(d).getByRole('form', { name: EDITOR_NAMES.story });
    const area = (name: string) => within(form()).getByRole('textbox', { name }) as HTMLTextAreaElement;
    await user.clear(area('Constraints'));
    await user.type(area('Constraints'), 'Three hosts.');
    const status = within(d).getByRole('form', { name: 'Change the status and assignees' });
    await user.selectOptions(within(status).getByRole('combobox', { name: 'Status' }), 'in-progress');
    await user.click(within(status).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(d.querySelector('[data-field="status"]')).toHaveTextContent('in-progress'));
    expect(area('Constraints').value).toBe('Three hosts.');
    const present = form().querySelector('[data-present="constraints"]')!;
    expect(present).toHaveTextContent(PRESENT_TEXT);
    expect(present).toHaveTextContent('Two hosts.');
    expect(area('Behavior').value).toBe('It works well.');
    await user.click(within(form()).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(changes(api)).toHaveLength(2));
    expect(changes(api)[1]).toEqual({ updatedAt: NEWER, story: { constraints: 'Three hosts.' } });
  });
});

describe('Build Cost Telemetry REQ-04: the token line in the modal', () => {
  const total = (input: number, output: number, cacheWrite: number, cacheRead: number, unknownSteps = 0) => ({ input, output, cacheWrite, cacheRead, unknownSteps });
  const NONE = total(0, 0, 0, 0);
  const tokens = (item: ReturnType<typeof total>, story: ReturnType<typeof total> | null = null) => ({ sessions: [], item, story });

  /** Opens `id` with `detail` as its single read's own fields, and gives the dialog once its fields show. */
  async function open(id: string, detail: Partial<WorkItemDetail>) {
    setup(`#/tasks?project=alpha&item=${id}`, { details: { ...DETAILS, [id]: { ...DETAILS[id], ...detail } } });
    const d = await dialog();
    await waitFor(() => expect(d.querySelector('[data-field="type"]')).not.toBeNull());
    return d;
  }
  const line = (d: HTMLElement) => d.querySelector('[data-field="tokens"]');

  it("shows a task's four totals, grouped, below the fields and above the description", async () => {
    const d = await open('a2', { tokens: tokens(total(1234, 567, 89, 1011)) });
    expect(line(d)?.textContent).toBe('Tokens: 1,234 input, 567 output, 89 cache write, 1,011 cache read.');
    const fields = d.querySelector('[data-field="type"]')!.closest('p')!;
    expect(fields.nextElementSibling).toBe(line(d));
    expect(line(d)!.nextElementSibling).toBe(within(d).getByRole('region', { name: 'Description' }));
    expect(line(d)).toHaveClass('text-muted-foreground');
  });

  it("shows a story's total with the subtasks, and not the story's own item total", async () => {
    const d = await open('a1', { tokens: tokens(total(1, 2, 3, 4), total(1234, 567, 89, 1011)) });
    expect(line(d)?.textContent).toBe('Tokens, with the subtasks: 1,234 input, 567 output, 89 cache write, 1,011 cache read.');
  });

  it('says that one step did not report its counts', async () => {
    const d = await open('a2', { tokens: tokens(total(1234, 567, 89, 1011, 1)) });
    expect(line(d)?.textContent).toBe('Tokens: 1,234 input, 567 output, 89 cache write, 1,011 cache read. 1 step did not report its counts.');
  });

  it('says that two steps did not report their counts', async () => {
    const d = await open('a2', { tokens: tokens(total(1234, 567, 89, 1011, 2)) });
    expect(line(d)?.textContent).toBe('Tokens: 1,234 input, 567 output, 89 cache write, 1,011 cache read. 2 steps did not report their counts.');
  });

  it('shows the zeros and the sentence about the steps when only unknown steps are recorded', async () => {
    const d = await open('a2', { tokens: tokens(total(0, 0, 0, 0, 2)) });
    expect(line(d)?.textContent).toBe('Tokens: 0 input, 0 output, 0 cache write, 0 cache read. 2 steps did not report their counts.');
  });

  it('says that no tokens are recorded for an item with no step', async () => {
    const d = await open('a2', { tokens: tokens(NONE) });
    expect(line(d)?.textContent).toBe('No tokens are recorded.');
  });

  it('says that no tokens are recorded for a story with no step', async () => {
    const d = await open('a1', { tokens: tokens(NONE, NONE) });
    expect(line(d)?.textContent).toBe('No tokens are recorded.');
  });

  it('shows no line for an open decision whose answer holds tokens', async () => {
    const d = await open('d1', { tokens: tokens(total(1234, 567, 89, 1011)) });
    await waitFor(() => expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(line(d)).toBeNull();
  });

  it('shows no line for a closed decision whose answer holds tokens', async () => {
    const d = await open('d2', { tokens: tokens(total(1234, 567, 89, 1011)) });
    await waitFor(() => expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(line(d)).toBeNull();
  });

  it('shows no line for an answer without the field', async () => {
    const d = await open('a2', {});
    expect(within(d).getByRole('region', { name: 'Description' })).toBeInTheDocument();
    expect(line(d)).toBeNull();
  });

  it('listedOf leaves tokens out, as it does the single read\'s other fields', () => {
    const detail = {
      ...ITEMS[1],
      ...READ_KEYS,
      description: null,
      comments: [],
      decision: null,
      commentable: true,
      tokens: tokens(total(1, 2, 3, 4)),
    } as WorkItemDetail;
    const listed = listedOf(detail);
    expect(listed).not.toHaveProperty('tokens');
    expect(listed).toEqual(ITEMS[1]);
  });
});

describe('Features View REQ-03: the row "Feature" in the modal', () => {
  const CHOICES = { statuses: ['proposed', 'ready'], agents: ['coder'], people: ['alice'], linkTypes: ['blocks'] };
  const FEATURE = { id: 'doc-row-3', name: 'vertair-source/prds/work-in-the-ui/features/row-3.md' };
  const REPLACED = { id: 'doc-replaced-1', name: 'vertair-source/prds/old/features/replaced-1.md' };
  const STORIES: WorkItem[] = [
    item('s1', { display_name: 'Story with a feature', feature: FEATURE }),
    item('s2', { display_name: 'Story without a feature', feature: null }),
    item('s3', { display_name: 'Story with a replaced feature', feature: REPLACED }),
    item('t1', { display_name: 'Subtask of s1', type: 'subtask', feature: FEATURE }),
    item('k1', { display_name: 'A task', type: 'task', feature: null }),
  ];
  const DETAILED: Record<string, Partial<WorkItemDetail>> = { s1: { choices: CHOICES }, s2: { choices: CHOICES }, s3: { choices: CHOICES }, t1: { choices: CHOICES }, k1: { choices: CHOICES } };
  // Every project gets the seeded features, so that the choices of `alpha` are the seeded ones.
  const open = (id: string, options: Parameters<typeof mockApi>[0] = {}) => {
    const api = mockApi({ workItems: STORIES, details: DETAILED, features: () => SEEDED_FEATURES, ...options });
    const user = renderApp(`#/tasks?project=alpha&item=${id}`);
    return { api, user };
  };
  const row = (d: HTMLElement) => d.querySelector('[data-field="feature"]') as HTMLElement;
  const changes = (api: MockApi, id: string) => api.requests.filter((r) => r.path === `/api/work-items/${id}/change`).map((r) => JSON.parse(String(r.body)) as unknown);
  const featureForm = (d: HTMLElement) => within(within(d).getByRole('form', { name: 'Change the feature' }));
  const select = (d: HTMLElement) => featureForm(d).getByRole('combobox', { name: 'Feature' });
  const groupsOf = (box: HTMLElement) => [...box.querySelectorAll('optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)]);
  const answerOf = (id: string, feature: WorkItem['feature'], updated_at = '2026-12-30T10:00:00.000002+00:00'): WorkItemDetail =>
    ({ ...STORIES.find((s) => s.id === id)!, ...READ_KEYS, choices: CHOICES, description: null, comments: [], decision: null, commentable: true, feature, updated_at }) as WorkItemDetail;

  it("shows a story's feature as a link to the feature's modal in the Features view, without item, so the modal closes", async () => {
    const { user } = open('s1');
    const d = await dialog();
    const link = await within(d).findByRole('link', { name: FEATURE.name });
    expect(link).toHaveAttribute('href', '#/features?project=alpha&open=doc-row-3');
    expect(row(d).closest('p')).toHaveTextContent(`Feature: ${FEATURE.name}`);
    await user.click(link);
    // The work item modal closes, and the feature modal (Features View REQ-12) opens over the Features view in its place.
    expect(await screen.findByRole('dialog', { name: 'Features View' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Story with a feature' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(window.location.hash).toBe('#/features?project=alpha&open=doc-row-3');
  });

  it('shows "No feature", without a link, for a story without one', async () => {
    open('s2');
    const d = await dialog();
    await waitFor(() => expect(row(d)).toHaveTextContent('No feature'));
    expect(within(row(d)).queryByRole('link')).toBeNull();
  });

  it('shows "Change feature" only where the other edit controls show: when choices is not null', async () => {
    open('s1', { details: { s1: { choices: null } } });
    const d = await dialog();
    await within(d).findByRole('link', { name: FEATURE.name });
    expect(within(d).queryByRole('button', { name: 'Change feature' })).toBeNull();
  });

  it('opens a select of "No feature" and the features grouped by PRD, without replaced ones and planned rows; Cancel sends nothing', async () => {
    const { api, user } = open('s1');
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    const box = select(d);
    expect(box).toHaveValue('doc-row-3');
    await waitFor(() => expect(groupsOf(box).length).toBe(3));
    expect(within(box).getAllByRole('option')[0]).toHaveTextContent('No feature');
    expect(groupsOf(box)).toEqual([
      ['Core Platform', ['Delivered Document', 'Document In Progress', 'Audited Document']],
      ['Work in the UI', ['All Stories Done', 'One Story Done', 'Features View', 'One Story Started', 'Nothing Started', 'No Status']],
      ['No PRD', ['Without A PRD']],
    ]);
    expect(featureForm(d).getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.selectOptions(box, 'doc-row-1');
    await user.click(featureForm(d).getByRole('button', { name: 'Cancel' }));
    expect(within(d).queryByRole('form', { name: 'Change the feature' })).toBeNull();
    expect(within(d).getByRole('link', { name: FEATURE.name })).toBeInTheDocument();
    expect(changes(api, 's1')).toEqual([]);
  });

  it("sends only the feature with the read's updatedAt, and shows Core's answer", async () => {
    const { api, user } = open('s2');
    const chosen = { id: 'doc-row-1', name: 'vertair-source/prds/work-in-the-ui/features/row-1.md' };
    api.on((req) => (req.path === '/api/work-items/s2/change' ? { status: 200, body: answerOf('s2', chosen) } : undefined));
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(groupsOf(select(d)).length).toBe(3));
    await user.selectOptions(select(d), 'doc-row-1');
    await user.click(featureForm(d).getByRole('button', { name: 'Save' }));
    expect(await within(d).findByRole('link', { name: chosen.name })).toHaveAttribute('href', '#/features?project=alpha&open=doc-row-1');
    expect(within(d).queryByRole('form', { name: 'Change the feature' })).toBeNull();
    expect(changes(api, 's2')).toEqual([{ updatedAt: DEFAULT_UPDATED_AT, feature: 'doc-row-1' }]);
  });

  it('"No feature" removes the link with null', async () => {
    const { api, user } = open('s1');
    api.on((req) => (req.path === '/api/work-items/s1/change' ? { status: 200, body: answerOf('s1', null) } : undefined));
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    await user.selectOptions(select(d), '');
    await user.click(featureForm(d).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(row(d)).toHaveTextContent('No feature'));
    expect(changes(api, 's1')).toEqual([{ updatedAt: DEFAULT_UPDATED_AT, feature: null }]);
  });

  it('shows a present feature that is not among the choices as the chosen entry, and saving without a change sends nothing', async () => {
    const { api, user } = open('s3');
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    const box = select(d);
    await waitFor(() => expect(groupsOf(box).length).toBe(3));
    expect(box).toHaveValue('doc-replaced-1');
    expect((box as HTMLSelectElement).selectedOptions[0]).toHaveTextContent(REPLACED.name);
    expect(groupsOf(box).flatMap(([, names]) => names)).not.toContain('Replaced Plan');
    const save = featureForm(d).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.click(save);
    expect(changes(api, 's3')).toEqual([]);
  });

  it("keeps the choice and shows Core's message on a refusal", async () => {
    const { api, user } = open('s2');
    api.on((req) => (req.path === '/api/work-items/s2/change' ? { status: 409, body: { error: 'FEATURE_NOT_OFFERED', message: 'The document is replaced.' } } : undefined));
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(groupsOf(select(d)).length).toBe(3));
    await user.selectOptions(select(d), 'doc-row-1');
    await user.click(featureForm(d).getByRole('button', { name: 'Save' }));
    expect(await featureForm(d).findByRole('alert')).toHaveTextContent('The document is replaced.');
    expect(select(d)).toHaveValue('doc-row-1');
    expect(row(d)).toHaveTextContent('No feature');
  });

  it('reads the item again after ITEM_CHANGED, says so, and keeps the choice', async () => {
    const { api, user } = open('s2');
    api.on((req) => (req.path === '/api/work-items/s2/change' ? { status: 409, body: { error: 'ITEM_CHANGED', message: 'Changed.' } } : undefined));
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(groupsOf(select(d)).length).toBe(3));
    const reads = api.requests.filter((r) => r.path === '/api/work-items/s2').length;
    await user.selectOptions(select(d), 'doc-row-1');
    await user.click(featureForm(d).getByRole('button', { name: 'Save' }));
    expect(await featureForm(d).findByRole('alert')).toHaveTextContent(ITEM_CHANGED_TEXT);
    expect(api.requests.filter((r) => r.path === '/api/work-items/s2').length).toBe(reads + 1);
    expect(select(d)).toHaveValue('doc-row-1');
    expect(ITEM_CHANGED_UNREAD_TEXT).not.toBe(ITEM_CHANGED_TEXT);
  });

  it('reads the item again when no answer arrives, says the change may or may not be saved, and keeps the choice', async () => {
    const { api, user } = open('s2');
    api.on((req) => {
      if (req.path === '/api/work-items/s2/change') throw new TypeError('Failed to fetch');
      return undefined;
    });
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(groupsOf(select(d)).length).toBe(3));
    await user.selectOptions(select(d), 'doc-row-1');
    await user.click(featureForm(d).getByRole('button', { name: 'Save' }));
    expect(await featureForm(d).findByRole('alert')).toHaveTextContent(LOST_TEXT);
    expect(select(d)).toHaveValue('doc-row-1');
  });

  it('offers only "No feature" and says so when the features cannot be loaded', async () => {
    const { user } = open('s1', { features: () => undefined });
    const d = await dialog();
    await user.click(await within(d).findByRole('button', { name: 'Change feature' }));
    expect(await within(d).findByText(FEATURES_UNREAD_TEXT)).toBeInTheDocument();
    expect(within(select(d)).getAllByRole('option').map((o) => o.textContent)).toEqual(['No feature', FEATURE.name]);
  });

  it("shows a subtask's parent feature as text, without a link and without the button", async () => {
    open('t1');
    const d = await dialog();
    await waitFor(() => expect(row(d)).toHaveTextContent(FEATURE.name));
    expect(within(d).queryByRole('link', { name: FEATURE.name })).toBeNull();
    expect(within(d).queryByRole('button', { name: 'Change feature' })).toBeNull();
  });

  it('shows no row for an item that is neither a story nor a subtask', async () => {
    open('k1');
    const d = await dialog();
    await within(d).findByRole('combobox', { name: 'Agent' });
    expect(row(d)).toBeNull();
  });
});

describe('Focus: the modal keeps the keyboard focus after a request', () => {
  /** A dialog with a send button that a refusal removes, or leaves disabled, through `useSendFocus`. */
  function Probe({ after }: { after: 'gone' | 'disabled' | 'outside' }) {
    const [sending, setSending] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const button = useRef<HTMLButtonElement>(null);
    useSendFocus(notice, sending, button);
    const send = () => {
      setSending(true);
      (document.activeElement as HTMLElement).blur();
      setTimeout(() => {
        setSending(false);
        setNotice('Refused');
      }, 0);
    };
    const control =
      after === 'gone' && notice !== null ? null : (
        <button ref={button} type="button" disabled={sending || (after === 'disabled' && notice !== null)} onClick={send}>
          Send
        </button>
      );
    if (after === 'outside') return <div>{notice === null && control}</div>;
    return (
      <div role="dialog" aria-label="Probe" tabIndex={-1}>
        {control}
        {notice !== null && <p role="alert">{notice}</p>}
      </div>
    );
  }

  it.each([['gone'], ['disabled']] as const)('when the button is %s after a refusal, the dialog that was around it has the focus', async (after) => {
    const user = userEvent.setup();
    render(<Probe after={after} />);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Probe' })).toHaveFocus());
  });

  it('outside a dialog, a button that is gone leaves the focus where it is', async () => {
    const user = userEvent.setup();
    const { container } = render(<Probe after="outside" />);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(container.querySelector('button')).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.body).toHaveFocus();
  });

  it.each([
    ['Tab', 'first', '{Tab}'],
    ['Shift+Tab', 'last', '{Shift>}{Tab}{/Shift}'],
  ])('%s with the focus on the page\'s body goes to the %s control of the dialog, never to the page behind', async (_, end, keys) => {
    const { user } = setup('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await within(d).findByRole('textbox', { name: 'Comment' });
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    await user.keyboard(keys);
    const items = [...d.querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(items[end === 'first' ? 0 : items.length - 1]).toHaveFocus();
  });

  it('the Tab rule on the page\'s body does nothing while the modal stands inside an inert element', async () => {
    const { user } = setup('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    await within(d).findByRole('textbox', { name: 'Comment' });
    (document.activeElement as HTMLElement).blur();
    d.parentElement!.setAttribute('inert', '');
    expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(true);
    expect(document.body).toHaveFocus();
    d.parentElement!.removeAttribute('inert');
    await user.keyboard('{Tab}');
    expect(d.querySelector<HTMLElement>(FOCUSABLE)).toHaveFocus();
  });

  it('Escape still closes the modal after the focus fell to the body', async () => {
    const { user } = setup('#/tasks?project=alpha&item=a1');
    await dialog();
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

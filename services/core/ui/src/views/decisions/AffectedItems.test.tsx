import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AffectedItem, Decision } from '../../platform/decisions';
import { mockApi, renderApp } from '../../testing/mockApi';
import { AffectedItems } from './AffectedItems';
import { answered, decision, mockDecisions } from './mockDecisions';

/** REQ-05 of the affects brief: the items a decision affects, on the card, through the whole page against the mocked API. */

const STORY: AffectedItem = { id: '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e', name: 'Orders survive a restart', type: 'story', status: 'blocked', link: 'blocks' };
const TASK: AffectedItem = { id: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f', name: 'Write the migration', type: 'task', status: 'ready', link: 'relates-to' };

function setup(seed: Decision) {
  const listed = (a: AffectedItem) => ({ id: a.id, type: a.type, display_name: a.name, status: a.status, assignee_agent_id: null, assignee_user: null, priority: 0, project: 'alpha' });
  const api = mockApi({ workItems: (seed.affects ?? []).map(listed) });
  mockDecisions(api, [seed]);
  const user = renderApp(`#/decisions?item=${seed.id}`);
  return { api, user };
}

const card = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="decision-card"]');
    expect(el?.querySelector('[data-field="outcome"]')).toBeInstanceOf(HTMLElement);
    return el!;
  });

/** The list behind the modal shows the same controls, so the queries stay inside the card. */
const inCard = () => within(document.querySelector<HTMLElement>('[data-slot="decision-card"]')!);

const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

const clipboard = (writeText: (text: string) => Promise<void>) => Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

afterEach(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));

describe('REQ-05: the card shows the affected items', () => {
  it('shows each item between the number and the description, with name, type, status, link and full UUID', async () => {
    setup(decision('d1', { affects: [STORY, TASK] }));
    const el = await card();
    const section = within(el).getByRole('region', { name: 'Affected items' });
    expect(follows(el.querySelector('[data-field="decision-number"]')!, section)).toBe(true);
    expect(follows(section, within(el).getByRole('region', { name: 'Description' }))).toBe(true);
    const rows = [...section.querySelectorAll('[data-affected]')];
    expect(rows.map((r) => r.getAttribute('data-affected'))).toEqual([STORY.id, TASK.id]);
    expect(within(section).getByRole('link', { name: STORY.name })).toBeInTheDocument();
    const [story, task] = rows;
    expect(story.querySelector('[data-field="link"]')).toHaveTextContent(/^Blocks$/);
    expect(task.querySelector('[data-field="link"]')).toHaveTextContent(/^Relates to$/);
    expect(story.querySelector('[data-field="type"]')).toHaveTextContent('story');
    expect(story.querySelector('[data-field="status"]')).toHaveTextContent('blocked');
    expect(story.querySelector('[data-field="uuid"]')!.textContent).toBe(STORY.id);
    expect(story.querySelector('[data-field="uuid"]')).toHaveClass('select-all', 'break-all');
  });

  it('opens the affected item from its name, and Back returns to the decision', async () => {
    const { user } = setup(decision('d1', { affects: [STORY] }));
    await card();
    await user.click(inCard().getByRole('link', { name: STORY.name }));
    expect(await screen.findByRole('dialog', { name: STORY.name })).toBeInTheDocument();
    expect(window.location.hash).toContain(`item=${STORY.id}`);
    window.history.back();
    expect(await screen.findByRole('dialog', { name: 'Question d1' })).toBeInTheDocument();
    expect(window.location.hash).toContain('item=d1');
  });

  it('puts exactly the UUID on the clipboard and says that it copied', async () => {
    const { user } = setup(decision('d1', { affects: [STORY] }));
    await card();
    const writeText = vi.fn(() => Promise.resolve());
    clipboard(writeText);
    const control = inCard().getByRole('button', { name: `Copy the UUID of ${STORY.name}` });
    await user.click(control);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(STORY.id);
    await waitFor(() => expect(control).toHaveTextContent('Copied'));
  });

  it('says so when the browser refuses, and the UUID stays there to select', async () => {
    const { user } = setup(decision('d1', { affects: [STORY] }));
    const el = await card();
    clipboard(() => Promise.reject(new DOMException('denied', 'NotAllowedError')));
    const control = inCard().getByRole('button', { name: `Copy the UUID of ${STORY.name}` });
    await user.click(control);
    await waitFor(() => expect(control).toHaveTextContent('Copy refused: select the UUID'));
    expect(el.querySelector('[data-field="uuid"]')!.textContent).toBe(STORY.id);
  });

  it('says so too when the browser has no clipboard at all', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<AffectedItems items={[STORY]} />);
    await user.click(screen.getByRole('button', { name: `Copy the UUID of ${STORY.name}` }));
    expect(await screen.findByText('Copy refused: select the UUID')).toBeInTheDocument();
  });

  it('puts no interactive element inside another', async () => {
    setup(answered('d1', '2', 'ready', { affects: [STORY, TASK] }));
    const el = await card();
    await inCard().findByRole('button', { name: 'Mark done' });
    const interactive = [...el.querySelectorAll('a, button, input, select, textarea')];
    expect(interactive.length).toBeGreaterThan(4);
    for (const e of interactive) expect(e.parentElement!.closest('a, button')).toBeNull();
  });

  it('shows no heading for a decision that affects nothing, or from a Core that sends no affects', async () => {
    setup(decision('d1', { affects: [] }));
    const el = await card();
    expect(within(el).queryByRole('region', { name: 'Affected items' })).toBeNull();
    expect(el).not.toHaveTextContent('Affects');
    const { container } = render(<AffectedItems items={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});

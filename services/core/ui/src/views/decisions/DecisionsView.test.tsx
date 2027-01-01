import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { AffectedItem, Decision } from '../../platform/decisions';
import type { WorkItem } from '../../platform/workItems';
import { mockApi, renderApp } from '../../testing/mockApi';
import { answered, decision, mockDecisions } from './mockDecisions';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../../platform/activity', async (actual) => ({ ...(await actual<typeof import('../../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

/** Decision Card REQ-03: the Decisions view and the number in the shell, through the whole page against the mocked API. */

const story = (project: string): WorkItem => ({ id: `s-${project}`, project, type: 'story', display_name: 'S', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0 });

/** PRD AC-01's seed: two people, four open decisions (three for alice and one for bob), and one done. */
const SEED = [
  decision('a1', { created_at: '2026-12-20T01:00:00Z' }),
  decision('a2', { created_at: '2026-12-20T02:00:00Z', project: 'beta' }),
  decision('a3', { created_at: '2026-12-20T03:00:00Z' }),
  decision('b1', { created_at: '2026-12-20T04:00:00Z', assignee_user: 'bob' }),
  answered('z1', '2', 'done', { created_at: '2026-12-19T00:00:00Z', status: 'done', outcome: 'recorded' }),
];

function setup(hash = '#/decisions', seed = SEED, options: Parameters<typeof mockDecisions>[2] = {}) {
  const api = mockApi({ workItems: [story('alpha'), story('beta'), story('gamma')] });
  const core = mockDecisions(api, seed, options);
  return { api, core, user: renderApp(hash) };
}

const rows = async (ids: string[]) => {
  await waitFor(() => expect([...document.querySelectorAll('[data-decision]')].map((r) => r.getAttribute('data-decision'))).toEqual(ids));
};
const row = (id: string) => document.querySelector<HTMLElement>(`[data-decision="${id}"]`)!;
const waitingCount = () => document.querySelector('[data-field="waiting"]')?.textContent;

describe('REQ-03: the Decisions view', () => {
  it('lists the open decisions put to the person, oldest first, with each field; the filters show everyone and the closed ones', async () => {
    const { user } = setup();
    await rows(['a1', 'a2', 'a3']);
    expect(row('a2').querySelector('[data-field="question"]')).toHaveTextContent('Question a2');
    expect(row('a2').querySelector('[data-field="project"]')).toHaveTextContent('beta');
    expect(row('a2').querySelector('[data-field="assignee"]')).toHaveTextContent('alice');
    expect(row('a2').querySelector('[data-field="age"]')).toHaveTextContent(/ago$/);
    expect(row('a2').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
    await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    await rows(['a1', 'a2', 'a3', 'b1']);
    expect(window.location.hash).toBe('#/decisions?mine=0');
    await user.click(screen.getByRole('checkbox', { name: 'Include closed decisions' }));
    await rows(['a1', 'a2', 'a3', 'b1', 'z1']);
    expect(row('z1').querySelector('[data-field="outcome"]')).toHaveTextContent('Recorded');
  });

  it('lists a decision with no description beside the others', async () => {
    setup('#/decisions', [decision('a1'), decision('n1', { description: null, created_at: '2026-12-21T00:00:00Z' })]);
    await rows(['a1', 'n1']);
    expect(row('n1').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('takes its filters from the fragment, so that a reload keeps them', async () => {
    setup('#/decisions?project=alpha&mine=0&closed=1');
    await rows(['a1', 'a3', 'b1', 'z1']);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha'));
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Include closed decisions' })).toBeChecked();
  });

  it('offers a project that has work items and no decision', async () => {
    const { user } = setup();
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Project' }), await screen.findByRole('option', { name: 'gamma' }));
    expect(await screen.findByText('No decisions.')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/decisions?project=gamma');
  });

  it('puts open decisions first, then the answers not yet recorded, then the rest, and does not count a re-presented one', async () => {
    setup('#/decisions', [
      answered('r1', '4', 'done', { outcome: 're-presented', rePresentedBy: 'o2', created_at: '2026-12-01T00:00:00Z' }),
      answered('t1', '2', 'ready', { created_at: '2026-12-02T00:00:00Z' }),
      decision('o1', { created_at: '2026-12-03T00:00:00Z' }),
      decision('o2', { created_at: '2026-12-04T00:00:00Z' }),
    ]);
    await rows(['o1', 'o2', 't1', 'r1']);
    expect(row('r1').querySelector('[data-field="outcome"]')).toHaveTextContent('Re-presented');
    await waitFor(() => expect(waitingCount()).toBe('2'));
  });

  it('says Closed without an answer for a closed one, a custom closed status included', async () => {
    setup('#/decisions?closed=1', [decision('o1'), decision('x1', { status: 'dropped' })], { closedStatuses: ['dropped'] });
    await rows(['o1', 'x1']);
    expect(row('x1').querySelector('[data-field="outcome"]')).toHaveTextContent('Closed without an answer.');
    expect(row('o1').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
  });

  it('opens a row in the modal without reading the list again; an answer then changes the row and the number without a reload', async () => {
    const { api, user } = setup('#/decisions?project=alpha');
    await rows(['a1', 'a3']);
    await waitFor(() => expect(waitingCount()).toBe('3'));
    const lists = () => api.requests.filter((r) => r.path.startsWith('/api/decisions?')).length;
    const before = lists();
    await user.click(within(row('a1')).getByRole('link'));
    expect(window.location.hash).toBe('#/decisions?project=alpha&item=a1');
    await waitFor(() => expect(document.querySelector('[data-option="2"]')).not.toBeNull());
    expect(lists()).toBe(before);
    await user.click(document.querySelector('[data-option="2"]')!);
    await waitFor(() => expect(waitingCount()).toBe('2'));
    await rows(['a3', 'a1']);
    expect(row('a1').querySelector('[data-field="outcome"]')).toHaveTextContent('Answer taken: option 2. Waiting to be recorded');
  });

  it('shows why when the list cannot be read', async () => {
    const api = mockApi();
    api.on((req) => (req.path.startsWith('/api/decisions') ? { status: 500, body: { error: 'x', message: 'Core is down.' } } : undefined));
    renderApp('#/decisions');
    expect(await screen.findByRole('alert')).toHaveTextContent('Core is down');
  });
});

describe('REQ-13: the number of each decision in the list', () => {
  it('shows "Decision N" in each row, before the question, and no number for a decision from an older Core', async () => {
    const old = decision('a2', { created_at: '2026-12-20T02:00:00Z' });
    delete old.decisionNumber;
    setup('#/decisions', [decision('a1', { created_at: '2026-12-20T01:00:00Z', decisionNumber: 3 }), old]);
    await rows(['a1', 'a2']);
    const number = row('a1').querySelector('[data-field="decision-number"]')!;
    expect(number).toHaveTextContent(/^Decision 3$/);
    expect(number.compareDocumentPosition(row('a1').querySelector('[data-field="question"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row('a2').querySelector('[data-field="decision-number"]')).toBeNull();
    expect(row('a2').textContent).not.toContain('undefined');
  });
});

describe('REQ-03: the number beside the Decisions entry', () => {
  it('counts the open decisions put to the person in every project, on any view, and reads again on a change of view', async () => {
    const { core, user } = setup('#/tasks');
    await waitFor(() => expect(waitingCount()).toBe('3'));
    core.change('b1', { assignee_user: 'alice' });
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await waitFor(() => expect(waitingCount()).toBe('4'));
  });

  it('shows no number when the read fails, and the page still works', async () => {
    const api = mockApi();
    api.on((req) => (req.path.startsWith('/api/decisions') ? { status: 500, body: { error: 'x' } } : undefined));
    renderApp('#/tasks');
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/decisions?assignee=me')).toBe(true));
    expect(waitingCount()).toBeUndefined();
    expect(screen.getByRole('link', { name: 'Decisions' })).toBeInTheDocument();
  });
});

// BF-094: the "Filters" button beside the title shows and hides the filters.
describe('BF-094: the filters can be hidden', () => {
  const narrowWindow = () =>
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
    });
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const filtersButton = () => screen.getByRole('button', { name: /^Filters/ });
  const lists = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.startsWith('/api/decisions?')).length;

  it('in a wide window the filters start shown; hiding them makes no read and leaves the address', async () => {
    const { api, user } = setup('#/decisions?project=alpha');
    await rows(['a1', 'a3']);
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'true');
    expect(filtersButton()).toHaveAttribute('aria-controls', screen.getByRole('form', { name: 'Filters' }).id);
    const before = lists(api);
    await user.click(filtersButton());
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('form', { name: 'Filters' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Assigned to me' })).toBeNull();
    await rows(['a1', 'a3']);
    await user.click(filtersButton());
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha'));
    expect(lists(api)).toBe(before);
    expect(window.location.hash).toBe('#/decisions?project=alpha');
  });

  it('in a narrow window the filters start hidden and the list is still shown', async () => {
    narrowWindow();
    const { user } = setup();
    await rows(['a1', 'a2', 'a3']);
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox', { name: 'Assigned to me' })).toBeNull();
    await user.click(filtersButton());
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).toBeChecked();
  });

  it('counts each filter that differs from the view with no filter in the address', async () => {
    setup();
    await rows(['a1', 'a2', 'a3']);
    expect(filtersButton()).toHaveTextContent(/^Filters$/);
    cleanup();
    setup('#/decisions?project=alpha&mine=0&closed=1');
    await rows(['a1', 'a3', 'b1', 'z1']);
    expect(filtersButton()).toHaveTextContent(/^Filters \(3\)$/);
    cleanup();
    setup('#/decisions?closed=1');
    await rows(['a1', 'a2', 'a3', 'z1']);
    expect(filtersButton()).toHaveTextContent(/^Filters \(1\)$/);
  });
});

/** REQ-05 and REQ-06 of the affects brief: the affected items and "Mark done" in a row, beside its link and never inside it. */
describe('affects brief REQ-05: a row shows the affected items', () => {
  const STORY: AffectedItem = { id: '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e', name: 'Orders survive a restart', type: 'story', status: 'blocked', link: 'blocks' };
  const TASK: AffectedItem = { id: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f', name: 'Write the migration', type: 'task', status: 'ready', link: 'relates-to' };
  const listed = (a: AffectedItem): WorkItem => ({ id: a.id, type: a.type, display_name: a.name, status: a.status, assignee_agent_id: null, assignee_user: null, priority: 0, project: 'alpha' });
  const setupAffects = (seed: Decision[]) => {
    const api = mockApi({ workItems: [STORY, TASK].map(listed) });
    const core = mockDecisions(api, seed);
    return { api, core, user: renderApp('#/decisions') };
  };
  const interactive = 'a, button, input, select, textarea, [tabindex]';
  afterEach(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));

  it('shows each item with name, type, status, link and full UUID, beside the row link and not in it', async () => {
    setupAffects([decision('d1', { affects: [STORY, TASK] })]);
    await rows(['d1']);
    const link = row('d1').querySelector('[data-slot="row-link"]')!;
    const section = within(row('d1')).getByRole('region', { name: 'Affected items' });
    expect(link.contains(section)).toBe(false);
    expect(link.querySelectorAll(interactive)).toHaveLength(0);
    for (const el of row('d1').querySelectorAll(interactive)) expect(el.parentElement!.closest(interactive)).toBeNull();
    const [story, task] = [...section.querySelectorAll('[data-affected]')];
    expect(story.getAttribute('data-affected')).toBe(STORY.id);
    expect(story.querySelector('[data-field="link"]')).toHaveTextContent(/^Blocks$/);
    expect(task.querySelector('[data-field="link"]')).toHaveTextContent(/^Relates to$/);
    expect(story.querySelector('[data-field="type"]')).toHaveTextContent('story');
    expect(story.querySelector('[data-field="status"]')).toHaveTextContent('blocked');
    expect(story.querySelector('[data-field="uuid"]')!.textContent).toBe(STORY.id);
    expect(within(section).getByRole('link', { name: STORY.name })).toHaveAttribute('href', expect.stringContaining(`item=${STORY.id}`));
  });

  it('shows no heading for a decision that affects nothing', async () => {
    setupAffects([decision('d1')]);
    await rows(['d1']);
    expect(within(row('d1')).queryByRole('region', { name: 'Affected items' })).toBeNull();
    expect(row('d1').textContent).not.toContain('Affects');
  });

  it('opens the affected item from its name, and Back returns to the list', async () => {
    const { user } = setupAffects([decision('d1', { affects: [STORY] })]);
    await rows(['d1']);
    await user.click(within(row('d1')).getByRole('link', { name: STORY.name }));
    expect(await screen.findByRole('dialog', { name: STORY.name })).toBeInTheDocument();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/decisions');
    await rows(['d1']);
  });

  it('copies exactly the UUID from the row and says that it copied', async () => {
    const { user } = setupAffects([decision('d1', { affects: [STORY] })]);
    await rows(['d1']);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const control = within(row('d1')).getByRole('button', { name: `Copy the UUID of ${STORY.name}` });
    await user.click(control);
    expect(writeText).toHaveBeenCalledWith(STORY.id);
    await waitFor(() => expect(control).toHaveTextContent('Copied'));
    expect(window.location.hash).toBe('#/decisions');
  });
});

describe('affects brief REQ-06: "Mark done" in a row', () => {
  const RECORD = { id: 'r1', chosenOptionNumber: 2, whatHappens: 'Move to Postgres', reason: 'fits' };
  const markDone = (id: string) => within(row(id)).queryByRole('button', { name: 'Mark done' });

  it('shows the control only where the card would, beside the row link', async () => {
    setup('#/decisions?mine=0&closed=1', [
      decision('open'),
      answered('nmi', '4'),
      answered('none', 'Whatever is cheaper'),
      answered('bob', '2', 'ready', { assignee_user: 'bob' }),
      answered('shut', '2', 'done', { status: 'done' }),
      answered('opt2', '2'),
      answered('own', 'Own answer: later'),
      answered('rec', '2', 'done', { outcome: 'recorded', record: RECORD }),
      answered('rep', '4', 'done', { outcome: 're-presented', rePresentedBy: 'open' }),
    ]);
    await waitFor(() => expect(document.querySelectorAll('[data-decision]')).toHaveLength(9));
    for (const id of ['open', 'nmi', 'none', 'bob', 'shut']) expect(markDone(id)).toBeNull();
    for (const id of ['opt2', 'own', 'rec', 'rep']) {
      expect(markDone(id)).not.toBeNull();
      expect(row(id).querySelector('[data-slot="row-link"]')!.contains(markDone(id))).toBe(false);
    }
  });

  it('closes with an empty object; the row leaves the open list and the number is read again', async () => {
    const { api, core, user } = setup('#/decisions', [answered('d1', '2', 'ready', { created_at: '2026-12-01T00:00:00Z' }), decision('a1')]);
    await rows(['a1', 'd1']);
    await waitFor(() => expect(waitingCount()).toBe('1'));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    core.first(async (req) => {
      if (req.path.endsWith('/done')) await held;
      return undefined;
    });
    const control = markDone('d1')!;
    await user.click(control);
    await waitFor(() => expect(control).toBeDisabled());
    const before = api.requests.length;
    release();
    await rows(['a1']);
    expect(core.closes).toEqual([{ id: 'd1', body: {} }]);
    expect(api.requests.slice(before).some((r) => r.path === '/api/decisions?assignee=me')).toBe(true);
    expect(window.location.hash).toBe('#/decisions');
  });

  it("shows Core's refusal beside the control, and the row stays", async () => {
    const { core, user } = setup('#/decisions', [answered('d1', '2')]);
    await rows(['d1']);
    core.first((req) => (req.path.endsWith('/done') ? { status: 409, body: { error: 'GATE', message: 'The project write gate is closed.' } } : undefined));
    await user.click(markDone('d1')!);
    const slot = row('d1').querySelector<HTMLElement>('[data-slot="mark-done"]')!;
    expect(await within(slot).findByRole('alert')).toHaveTextContent('The project write gate is closed.');
    expect(markDone('d1')).toBeEnabled();
    await rows(['d1']);
  });
});

describe('Decision Status REQ-09: the part "With the asker"', () => {
  const back = (id: string, at: string, patch: Partial<Decision> = {}) =>
    answered(id, '3. not yet', 'ready', {
      status: 'needs-clarification',
      outcome: 'with-the-asker',
      settlesNothing: [3, 4],
      answer: { body: '3. not yet', author: 'alice', createdAt: at, relayedBy: null },
      ...patch,
    });
  const part = () => screen.queryByRole('list', { name: 'With the asker' });
  const first = () => screen.queryByRole('list', { name: 'Decisions' });
  const ids = (list: HTMLElement | null) => [...(list?.querySelectorAll('[data-decision]') ?? [])].map((r) => r.getAttribute('data-decision'));

  it('takes such decisions out of the first list and shows them below it, newest answer first, with question, answer and time', async () => {
    setup('#/decisions', [
      decision('a1'),
      back('w1', '2026-12-21T09:00:00Z', { created_at: '2026-12-19T00:00:00Z' }),
      back('w2', '2026-12-23T09:00:00Z', { created_at: '2026-12-18T00:00:00Z', answer: { body: 'Own answer: ask finance', author: 'alice', createdAt: '2026-12-23T09:00:00Z', relayedBy: null } }),
    ]);
    await waitFor(() => expect(ids(part())).toEqual(['w2', 'w1']));
    expect(ids(first())).toEqual(['a1']);
    expect(screen.getByRole('heading', { name: 'With the asker' })).toBeInTheDocument();
    expect(first()!.compareDocumentPosition(part()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row('w1').querySelector('[data-field="question"]')).toHaveTextContent('Question w1');
    expect(row('w1').querySelector('[data-field="answer"]')).toHaveTextContent('Option 3: Drop the store. Reason: not yet');
    expect(row('w1').querySelector('time')).toHaveAttribute('datetime', '2026-12-21T09:00:00Z');
    expect(row('w2').querySelector('[data-field="answer"]')).toHaveTextContent('ask finance');
    expect(row('w1').querySelector('[data-slot="mark-done"]')).toBeNull();
  });

  it('opens the card from a row', async () => {
    const { user } = setup('#/decisions', [decision('a1'), back('w1', '2026-12-21T09:00:00Z')]);
    await waitFor(() => expect(ids(part())).toEqual(['w1']));
    await user.click(within(row('w1')).getByRole('link'));
    expect(window.location.hash).toBe('#/decisions?item=w1');
    const card = await screen.findByRole('region', { name: 'Outcome' });
    await waitFor(() => expect(card.querySelector('[data-field="outcome"]')).toHaveTextContent('With the asker'));
  });

  it('applies both filters to the part', async () => {
    const { user } = setup('#/decisions', [decision('a1'), back('w1', '2026-12-21T09:00:00Z', { project: 'beta' }), back('wb', '2026-12-22T09:00:00Z', { assignee_user: 'bob' })]);
    await waitFor(() => expect(ids(part())).toEqual(['w1']));
    await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    await waitFor(() => expect(ids(part())).toEqual(['wb', 'w1']));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'alpha');
    await waitFor(() => expect(ids(part())).toEqual(['wb']));
    expect(ids(first())).toEqual(['a1']);
  });

  it('is absent when it has no row, and the first list is absent when only it has rows', async () => {
    setup('#/decisions', [decision('a1')]);
    await rows(['a1']);
    expect(part()).toBeNull();
    expect(screen.queryByRole('heading', { name: 'With the asker' })).toBeNull();
    cleanup();
    setup('#/decisions', [back('w1', '2026-12-21T09:00:00Z')]);
    await waitFor(() => expect(ids(part())).toEqual(['w1']));
    expect(first()).toBeNull();
    expect(screen.queryByText('No decisions.')).toBeNull();
  });

  it('moves a decision to the part once a marked option is sent, and reads the outcome it gets', async () => {
    const { core, user } = setup('#/decisions', [decision('a1', { settlesNothing: [3, 4] }), decision('a3')]);
    await rows(['a1', 'a3']);
    await waitFor(() => expect(waitingCount()).toBe('2'));
    await user.click(within(row('a1')).getByRole('link'));
    await waitFor(() => expect(document.querySelector('[data-option="3"]')).not.toBeNull());
    await user.click(document.querySelector<HTMLButtonElement>('[data-option="3"]')!);
    await waitFor(() => expect(ids(part())).toEqual(['a1']));
    expect(ids(first())).toEqual(['a3']);
    expect(core.answers).toEqual([{ id: 'a1', body: { option: 3 } }]);
    // The shell counts the outcome open, and the decision's outcome is now with-the-asker.
    await waitFor(() => expect(waitingCount()).toBe('1'));
  });
});

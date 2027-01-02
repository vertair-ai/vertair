import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import type { WorkItem } from '../platform/workItems';
import { setCsrfToken } from '../platform/api';
import { mockWorkflow } from './workflow/mockWorkflow';

const ITEMS: WorkItem[] = [
  { id: 'a1', project: 'alpha', type: 'story', display_name: 'Alpha story', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 3 },
  { id: 'a2', project: 'alpha', type: 'task', display_name: 'Alpha task', status: 'in-progress', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0 },
  { id: 'a3', project: 'alpha', type: 'task', display_name: 'Alpha loose', status: 'parked', assignee_user: null, assignee_agent_id: null, priority: 1 },
  { id: 'b1', project: 'beta', type: 'bug', display_name: 'Beta bug', status: 'done', assignee_user: 'bob', assignee_agent_id: null, priority: 2 },
];

const board = () => screen.getByRole('list', { name: 'Board' });
const columns = () => within(board()).getAllByRole('listitem').filter((el) => el.tagName === 'SECTION').map((el) => el.getAttribute('aria-label')!.replace('Column ', ''));
const cards = () => within(board()).queryAllByRole('link').map((a) => a.getAttribute('aria-label'));
/** The strip of statuses above the board (Workflow moves into Tasks and Ontology, R1), once it shows. */
const strip = () => screen.findByRole('group', { name: 'Status' });
/** A status's button on the strip; its name is the status, its number and, for an own status, what it refines. */
const statusButton = async (name: string) => within(await strip()).getByRole('button', { name: new RegExp(`^${name} \\d+`) });
/** What the strip shows, in its order: each status with its number, whether its column shows, and what it refines. */
const stripRows = async () =>
  [...(await strip()).querySelectorAll('button')].map((b) => ({
    name: b.getAttribute('data-status'),
    count: Number(b.querySelector('[data-field="count"]')!.textContent),
    shown: b.getAttribute('aria-pressed') === 'true',
    refines: b.querySelector('[data-field="refines"]')?.textContent ?? null,
  }));
/** The number of cards in each column shown, by status. */
const columnCounts = () => Object.fromEntries(columns().map((c) => [c, within(screen.getByRole('listitem', { name: `Column ${c}` })).queryAllByRole('link').length]));

type User = ReturnType<typeof renderApp>;
type Scope = ReturnType<typeof within>;

/** The filter icon (R7), named "Filters" or "Filters, <n> set" for a screen reader. */
const filtersButton = () => screen.getByRole('button', { name: /^Filters/ });
const filtersDialog = () => screen.getByRole('dialog', { name: 'Filters' });
/** Opens the modal of the filters, which is closed when the page opens (R7). */
async function openFilters(user: User): Promise<Scope> {
  await user.click(await screen.findByRole('button', { name: /^Filters/ }));
  return within(await screen.findByRole('dialog', { name: 'Filters' }));
}
/** Closes the modal of the filters: while it is open it hides the rest of the page from the queries by role. */
async function closeFilters(user: User) {
  await user.click(within(filtersDialog()).getByRole('button', { name: 'Close' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull());
}
/** Opens the filters, makes one change in them and closes them again. */
async function inFilters(user: User, change: (filters: Scope) => Promise<unknown>) {
  await change(await openFilters(user));
  await closeFilters(user);
}
/** The active filters in words beside the icon (R9), in their order. */
const activeWords = () => [...(screen.queryByRole('list', { name: 'Active filters' })?.querySelectorAll('li') ?? [])].map((li) => li.textContent);

async function open(hash = '#/tasks') {
  const api = mockApi({ username: 'alice', workItems: ITEMS });
  const user = renderApp(hash);
  await screen.findByRole('link', { name: hash.includes('beta') ? 'Beta bug' : 'Alpha story' });
  return { api, user };
}

test('defaults: the first project, all types, not only mine, every column; the ten always, others when present', async () => {
  const { user } = await open();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(columns()).toEqual(['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed', 'parked']);
  expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story', 'Alpha task']);
  const filters = await openFilters(user);
  expect(filters.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha');
  expect(filters.getByRole('combobox', { name: 'Type' })).toHaveValue('');
  expect(filters.getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
});

test("a card shows its name, type, assignee and priority, and opens the item's modal", async () => {
  await open();
  const story = screen.getByRole('link', { name: 'Alpha story' });
  expect(story).toHaveAttribute('href', '#/tasks?item=a1');
  expect(story.querySelector('[data-field="type"]')).toHaveTextContent('story');
  expect(story.querySelector('[data-field="assignee"]')).toHaveTextContent('alice');
  expect(story.querySelector('[data-field="priority"]')).toHaveTextContent('3');
  const task = screen.getByRole('link', { name: 'Alpha task' });
  expect(task.querySelector('[data-field="assignee"]')).toHaveTextContent('agent-9');
  expect(task.querySelector('[data-field="priority"]')).toHaveTextContent('none');
  expect(screen.getByRole('link', { name: 'Alpha loose' }).querySelector('[data-field="assignee"]')).toHaveTextContent('unassigned');
  expect(within(screen.getByRole('listitem', { name: 'Column ready' })).getByRole('link', { name: 'Alpha story' })).toBeInTheDocument();
});

test('the board is read-only: it offers no button to change an item', async () => {
  await open();
  expect(within(board()).queryAllByRole('button')).toHaveLength(0);
  expect(within(board()).queryAllByRole('textbox')).toHaveLength(0);
});

test('the project list comes from an unfiltered read, the types from the project read, the board from the filters', async () => {
  const { api, user } = await open();
  await inFilters(user, (f) => user.selectOptions(f.getByRole('combobox', { name: 'Type' }), 'task'));
  await screen.findByRole('link', { name: 'Alpha task' });
  expect(screen.queryByRole('link', { name: 'Alpha story' })).toBeNull();
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=task');
  // The type list still holds every type of the project.
  const filters = await openFilters(user);
  expect(within(filters.getByRole('combobox', { name: 'Type' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['All', 'story', 'task']);
  const paths = api.requests.map((r) => r.path);
  expect(paths).toContain('/api/work-items');
  expect(paths).toContain('/api/work-items?project=alpha');
  expect(paths).toContain('/api/work-items?project=alpha&type=task');
});

test('"Assigned to me" reads only the person\'s items', async () => {
  const { api, user } = await open();
  await inFilters(user, (f) => user.click(f.getByRole('checkbox', { name: 'Assigned to me' })));
  await vi.waitFor(() => expect(cards()).toEqual(['Alpha story']));
  expect(api.requests.map((r) => r.path)).toContain('/api/work-items?project=alpha&assignee=me');
  expect(window.location.hash).toBe('#/tasks?project=alpha&mine=1');
});

test('the status filter hides columns without a new read', async () => {
  const { api, user } = await open();
  const before = api.requests.length;
  await user.click(await statusButton('ready'));
  expect(columns()).not.toContain('ready');
  expect(columns()).toContain('in-progress');
  expect(api.requests.length).toBe(before);
  expect(window.location.hash).toContain('status=');
  expect(window.location.hash).not.toContain('status=ready');
});

test('changing the project shows that project and resets the type', async () => {
  const { user } = await open('#/tasks?project=alpha&type=story');
  await inFilters(user, (f) => user.selectOptions(f.getByRole('combobox', { name: 'Project' }), 'beta'));
  expect(await screen.findByRole('link', { name: 'Beta bug' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/tasks?project=beta');
});

// Every combination of the four filters (REQ-07): each case opens the board from its fragment and must show
// exactly the items the filters select, computed here independently of the view.
const MIXED: WorkItem[] = [
  ['m1', 'alpha', 'story', 'ready', 'alice'],
  ['m2', 'alpha', 'story', 'ready', 'bob'],
  ['m3', 'alpha', 'task', 'ready', 'alice'],
  ['m4', 'alpha', 'story', 'in-progress', 'alice'],
  ['m5', 'alpha', 'task', 'in-progress', null],
  ['m6', 'alpha', 'story', 'done', 'alice'],
  ['m7', 'beta', 'story', 'ready', 'alice'],
  ['m8', 'beta', 'bug', 'ready', 'alice'],
].map(([id, project, type, status, user]) => ({
  id: id!,
  project: project!,
  type: type!,
  status: status!,
  display_name: `Card ${id}`,
  assignee_user: user,
  assignee_agent_id: null,
  priority: 1,
}));

const combinations = ['alpha', 'beta'].flatMap((project) =>
  [undefined, 'story'].flatMap((type) =>
    [false, true].flatMap((mine) => [undefined, ['ready'], ['ready', 'in-progress']].map((status) => ({ project, type, mine, status }))),
  ),
);

test.each(combinations)('filters %o show exactly the matching items', async ({ project, type, mine, status }) => {
  mockApi({ username: 'alice', workItems: MIXED });
  const params = new URLSearchParams({ project });
  if (type !== undefined) params.set('type', type);
  if (mine) params.set('mine', '1');
  for (const s of status ?? []) params.append('status', s);
  renderApp(`#/tasks?${params}`);
  const expected = MIXED.filter(
    (i) => i.project === project && (type === undefined || i.type === type) && (!mine || i.assignee_user === 'alice') && (status === undefined || status.includes(i.status)),
  )
    .map((i) => i.display_name)
    .sort();
  await screen.findByRole('list', { name: 'Board' });
  expect(cards().sort()).toEqual(expected);
  if (status !== undefined) expect(columns()).toEqual(status);
});

test('setting all the filters through the controls narrows the board to exactly the matching items', async () => {
  mockApi({ username: 'alice', workItems: MIXED });
  const user = renderApp('#/tasks');
  await screen.findByRole('link', { name: 'Card m1' });
  await inFilters(user, (f) => user.selectOptions(f.getByRole('combobox', { name: 'Type' }), 'story'));
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m1', 'Card m2', 'Card m4', 'Card m6']));
  await inFilters(user, (f) => user.click(f.getByRole('checkbox', { name: 'Assigned to me' })));
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m1', 'Card m4', 'Card m6']));
  await user.click(await statusButton('done'));
  expect(cards().sort()).toEqual(['Card m1', 'Card m4']);
  expect(window.location.hash).toMatch(/^#\/tasks\?project=alpha&type=story&mine=1&status=/);
  // Changing the type keeps "assigned to me" and the status filter.
  await inFilters(user, (f) => user.selectOptions(f.getByRole('combobox', { name: 'Type' }), 'task'));
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m3']));
  expect(columns()).not.toContain('done');
});

// The PRD and Feature filters (Work Item Modal REQ-07).
const doc = (id: string, name: string) => ({ id, name });
const PRD1 = doc('prd1', 'p1/PRD.md');
const PRD2 = doc('prd2', 'p2/PRD.md');
const FEAT_A = doc('fa', 'p1/a.md');
const FEAT_B = doc('fb', 'p2/b.md');
const FEAT_C = doc('fc', 'p1/c.md');
const governed = (id: string, type: string, feature: WorkItem['feature'], prd: WorkItem['prd']): WorkItem => ({
  id,
  project: 'alpha',
  type,
  status: 'ready',
  display_name: `Gov ${id}`,
  assignee_user: null,
  assignee_agent_id: null,
  priority: 1,
  feature,
  prd,
});
const GOVERNED: WorkItem[] = [
  governed('sA', 'story', FEAT_A, PRD1),
  governed('tA', 'task', FEAT_A, PRD1),
  governed('sB', 'story', FEAT_B, PRD2),
  governed('tB', 'task', FEAT_B, PRD2),
  governed('sU', 'story', null, null),
  governed('tU', 'task', null, null),
  governed('sP', 'story', null, PRD1),
  governed('bC', 'bug', FEAT_C, null),
];
/** The words of the choices of a filter; the modal of the filters must be open. */
const optionsOf = (name: string) => within(within(filtersDialog()).getByRole('combobox', { name })).getAllByRole('option').map((o) => o.textContent);
const choose = (user: User, name: string, option: string) => user.selectOptions(within(filtersDialog()).getByRole('combobox', { name }), option);
const valueOf = (name: string) => within(filtersDialog()).getByRole('combobox', { name });
const names = () => cards().sort();

async function openGoverned(hash: string, items = GOVERNED) {
  const api = mockApi({ username: 'alice', workItems: items });
  const user = renderApp(hash);
  await screen.findByRole('list', { name: 'Board' });
  await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0));
  return { api, user };
}

test('Feature offers each feature of the loaded items and "No feature"; choosing one shows its items and makes no read', async () => {
  const { api, user } = await openGoverned('#/tasks?project=alpha&type=story');
  await openFilters(user);
  expect(optionsOf('PRD')).toEqual(['All', 'p1/PRD.md', 'p2/PRD.md', 'No PRD']);
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'p2/b.md', 'No feature']);
  const before = api.requests.length;
  await choose(user, 'Feature', 'p1/a.md');
  await closeFilters(user);
  expect(names()).toEqual(['Gov sA']);
  expect(api.requests.length).toBe(before);
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=story&feature=fa');
});

test('Features View REQ-03: the Feature filter finds a story created with a feature, as the list read names it', async () => {
  // The list read of a story created with `feature` names that feature by its document's id and label.
  const created = governed('sNew', 'story', doc('doc-row-3', 'vertair-source/prds/work-in-the-ui/features/row-3.md'), PRD1);
  const { user } = await openGoverned('#/tasks?project=alpha&type=story', [...GOVERNED, created]);
  await openFilters(user);
  expect(optionsOf('Feature')).toContain('vertair-source/prds/work-in-the-ui/features/row-3.md');
  await choose(user, 'Feature', 'vertair-source/prds/work-in-the-ui/features/row-3.md');
  await closeFilters(user);
  expect(names()).toEqual(['Gov sNew']);
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=story&feature=doc-row-3');
});

test('a new load that includes a story linked to another specification also offers that feature', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&type=story');
  await openFilters(user);
  expect(optionsOf('Feature')).not.toContain('p1/c.md');
  await choose(user, 'Type', '');
  await vi.waitFor(() => expect(optionsOf('Feature')).toContain('p1/c.md'));
});

test('with the type set to task the choices still name the features of the subtasks', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&type=task');
  expect(names()).toEqual(['Gov tA', 'Gov tB', 'Gov tU']);
  await openFilters(user);
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'p2/b.md', 'No feature']);
});

test('R8: choosing a PRD narrows the Feature choices and the board, and keeps a feature that is still a choice', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha');
  await openFilters(user);
  await choose(user, 'PRD', 'p1/PRD.md');
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'No feature']);
  // Each choice applies at once, while the modal stays open, and stands in the address.
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd1');
  await closeFilters(user);
  expect(names()).toEqual(['Gov sA', 'Gov sP', 'Gov tA']);
  await inFilters(user, () => choose(user, 'Feature', 'p1/a.md'));
  expect(names()).toEqual(['Gov sA', 'Gov tA']);
  await openFilters(user);
  await choose(user, 'PRD', 'All');
  expect(valueOf('Feature')).toHaveValue('fa');
  expect(window.location.hash).toBe('#/tasks?project=alpha&feature=fa');
});

test('R8: changing the PRD clears a chosen feature that is not a choice under the new PRD', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=fa');
  expect(names()).toEqual(['Gov sA', 'Gov tA']);
  await openFilters(user);
  await choose(user, 'PRD', 'p2/PRD.md');
  expect(valueOf('Feature')).toHaveValue('');
  await closeFilters(user);
  expect(names()).toEqual(['Gov sB', 'Gov tB']);
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd2');
});

test('a story linked straight to a PRD shows under that PRD and "No feature"; "No PRD" shows items without one', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=none');
  expect(names()).toEqual(['Gov sP']);
  await openFilters(user);
  await choose(user, 'PRD', 'No PRD');
  expect(optionsOf('Feature')).toEqual(['All', 'p1/c.md', 'No feature']);
  await closeFilters(user);
  // "No feature" is still a choice under "No PRD", so it stays chosen.
  expect(names()).toEqual(['Gov sU', 'Gov tU']);
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=none&feature=none');
  await inFilters(user, () => choose(user, 'Feature', 'All'));
  expect(names()).toEqual(['Gov bC', 'Gov sU', 'Gov tU']);
});

test('two PRDs with the same label show each its id after the label', async () => {
  const twin = (id: string) => doc(id, 'strategy/PRD.md');
  const { user } = await openGoverned('#/tasks?project=alpha', [governed('x1', 'story', null, twin('t1')), governed('x2', 'story', null, twin('t2')), governed('x3', 'story', null, PRD1)]);
  await openFilters(user);
  expect(optionsOf('PRD')).toEqual(['All', 'p1/PRD.md', 'strategy/PRD.md (t1)', 'strategy/PRD.md (t2)']);
});

test('a fragment with both parameters restores both filters; an id no loaded item has shows "All" and stays in the fragment', async () => {
  let { user } = await openGoverned('#/tasks?project=alpha&prd=prd2&feature=fb');
  expect(names()).toEqual(['Gov sB', 'Gov tB']);
  await openFilters(user);
  expect(valueOf('PRD')).toHaveValue('prd2');
  expect(valueOf('Feature')).toHaveValue('fb');
  cleanup();
  ({ user } = await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost'));
  expect(names()).toHaveLength(GOVERNED.length);
  await openFilters(user);
  expect(valueOf('PRD')).toHaveValue('');
  expect(valueOf('Feature')).toHaveValue('');
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=gone&feature=lost');
});

test.each([
  ['the type', (user: User) => inFilters(user, () => choose(user, 'Type', 'story')), '&type=story'],
  ['"Assigned to me"', (user: User) => inFilters(user, (f) => user.click(f.getByRole('checkbox', { name: 'Assigned to me' }))), '&mine=1'],
  ['a status', async (user: User) => user.click(await statusButton('parked')), '&status=proposed&status=ready&status=waiting-on-dependency&status=assigned&status=in-progress&status=needs-clarification&status=in-review&status=done&status=cancelled&status=failed'],
  ['the feature', (user: User) => inFilters(user, () => choose(user, 'Feature', 'p1/a.md')), '&feature=fa'],
  ['the PRD', (user: User) => inFilters(user, () => choose(user, 'PRD', 'p1/PRD.md')), '&prd=prd1'],
])('changing %s drops from the fragment a PRD and a feature that no loaded item has', async (_name, change, added) => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost', [...GOVERNED, { ...governed('pA', 'story', FEAT_A, PRD1), status: 'parked' }]);
  await change(user);
  expect(window.location.hash).toBe(`#/tasks?project=alpha${added}`);
});

test('changing the type keeps a PRD and a feature that the loaded items have', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=fa');
  await inFilters(user, () => choose(user, 'Type', 'task'));
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=task&prd=prd1&feature=fa');
});

test('a filter change while the board loads keeps a PRD and a feature that are not known yet', async () => {
  const api = mockApi({ username: 'alice', workItems: GOVERNED });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  api.on(async (req) => {
    if (req.path === '/api/work-items?project=alpha&assignee=me') await held;
    return undefined;
  });
  const user = renderApp('#/tasks?project=alpha&mine=1&prd=prd1&feature=fa');
  const filters = await openFilters(user);
  await user.click(filters.getByRole('checkbox', { name: 'Assigned to me' }));
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd1&feature=fa');
  await closeFilters(user);
  release();
  await vi.waitFor(() => expect(names()).toEqual(['Gov sA', 'Gov tA']));
});

test('the statuses of the strip stay those of the loaded items and each count is the number of cards shown', async () => {
  const items = [...GOVERNED, { ...governed('dA', 'story', FEAT_A, PRD1), status: 'done' }];
  const { user } = await openGoverned('#/tasks?project=alpha', items);
  await inFilters(user, () => choose(user, 'Feature', 'p2/b.md'));
  expect(await statusButton('done')).toBeInTheDocument();
  expect((await statusButton('done')).querySelector('[data-field="count"]')).toHaveTextContent(/^0$/);
  expect(within(screen.getByRole('listitem', { name: 'Column done' })).queryAllByRole('link')).toHaveLength(0);
  expect(screen.getByRole('listitem', { name: 'Column ready' })).toHaveTextContent('ready2');
  expect((await statusButton('ready')).querySelector('[data-field="count"]')).toHaveTextContent(/^2$/);
});

test('R8: changing the project clears the type, the PRD and the feature', async () => {
  const other = { ...governed('z1', 'story', null, null), project: 'beta' };
  const { user } = await openGoverned('#/tasks?project=alpha&type=story&prd=prd1&feature=fa', [...GOVERNED, other]);
  await inFilters(user, () => choose(user, 'Project', 'beta'));
  expect(await screen.findByRole('link', { name: 'Gov z1' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/tasks?project=beta');
  expect(activeWords()).toEqual([]);
});

test('the heading, the error and "No work items." show as before', async () => {
  await open();
  expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBe(document.querySelector('main h1'));
  expect(screen.queryByRole('alert')).toBeNull();
  cleanup();

  mockApi({ username: 'alice', workItems: [] });
  renderApp('#/tasks');
  await screen.findByText('No work items.');
  expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBeInTheDocument();
  // No project is open, so the filters do not show.
  expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull();
  cleanup();

  const api = mockApi({ username: 'alice', workItems: ITEMS });
  api.on((req) => (req.path === '/api/work-items' ? { status: 500, body: { error: 'server-error', message: 'Core could not read the items.' } } : undefined));
  renderApp('#/tasks');
  expect(await screen.findByRole('alert')).toHaveTextContent('Core could not read the items.');
  expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull();
  expect(screen.queryByText('No work items.')).toBeNull();
});

// Workflow moves into Tasks and Ontology, T6b (R7-R9): the filters stand behind an icon, and the active ones stay on the page in words.
describe('R7: the filters stand behind an icon', () => {
  const windowOf = (wide: boolean) =>
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (media: string) => ({ matches: wide, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
    });
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  test.each([
    ['a wide', true],
    ['a narrow', false],
  ])('in %s window the modal is closed when the page opens, and the page names the project and shows the board', async (_name, wide) => {
    windowOf(wide);
    await open('#/tasks?project=alpha');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Filters' })).toBeNull();
    expect(filtersButton()).toHaveAccessibleName('Filters');
    expect(document.querySelector('[data-field="filters-project"]')).toHaveTextContent(/^Project: alpha$/);
    expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story', 'Alpha task']);
  });

  test('the icon opens a modal with the six filters; opening and closing it makes no read and leaves the address', async () => {
    const { api, user } = await open('#/tasks?project=alpha&type=story');
    const before = api.requests.length;
    const filters = await openFilters(user);
    expect(filters.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha');
    expect(filters.getByRole('combobox', { name: 'Type' })).toHaveValue('story');
    expect(filters.getByRole('combobox', { name: 'PRD' })).toHaveValue('');
    expect(filters.getByRole('combobox', { name: 'Feature' })).toHaveValue('');
    expect(filters.getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
    expect(filters.getByRole('checkbox', { name: /^Parked/ })).not.toBeChecked();
    // One control for one thing: the statuses are on the strip, not in the modal.
    expect(filters.queryByRole('group', { name: 'Status' })).toBeNull();
    await closeFilters(user);
    expect(filtersButton()).toHaveFocus();
    expect(cards()).toEqual(['Alpha story']);
    expect(api.requests.length).toBe(before);
    expect(window.location.hash).toBe('#/tasks?project=alpha&type=story');
  });

  test('the icon counts Type, PRD, Feature, "Assigned to me" and Parked; never Project, and not Status, which is on the strip', async () => {
    mockApi({ username: 'alice', workItems: ITEMS });
    renderApp('#/tasks?project=beta');
    await screen.findByRole('link', { name: 'Beta bug' });
    expect(filtersButton()).toHaveAccessibleName('Filters');
    cleanup();
    mockApi({ username: 'alice', workItems: ITEMS });
    renderApp('#/tasks?project=alpha&type=story&mine=1&status=ready&status=done');
    await screen.findByRole('link', { name: 'Alpha story' });
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 set');
  });

  test('a PRD and a feature count when the view uses them, and not when it treats them as "All"', async () => {
    await openGoverned('#/tasks?project=alpha&prd=prd2&feature=fb');
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 set');
    cleanup();
    await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost');
    expect(filtersButton()).toHaveAccessibleName('Filters');
    expect(activeWords()).toEqual([]);
  });

  test('the count follows a filter changed through the controls', async () => {
    const { user } = await open();
    await inFilters(user, (f) => user.click(f.getByRole('checkbox', { name: 'Assigned to me' })));
    await vi.waitFor(() => expect(filtersButton()).toHaveAccessibleName('Filters, 1 set'));
    await user.click(await statusButton('ready'));
    expect(columns()).not.toContain('ready');
    expect(filtersButton()).toHaveAccessibleName('Filters, 1 set');
  });

  test('A3: a type and a PRD set in the modal show in words, stay after a reload, and go one by one and then all at once', async () => {
    // Alice's items, so that "Assigned to me" keeps the chosen PRD a choice.
    const mine = GOVERNED.map((i) => ({ ...i, assignee_user: 'alice' }));
    let { user } = await openGoverned('#/tasks?project=alpha', mine);
    await openFilters(user);
    await choose(user, 'Type', 'story');
    await choose(user, 'PRD', 'p1/PRD.md');
    // While the modal is open the words do not show beside the icon.
    expect(screen.queryByRole('list', { name: 'Active filters', hidden: true })).toBeNull();
    await closeFilters(user);
    expect(activeWords()).toEqual(['Type: story', 'PRD: p1/PRD.md']);
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 set');
    expect(document.querySelector('[data-field="filters-project"]')).toHaveTextContent(/^Project: alpha$/);
    await vi.waitFor(() => expect(names()).toEqual(['Gov sA', 'Gov sP']));
    expect(window.location.hash).toBe('#/tasks?project=alpha&type=story&prd=prd1');

    // The same address again keeps both filters.
    cleanup();
    ({ user } = await openGoverned('#/tasks?project=alpha&type=story&prd=prd1', mine));
    expect(activeWords()).toEqual(['Type: story', 'PRD: p1/PRD.md']);
    expect(names()).toEqual(['Gov sA', 'Gov sP']);

    // One is removed by its own control.
    await user.click(screen.getByRole('button', { name: 'Remove Type: story' }));
    expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd1');
    expect(filtersButton()).toHaveFocus();
    await vi.waitFor(() => expect(names()).toEqual(['Gov sA', 'Gov sP', 'Gov tA']));
    expect(activeWords()).toEqual(['PRD: p1/PRD.md']);

    // "Clear filters" removes the rest in one change of the address, and keeps the project and the statuses.
    await inFilters(user, (f) => user.click(f.getByRole('checkbox', { name: 'Assigned to me' })));
    await user.click(await statusButton('proposed'));
    expect(activeWords()).toEqual(['PRD: p1/PRD.md', 'Assigned to me']);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    const cleared = window.location.hash;
    expect(cleared).toMatch(/^#\/tasks\?project=alpha&status=ready/);
    expect(cleared).not.toMatch(/prd=|feature=|type=|mine=|parked=|status=proposed/);
    expect(activeWords()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    expect(filtersButton()).toHaveAccessibleName('Filters');
    expect(document.querySelector('[data-field="filters-project"]')).toHaveTextContent(/^Project: alpha$/);
    // The whole walk, with a reload, takes longer than one test's default bound.
  }, 20_000);
});

// R12 and A4: every address of Tasks that works today gives the same items with the same filters.
describe('A4: each filter alone in the address gives the same items as before', () => {
  const PARK = { cause: 'rework-exhausted', reason: 'two rounds', parkedAt: '2026-12-24T08:00:00Z', verification: null, pullRequest: null };
  const A4_ITEMS: WorkItem[] = GOVERNED.map((i, n) => ({ ...i, assignee_user: n % 2 === 0 ? 'alice' : 'bob', parked: n % 3 === 0 ? PARK : null }));
  test.each([
    ['type=story', (i: WorkItem) => i.type === 'story', 'Type: story'],
    ['prd=prd1', (i: WorkItem) => i.prd?.id === 'prd1', 'PRD: p1/PRD.md'],
    ['prd=none', (i: WorkItem) => !i.prd, 'PRD: No PRD'],
    ['feature=fa', (i: WorkItem) => i.feature?.id === 'fa', 'Feature: p1/a.md'],
    ['feature=none', (i: WorkItem) => !i.feature, 'Feature: No feature'],
    ['mine=1', (i: WorkItem) => i.assignee_user === 'alice', 'Assigned to me'],
    ['parked=1', (i: WorkItem) => i.parked !== null && i.parked !== undefined, 'Parked'],
  ])('%s', async (param, keeps, words) => {
    await openGoverned(`#/tasks?project=alpha&${param}`, A4_ITEMS);
    const expected = A4_ITEMS.filter(keeps).map((i) => i.display_name).sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(A4_ITEMS.length);
    await vi.waitFor(() => expect(names()).toEqual(expected));
    expect(activeWords()).toEqual([words]);
    expect(filtersButton()).toHaveAccessibleName('Filters, 1 set');
    expect(window.location.hash).toBe(`#/tasks?project=alpha&${param}`);
  });
});

// Verdict Check and Rework REQ-09: the Parked filter, its count and the card's mark. The marker is not the custom status `parked`.
describe('REQ-09: the Parked filter', () => {
  const marker = (reason: string) => ({ cause: 'rework-exhausted', reason, parkedAt: '2026-12-24T08:00:00Z', verification: null, pullRequest: null });
  const PARKED_ITEMS: WorkItem[] = [
    { id: 'p1', project: 'alpha', type: 'task', display_name: 'Parked ready', status: 'ready', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0, parked: marker('two rounds') },
    { id: 'p2', project: 'alpha', type: 'story', display_name: 'Parked done', status: 'done', assignee_user: 'alice', assignee_agent_id: null, priority: 0, parked: marker('story check') },
    { id: 'p3', project: 'alpha', type: 'task', display_name: 'Plain task', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0, parked: null },
    // The custom status `parked`, with no marker: it is not a parked item.
    { id: 'p4', project: 'alpha', type: 'task', display_name: 'Status only', status: 'parked', assignee_user: null, assignee_agent_id: null, priority: 0 },
    { id: 'q1', project: 'beta', type: 'bug', display_name: 'Beta plain', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0 },
  ];
  /** The Parked checkbox; the modal of the filters must be open. */
  const parkedBox = () => within(filtersDialog()).getByRole('checkbox', { name: /^Parked/ });

  async function openParked(hash: string, first: string, items = PARKED_ITEMS) {
    const api = mockApi({ username: 'alice', workItems: items });
    const user = renderApp(hash);
    await screen.findByRole('link', { name: first });
    return { api, user };
  }

  test("the filter shows the number of the project's parked items, and a card with the marker says Parked in text", async () => {
    const { user } = await openParked('#/tasks?project=alpha', 'Parked ready');
    await openFilters(user);
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (2)'));
    expect(parkedBox()).not.toBeChecked();
    await closeFilters(user);
    const card = screen.getByRole('link', { name: 'Parked ready' });
    expect(within(card).getByText('Parked')).toHaveAttribute('data-field', 'parked');
    expect(within(screen.getByRole('link', { name: 'Plain task' })).queryByText('Parked')).toBeNull();
    expect(within(screen.getByRole('link', { name: 'Status only' })).queryByText('Parked')).toBeNull();
  });

  test('the count is of the chosen project whatever the other filters are', async () => {
    // No loaded item matches these filters, and both parked items still count.
    mockApi({ username: 'alice', workItems: PARKED_ITEMS });
    const user = renderApp('#/tasks?project=alpha&type=bug&mine=1&status=in-progress');
    await openFilters(user);
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (2)'));
    await closeFilters(user);
    await vi.waitFor(() => expect(cards()).toEqual([]));
  });

  test('a project with no parked item shows zero, and so does a Core that gives no parked field', async () => {
    let { user } = await openParked('#/tasks?project=beta', 'Beta plain');
    await openFilters(user);
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (0)'));
    cleanup();
    ({ user } = await openParked('#/tasks?project=alpha', 'Status only', [PARKED_ITEMS[3]]));
    await openFilters(user);
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (0)'));
  });

  test('turning it on writes its own key, not a status, and shows only the parked items, at any status, hidden columns included', async () => {
    const { api, user } = await openParked('#/tasks?project=alpha&status=ready', 'Parked ready');
    // The Status filter hides `done`, where one parked item is.
    expect(cards()).toEqual(['Parked ready', 'Plain task']);
    const reads = api.requests.length;
    await openFilters(user);
    await user.click(parkedBox());
    expect(window.location.hash).toBe('#/tasks?project=alpha&parked=1&status=ready');
    // The strip, not the modal of the filters, says why the statuses are disabled.
    expect(within(filtersDialog()).queryByText('Parked shows every status.')).toBeNull();
    expect(within(filtersDialog()).queryByRole('group', { name: 'Status' })).toBeNull();
    await closeFilters(user);
    expect(cards()).toEqual(['Parked ready', 'Parked done']);
    expect(columns()).toContain('done');
    expect(columns()).toContain('parked');
    expect(await statusButton('ready')).toBeDisabled();
    expect(within(await strip()).getByText('Parked shows every status.')).toBeInTheDocument();
    expect(api.requests.slice(reads).filter((r) => r.path.startsWith('/api/work-items'))).toEqual([]);
    await inFilters(user, () => user.click(parkedBox()));
    expect(window.location.hash).toBe('#/tasks?project=alpha&status=ready');
    expect(cards()).toEqual(['Parked ready', 'Plain task']);
  });

  test('an address with the filter on opens the same view, and the filter counts on the Filters icon and shows in words', async () => {
    const { user } = await openParked('#/tasks?project=alpha&parked=1', 'Parked ready');
    expect(cards()).toEqual(['Parked ready', 'Parked done']);
    expect(filtersButton()).toHaveAccessibleName('Filters, 1 set');
    expect(activeWords()).toEqual(['Parked']);
    await openFilters(user);
    expect(parkedBox()).toBeChecked();
  });

  test('the custom status `parked` stays a status: its filter shows the item with that status and no marker', async () => {
    const { user } = await openParked('#/tasks?project=alpha&status=parked', 'Status only');
    expect(cards()).toEqual(['Status only']);
    expect(activeWords()).toEqual([]);
    await openFilters(user);
    expect(parkedBox()).not.toBeChecked();
  });

  test('the other filters still narrow the parked items', async () => {
    await openParked('#/tasks?project=alpha&type=story&parked=1', 'Parked done');
    expect(cards()).toEqual(['Parked done']);
  });
});

// Workflow moves into Tasks and Ontology, T5a (R1-R4, R6; A1): a strip of statuses above the board replaces the Status checkboxes.
describe('the status strip', () => {
  const TEN = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed'];
  const statusesOf = (project: string) => `/api/projects/${project}/statuses`;
  /** Each status's number on the strip, by status, for the columns that show. */
  const shownCounts = async () => Object.fromEntries((await stripRows()).filter((r) => r.shown).map((r) => [r.name, r.count]));

  test.each([
    ['no filter', '#/tasks?project=alpha', 'Card m1'],
    ['a type filter', '#/tasks?project=alpha&type=story', 'Card m1'],
    ['a type filter and "Assigned to me"', '#/tasks?project=alpha&type=task&mine=1', 'Card m3'],
  ])('with %s, the strip has a status for each column, in its order, and each number equals the cards of its column', async (_name, hash, first) => {
    mockApi({ username: 'alice', workItems: MIXED });
    const user = renderApp(hash);
    await screen.findByRole('link', { name: first });
    const rows = await stripRows();
    expect(rows.map((r) => r.name)).toEqual(columns());
    expect(rows.every((r) => r.shown && r.refines === null)).toBe(true);
    expect(await shownCounts()).toEqual(columnCounts());
    expect(rows.reduce((n, r) => n + r.count, 0)).toBe(cards().length);
    // One control for one thing: the modal of the filters holds no status.
    expect((await openFilters(user)).queryByRole('group', { name: 'Status' })).toBeNull();
  });

  test('a press hides a column, and a second press shows it again; the choice stands in the address', async () => {
    const { api, user } = await open('#/tasks?project=alpha');
    const reads = api.requests.length;
    await user.click(await statusButton('in-progress'));
    expect(columns()).not.toContain('in-progress');
    expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story']);
    expect(await statusButton('in-progress')).toHaveAttribute('aria-pressed', 'false');
    expect(window.location.hash).toContain('status=ready');
    expect(window.location.hash).not.toContain('status=in-progress');
    expect(await shownCounts()).toEqual(columnCounts());
    await user.click(await statusButton('in-progress'));
    expect(columns()).toContain('in-progress');
    expect(await statusButton('in-progress')).toHaveAttribute('aria-pressed', 'true');
    // All statuses on again: the address holds no status.
    expect(window.location.hash).toBe('#/tasks?project=alpha');
    expect(api.requests.slice(reads)).toEqual([]);
  });

  test('an own status without items shows on the strip with the status it refines, and has a column', async () => {
    const api = mockApi({ username: 'alice', workItems: ITEMS });
    api.on((req) => (req.path === statusesOf('alpha') ? { status: 200, body: { minimum: TEN, custom: [{ status: 'blocked', baseline: 'waiting-on-dependency' }] } } : undefined));
    const user = renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    await vi.waitFor(async () => expect((await stripRows()).map((r) => r.name)).toContain('blocked'));
    const rows = await stripRows();
    expect(rows.map((r) => r.name)).toEqual([...TEN, 'blocked', 'parked']);
    expect(rows.map((r) => r.name)).toEqual(columns());
    expect(rows.find((r) => r.name === 'blocked')).toEqual({ name: 'blocked', count: 0, shown: true, refines: 'refines waiting-on-dependency' });
    expect(within(screen.getByRole('listitem', { name: 'Column blocked' })).queryAllByRole('link')).toHaveLength(0);
    // Turning a status off keeps the own status on in the address.
    await user.click(await statusButton('ready'));
    expect(window.location.hash).toContain('status=blocked');
    expect(columns()).toContain('blocked');
  });

  test('a failed read of the own statuses shows the statuses of the items and the error, and the board still shows', async () => {
    const api = mockApi({ username: 'alice', workItems: ITEMS });
    api.on((req) => (req.path === statusesOf('alpha') ? { status: 500, body: { error: 'server-error', message: 'Core could not read the statuses.' } } : undefined));
    const user = renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("The project's own statuses could not be read");
    expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story', 'Alpha task']);
    const rows = await stripRows();
    expect(rows.map((r) => r.name)).toEqual([...TEN, 'parked']);
    expect(await shownCounts()).toEqual(columnCounts());
    // The strip still works.
    await user.click(await statusButton('parked'));
    expect(columns()).not.toContain('parked');
  });

  test('the strip waits for the read of the own statuses, and an answer for a project no longer chosen counts for nothing', async () => {
    const api = mockApi({ username: 'alice', workItems: ITEMS });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path !== statusesOf('alpha')) return undefined;
      await held;
      return { status: 200, body: { minimum: TEN, custom: [{ status: 'alpha-only', baseline: 'ready' }] } };
    });
    const user = renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    // No strip before both reads have answered: a press would write an address that leaves the own statuses out.
    expect(screen.queryByRole('group', { name: 'Status' })).toBeNull();
    await inFilters(user, () => choose(user, 'Project', 'beta'));
    await screen.findByRole('link', { name: 'Beta bug' });
    release();
    await vi.waitFor(async () => expect((await stripRows()).map((r) => r.name)).toEqual(TEN));
    expect(columns()).not.toContain('alpha-only');
  });

  test('while the board loads again for the same project, the last strip stays, disabled', async () => {
    const api = mockApi({ username: 'alice', workItems: ITEMS });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path === '/api/work-items?project=alpha&type=task') await held;
      return undefined;
    });
    const user = renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    expect(await statusButton('ready')).toBeEnabled();
    await inFilters(user, () => choose(user, 'Type', 'task'));
    expect(await statusButton('ready')).toBeDisabled();
    expect((await statusButton('ready')).querySelector('[data-field="count"]')).toHaveTextContent(/^1$/);
    expect(within(await strip()).queryByText('Parked shows every status.')).toBeNull();
    release();
    await vi.waitFor(async () => expect(await statusButton('ready')).toBeEnabled());
    expect((await statusButton('ready')).querySelector('[data-field="count"]')).toHaveTextContent(/^0$/);
  });
});

// Workflow moves into Tasks and Ontology, T5b (R5; A2): "Edit statuses" opens the editor of the project's own statuses in a modal.
describe('R5: a person edits the project\'s statuses on Tasks', () => {
  afterEach(() => setCsrfToken(''));

  /** Tasks on alpha, with Core's status routes standing in: alpha declares `blocked`, and one item carries `in-qa`. */
  async function openEditor() {
    setCsrfToken('tok');
    const items: WorkItem[] = [...ITEMS, { id: 'a4', project: 'alpha', type: 'task', display_name: 'Alpha in QA', status: 'in-qa', assignee_user: null, assignee_agent_id: null, priority: 1 }];
    const api = mockApi({ username: 'alice', workItems: items });
    const core = mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items });
    const user = renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    await vi.waitFor(async () => expect((await stripRows()).map((r) => r.name)).toContain('in-qa'));
    await user.click(screen.getByRole('button', { name: 'Edit statuses' }));
    const dialog = await screen.findByRole('dialog', { name: 'Statuses of alpha' });
    await within(dialog).findByRole('heading', { name: 'Custom statuses' });
    return { api, core, user, dialog };
  }
  /**
   * What the strip says an own status refines, or null when the strip lacks it. It reads the strip by its test id, because an
   * open modal hides the rest of the page from the queries by role; null as well while the strip is not drawn.
   */
  const refinesOf = (name: string) => {
    const button = screen.queryByTestId('status-strip')?.querySelector(`button[data-status="${name}"]`);
    return button ? (button.querySelector('[data-field="refines"]')?.textContent ?? 'none') : null;
  };
  const onStrip = () => [...(screen.queryByTestId('status-strip')?.querySelectorAll('button[data-status]') ?? [])].map((b) => b.getAttribute('data-status'));

  test('A2: add, change and remove an own status from the modal, and the strip follows each without a reload', async () => {
    const { core, user, dialog } = await openEditor();
    // The sentence with its link to the Lifecycle tab stands in the modal.
    expect(dialog).toHaveTextContent('The Lifecycle tab shows how items move from one status to the next.');
    expect(within(dialog).getByRole('link', { name: 'The Lifecycle tab' })).toHaveAttribute('href', '#/graph?tab=lifecycle');

    await user.type(within(dialog).getByRole('textbox', { name: 'New status' }), 'blocked');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Baseline' }), 'waiting-on-dependency');
    await user.click(within(dialog).getByRole('button', { name: 'Add status' }));
    await within(dialog).findByRole('combobox', { name: 'Baseline of blocked' });
    expect(core.customOf('alpha').map((c) => c.status)).toEqual(['blocked', 'in-qa']);
    // The strip behind the modal follows the write.
    await vi.waitFor(() => expect(refinesOf('blocked')).toBe('refines waiting-on-dependency'));

    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Baseline of blocked' }), 'in-progress');
    await vi.waitFor(() => expect(refinesOf('blocked')).toBe('refines in-progress'));

    await user.click(within(dialog).getByRole('button', { name: 'Remove blocked' }));
    await vi.waitFor(() => expect(onStrip()).not.toContain('blocked'));
    expect(onStrip()).toContain('in-qa');
    expect(within(dialog).queryByRole('alert')).toBeNull();

    // The modal hides the page from getByRole: close it before reading the cards.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(columns()).not.toContain('blocked');
    expect(columns()).toContain('in-qa');
    expect(cards().sort()).toEqual(['Alpha in QA', 'Alpha loose', 'Alpha story', 'Alpha task']);
  });

  test("A2: the removal of a status in use shows Core's refusal in the modal, and the status stays on the strip", async () => {
    const { core, user, dialog } = await openEditor();
    await user.click(within(dialog).getByRole('button', { name: 'Remove in-qa' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('1 work item of alpha carry in-qa; move them first.');
    expect(core.customOf('alpha').map((c) => c.status)).toEqual(['in-qa']);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refinesOf('in-qa')).toBe('refines in-review');
    expect(within(screen.getByRole('listitem', { name: 'Column in-qa' })).getByRole('link', { name: 'Alpha in QA' })).toBeInTheDocument();
  });

  test('the modal edits the chosen project only; after a project change it opens on that project', async () => {
    const { api, user, dialog } = await openEditor();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await inFilters(user, () => choose(user, 'Project', 'beta'));
    await screen.findByRole('link', { name: 'Beta bug' });
    await user.click(screen.getByRole('button', { name: 'Edit statuses' }));
    const beta = await screen.findByRole('dialog', { name: 'Statuses of beta' });
    expect(await within(beta).findByText('This project declares no custom status.')).toBeInTheDocument();
    await user.type(within(beta).getByRole('textbox', { name: 'New status' }), 'on-hold');
    await user.click(within(beta).getByRole('button', { name: 'Add status' }));
    await within(beta).findByRole('combobox', { name: 'Baseline of on-hold' });
    const writes = api.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/projects'));
    expect(writes.map((r) => r.path)).toEqual(['/api/projects/beta/statuses/on-hold']);
  });

  test('the button stands after a failed read of the own statuses, and is disabled while no project exists', async () => {
    const api = mockApi({ username: 'alice', workItems: ITEMS });
    api.on((req) => (req.path === '/api/projects/alpha/statuses' ? { status: 500, body: { error: 'server-error', message: 'Core could not read the statuses.' } } : undefined));
    renderApp('#/tasks?project=alpha');
    await screen.findByRole('link', { name: 'Alpha story' });
    await screen.findByText(/The project's own statuses could not be read/);
    expect(screen.getByRole('button', { name: 'Edit statuses' })).toBeEnabled();
    cleanup();

    mockApi({ username: 'alice', workItems: [] });
    renderApp('#/tasks');
    await screen.findByText('No work items.');
    expect(screen.getByRole('button', { name: 'Edit statuses' })).toBeDisabled();
  });
});

// Release REQ-01: a person creates a release in the open project, from the task view.
describe('REQ-01: create a release', () => {
  const newRelease = () => screen.getByRole('button', { name: 'New release' });
  const nameField = () => screen.getByRole('textbox', { name: 'Name' });
  const createButton = () => screen.getByRole('button', { name: 'Create release' });
  const creates = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/releases');

  test('REQ-01: the request carries the open project and the trimmed name, and no version', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    expect(nameField()).toHaveFocus();
    expect(screen.queryByText(/version/i)).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    await user.type(nameField(), '  Spring  ');
    await user.click(createButton());
    await vi.waitFor(() => expect(creates(api)).toHaveLength(1));
    expect(JSON.parse(String(creates(api)[0].body))).toEqual({ project: 'alpha', name: 'Spring' });
    expect(api.requests.some((r) => r.path.includes('/django-admin/'))).toBe(false);
  });

  test('REQ-01: after a success the form closes, the board shows the new release and its modal opens', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    expect(await screen.findByRole('link', { name: 'Spring' })).toBeInTheDocument();
    expect(within(screen.getByRole('listitem', { name: 'Column proposed' })).getByRole('link', { name: 'Spring' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/tasks?project=alpha&item=rel1');
    expect(screen.queryByRole('form', { name: 'New release' })).toBeNull();
    expect(api.releaseWrites).toEqual([{ act: 'create', id: 'rel1', body: { project: 'alpha', name: 'Spring' } }]);
    expect(api.requests.some((r) => r.path.includes('/django-admin/'))).toBe(false);
  });

  test('REQ-01: "Create release" is disabled while the name is blank; "Keep as it is" closes and gives focus back', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    expect(createButton()).toBeDisabled();
    await user.type(nameField(), '   ');
    expect(createButton()).toBeDisabled();
    await user.type(nameField(), '{Enter}');
    expect(creates(api)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Keep as it is' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(newRelease()).toHaveFocus();
  });

  test('REQ-01: a double submit sends one request', async () => {
    const { api, user } = await open();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path === '/api/releases') await held;
      return undefined;
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    const form = screen.getByRole('form', { name: 'New release' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(createButton()).toBeDisabled();
    release();
    await screen.findByRole('link', { name: 'Spring' });
    expect(creates(api)).toHaveLength(1);
  });

  test("REQ-01: a refusal keeps the typed name and shows Core's sentence", async () => {
    const { api, user } = await open();
    api.on((req) => (req.path === '/api/releases' ? { status: 409, body: { error: 'conflict', message: 'A release is already open.' } } : undefined));
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('A release is already open.');
    expect(nameField()).toHaveValue('Spring');
    expect(createButton()).toBeEnabled();
    expect(window.location.hash).toBe('#/tasks');
  });

  test('REQ-01: a lost answer keeps the name, says so, and reads the board again', async () => {
    const { api, user } = await open();
    api.on((req) => {
      if (req.path === '/api/releases') throw new TypeError('Failed to fetch');
      return undefined;
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    const before = api.requests.filter((r) => r.path === '/api/work-items?project=alpha').length;
    await user.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('The release may or may not have been created. Look at the board before you create it again.');
    expect(nameField()).toHaveValue('Spring');
    await vi.waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items?project=alpha').length).toBeGreaterThan(before));
  });

  test.each([
    ['a refusal', () => ({ status: 409, body: { error: 'conflict', message: 'A release is already open.' } })],
    ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on "Create release" again, although a browser takes it from a disabled button', async (_, answer) => {
    const { api, user } = await open();
    api.on((req) => {
      if (req.path !== '/api/releases') return undefined;
      // jsdom leaves the focus on a disabled button; a browser does not.
      (document.activeElement as HTMLElement).blur();
      return answer();
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    await screen.findByRole('alert');
    await vi.waitFor(() => expect(createButton()).toHaveFocus());
  });

  test('a person who moved to another control while the request ran keeps the focus there', async () => {
    const { api, user } = await open();
    api.on((req) => {
      if (req.path !== '/api/releases') return undefined;
      nameField().focus();
      return { status: 409, body: { error: 'conflict', message: 'A release is already open.' } };
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    await screen.findByRole('alert');
    await vi.waitFor(() => expect(createButton()).toBeEnabled());
    expect(nameField()).toHaveFocus();
  });

  test('REQ-01: changing the project closes the form, and the request then carries the new project', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await inFilters(user, () => choose(user, 'Project', 'beta'));
    await screen.findByRole('link', { name: 'Beta bug' });
    expect(screen.queryByRole('form', { name: 'New release' })).toBeNull();
    await user.click(newRelease());
    expect(nameField()).toHaveValue('');
    await user.type(nameField(), 'Autumn');
    await user.click(createButton());
    await vi.waitFor(() => expect(creates(api)).toHaveLength(1));
    expect(JSON.parse(String(creates(api)[0].body))).toEqual({ project: 'beta', name: 'Autumn' });
  });

  test('REQ-01: the control shows beside the board with the filters closed, and not before a project is open', async () => {
    mockApi({ username: 'alice', workItems: [] });
    renderApp('#/tasks');
    await screen.findByText('No work items.');
    expect(screen.queryByRole('button', { name: 'New release' })).toBeNull();
    cleanup();
    await open();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(newRelease()).toBeInTheDocument();
  });
});

describe('A5: New work item and New release share one row, and New PRD is not on Tasks (R13, R14)', () => {
  test('New release stands in the row of New work item, with the same look, and its form opens below the row', async () => {
    const { user } = await open();
    const item = screen.getByRole('link', { name: 'New work item' });
    const release = screen.getByRole('button', { name: 'New release' });
    const row = item.parentElement!;
    expect(release.parentElement).toBe(row);
    expect(row).toHaveClass('flex-wrap', 'min-w-0', 'max-w-full');
    // The same look: the classes of the link are the classes of the button.
    expect(release.className).toBe(item.className);
    expect(release).toHaveAttribute('aria-expanded', 'false');
    await user.click(release);
    const form = screen.getByRole('form', { name: 'New release' });
    expect(row.contains(form)).toBe(false);
    expect(row.nextElementSibling).toBe(form);
    expect(release).toHaveAttribute('aria-expanded', 'true');
    // The row stays as it was while the form is open.
    expect(screen.getByRole('button', { name: 'New release' }).parentElement).toBe(row);
    expect(screen.getByRole('link', { name: 'New work item' }).parentElement).toBe(row);
  });

  test('there is no New PRD on Tasks, with items or without', async () => {
    await open('#/tasks?project=beta');
    expect(screen.queryByRole('link', { name: 'New PRD' })).toBeNull();
    cleanup();
    mockApi({ username: 'alice', workItems: [] });
    renderApp('#/tasks');
    await screen.findByText('No work items.');
    expect(screen.queryByRole('link', { name: 'New PRD' })).toBeNull();
    expect(screen.queryByText('New PRD')).toBeNull();
  });
});

describe('the New work item control (Write a Story REQ-04)', () => {
  test('shows without any work item, alone in its row, and then names no project', async () => {
    mockApi({ username: 'alice', workItems: [] });
    renderApp('#/tasks');
    await screen.findByText('No work items.');
    const link = screen.getByRole('link', { name: 'New work item' });
    expect(link).toHaveAttribute('href', '#/new-work-item');
    expect([...link.parentElement!.children]).toEqual([link]);
  });

  test("opens the form at #/new-work-item with the board's project", async () => {
    const { api, user } = await open('#/tasks?project=beta');
    const link = screen.getByRole('link', { name: 'New work item' });
    expect(link).toHaveAttribute('href', '#/new-work-item?project=beta');
    api.on((req) =>
      req.path === '/api/work-items/new' && req.method === 'GET'
        ? {
            status: 200,
            body: {
              types: ['story', 'task'],
              projects: [
                { project: 'alpha', statuses: ['proposed'], agents: [], people: [], reason: null },
                { project: 'beta', statuses: ['proposed'], agents: [], people: [], reason: null },
              ],
            },
          }
        : undefined,
    );
    await user.click(link);
    expect(await screen.findByRole('form', { name: 'New work item' })).toBeInTheDocument();
    expect(screen.getByLabelText('Project')).toHaveValue('beta');
  });
});

test('each filter list and its label may grow no wider than the view, so a long path stays inside a narrow page', async () => {
  const { user } = await open();
  const filters = await openFilters(user);
  for (const name of ['Project', 'Type', 'PRD', 'Feature']) {
    const list = filters.getByRole('combobox', { name });
    expect(list).toHaveClass('max-w-full');
    expect(list.closest('label')).toHaveClass('min-w-0', 'max-w-full');
  }
});

describe('Decision and Approval Types REQ-13: the task view shows both types', () => {
  const TYPED: WorkItem[] = [
    { id: 'd1', project: 'gamma', type: 'decision', display_name: 'Open decision', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 0 },
    { id: 'd2', project: 'gamma', type: 'decision', display_name: 'Closed decision', status: 'done', assignee_user: 'alice', assignee_agent_id: null, priority: 0 },
    { id: 'p1', project: 'gamma', type: 'approval', display_name: 'Open approval', status: 'ready', assignee_user: 'bob', assignee_agent_id: null, priority: 0 },
    { id: 'p2', project: 'gamma', type: 'approval', display_name: 'Closed approval', status: 'cancelled', assignee_user: 'bob', assignee_agent_id: null, priority: 0 },
    { id: 's1', project: 'gamma', type: 'story', display_name: 'Gamma story', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0 },
    { id: 't1', project: 'gamma', type: 'task', display_name: 'Gamma task', status: 'done', assignee_user: null, assignee_agent_id: null, priority: 0 },
  ];

  async function gamma() {
    const api = mockApi({ username: 'alice', workItems: TYPED });
    const user = renderApp('#/tasks?project=gamma');
    await screen.findByRole('link', { name: 'Gamma story' });
    return { api, user };
  }

  test('the Type filter offers decision and approval, and a card names its type', async () => {
    const { user } = await gamma();
    expect(screen.getByRole('link', { name: 'Open decision' }).querySelector('[data-field="type"]')).toHaveTextContent('decision');
    expect(screen.getByRole('link', { name: 'Open approval' }).querySelector('[data-field="type"]')).toHaveTextContent('approval');
    await openFilters(user);
    expect(optionsOf('Type')).toEqual(['All', 'approval', 'decision', 'story', 'task']);
  });

  test.each([
    ['decision', ['Closed decision', 'Open decision']],
    ['approval', ['Closed approval', 'Open approval']],
    ['story', ['Gamma story']],
    ['task', ['Gamma task']],
  ])('filtering for %s finds the open and the closed items of that type, and no others', async (type, names) => {
    const { user } = await gamma();
    await inFilters(user, () => choose(user, 'Type', type));
    await screen.findByRole('link', { name: names[0] });
    expect(window.location.hash).toContain(`type=${type}`);
    expect(cards().sort()).toEqual(names);
  });

  test("the New work item form offers neither type when Core's form read leaves them out", async () => {
    const { api, user } = await gamma();
    api.on((req) =>
      req.path === '/api/work-items/new' && req.method === 'GET'
        ? { status: 200, body: { types: ['story', 'task', 'bug'], projects: [{ project: 'gamma', statuses: ['proposed'], agents: [], people: [], reason: null }] } }
        : undefined,
    );
    await user.click(screen.getByRole('link', { name: 'New work item' }));
    await screen.findByRole('form', { name: 'New work item' });
    const options = within(screen.getByLabelText('Type')).getAllByRole('option').map((o) => o.textContent);
    expect(options).not.toContain('decision');
    expect(options).not.toContain('approval');
  });
});

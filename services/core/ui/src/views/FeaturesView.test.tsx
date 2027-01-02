import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { Features } from '../platform/features';
import { announceWorkItem, type WorkItem } from '../platform/workItems';
import { featuresFor, mockApi, renderApp, SEEDED_FEATURES, SEEDED_PRD } from '../testing/mockApi';
import { FeaturesView } from './FeaturesView';

// Features View REQ-11, against the seeded answer: a card for each row of REQ-09's table (`row-1` to `row-10`).

const featureReads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.split('?')[0] === '/api/features');
const group = (state: string) => document.querySelector<HTMLElement>(`[data-group="${state}"]`)!;
const keysIn = (el: HTMLElement) => [...el.querySelectorAll('[data-feature]')].map((c) => c.getAttribute('data-feature'));
const card = (key: string) => document.querySelector<HTMLElement>(`[data-feature="${key}"]`)!;
const count = (state: string) => within(group(state)).getByRole('heading').querySelector('[data-field="count"]')!.textContent;

async function open(hash = '#/features', features?: (project: string | undefined) => Features | undefined) {
  const api = mockApi({ features });
  const user = renderApp(hash);
  await screen.findByRole('checkbox', { name: 'Show replaced features' });
  return { api, user };
}

const withBody = (patch: Partial<Features>) => featuresFor({ ...SEEDED_FEATURES, ...patch });

test('it shows "Loading features…" while it loads, and reads the list when it is opened', async () => {
  const api = mockApi();
  let release: () => void = () => {};
  const held = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
  api.on((req) => (req.path.startsWith('/api/features') ? held : undefined));
  renderApp('#/features');
  expect(await screen.findByText('Loading features…')).toBeInTheDocument();
  await act(async () => release());
  await screen.findByRole('link', { name: 'Features View' });
  expect(screen.queryByText('Loading features…')).toBeNull();
  expect(featureReads(api).map((r) => r.path)).toEqual(['/api/features']);
});

test("each row of REQ-09's table stands in its group, with the group's heading and number; a feature without a state stands in none", async () => {
  await open();
  expect(within(group('planned')).getByRole('heading', { level: 2 })).toHaveTextContent('Planned 4');
  expect(within(group('in-progress')).getByRole('heading', { level: 2 })).toHaveTextContent('In progress 3');
  expect(within(group('delivered')).getByRole('heading', { level: 2 })).toHaveTextContent('Delivered 3');
  expect(keysIn(group('delivered'))).toEqual(['row-1', 'row-2', 'row-6']);
  expect(keysIn(group('in-progress'))).toEqual(['row-3', 'row-4', 'row-7']);
  expect(keysIn(group('planned'))).toEqual(['row-5', 'row-8', 'row-10', 'no-prd']);
  expect(document.querySelector('[data-feature="row-9"]')).toBeNull();
});

test("a card shows the name, the PRD's title, the stories and its marks; a feature without a PRD shows \"No PRD\" as text", async () => {
  await open();
  expect(within(card('row-3')).getByText('3 of 5 stories done')).toBeInTheDocument();
  expect(within(card('row-2')).getByText('1 of 1 story done')).toBeInTheDocument();
  expect(within(card('row-6')).getByText('No stories')).toBeInTheDocument();
  expect(within(card('row-3')).getByRole('link', { name: 'Work in the UI' })).toBeInTheDocument();
  expect(within(card('row-6')).getByRole('link', { name: 'Core Platform' })).toBeInTheDocument();
  const noPrd = card('no-prd');
  expect(within(noPrd).getByText('No PRD').tagName).toBe('SPAN');
  expect(within(noPrd).getAllByRole('link').map((l) => l.textContent)).toEqual(['Without A PRD']);
  // The marks are words, so colour is never the only sign.
  expect(within(card('row-3')).getByText('Needs attention')).toBeInTheDocument();
  expect(within(card('row-1')).getByText('Shipped in v10.10.0, running here')).toBeInTheDocument();
  expect(within(card('row-2')).getByText('Shipped in v10.9.0, not yet running here')).toBeInTheDocument();
  expect(within(card('row-6')).getByText('Shipped in v10.8.0')).toBeInTheDocument();
  expect(card('row-4').querySelector('[data-mark]')).toBeNull();
});

test("the name writes open=<key> and the PRD's title writes doc=<the PRD's id>, keeping the other parameters", async () => {
  mockApi();
  const route = { view: 'features' as const, project: 'vertair-source', prd: SEEDED_PRD.ui, group: 'planned' as const, replaced: true, search: 'x', item: 'w1' };
  render(<FeaturesView route={route} go={() => {}} />);
  const name = await screen.findByRole('link', { name: 'Features View' });
  expect(name).toHaveAttribute('href', '#/features?project=vertair-source&prd=prd-ui&group=planned&replaced=1&open=row-3&search=x&item=w1');
  expect(within(card('row-3')).getByRole('link', { name: 'Work in the UI' })).toHaveAttribute(
    'href',
    '#/features?project=vertair-source&prd=prd-ui&group=planned&replaced=1&doc=prd-ui&search=x&item=w1',
  );
});

test('following a name or a title writes the address and still shows the view; a name opens the feature modal, a title the document modal', async () => {
  const { user } = await open('#/features?group=planned');
  await user.click(screen.getByRole('link', { name: 'Nothing Started' }));
  await waitFor(() => expect(window.location.hash).toBe('#/features?group=planned&open=row-5'));
  // The feature modal (REQ-12) opens over the view for `open`.
  expect(await screen.findByRole('dialog', { name: 'Nothing Started' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Features', level: 1 })).toBeInTheDocument();
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(window.location.hash).toBe('#/features?group=planned'));
  await user.click(within(card('row-5')).getByRole('link', { name: 'Work in the UI' }));
  await waitFor(() => expect(window.location.hash).toBe('#/features?group=planned&doc=prd-ui'));
  expect(screen.getByRole('heading', { name: 'Features', level: 1 })).toBeInTheDocument();
  // The document modal (REQ-12) opens over the view for `doc`, with no feature modal below it.
  expect(await screen.findByRole('dialog', { name: 'Document' })).toBeInTheDocument();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
});

test('the features without a status are counted in a sentence, with a button that lists them below the groups', async () => {
  const { user } = await open();
  expect(screen.getByText('1 feature has no stories and no document status')).toBeInTheDocument();
  expect(screen.queryByRole('list', { name: 'Features without a status' })).toBeNull();
  const button = screen.getByRole('button', { name: 'List them' });
  expect(button).toHaveAttribute('aria-expanded', 'false');
  await user.click(button);
  const list = screen.getByRole('list', { name: 'Features without a status' });
  expect(keysIn(list)).toEqual(['row-9']);
  expect(within(list).getByRole('link', { name: 'No Status' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Hide them' })).toHaveAttribute('aria-expanded', 'true');
});

test('the sentence counts many features in the plural, and does not show when there are none', async () => {
  const many = SEEDED_FEATURES.features.concat(
    Array.from({ length: 11 }, (_, i) => ({ ...SEEDED_FEATURES.features[8], key: `none-${i}`, name: `None ${i}` })),
  );
  await open('#/features', withBody({ features: many }));
  expect(screen.getByText('12 features have no stories and no document status')).toBeInTheDocument();
});

test('without features in no group, the sentence does not show', async () => {
  await open('#/features', withBody({ features: SEEDED_FEATURES.features.filter((f) => f.state !== null) }));
  expect(screen.queryByText(/no stories and no document status/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'List them' })).toBeNull();
});

test('"Show replaced features" is off at first; on, a replaced feature stands in its group with "Replaced", or in the list when it has no state', async () => {
  const { user } = await open();
  const box = screen.getByRole('checkbox', { name: 'Show replaced features' });
  expect(box).not.toBeChecked();
  expect(screen.queryByText('Replaced')).toBeNull();
  expect(count('in-progress')).toBe('3');
  await user.click(box);
  await waitFor(() => expect(window.location.hash).toBe('#/features?replaced=1'));
  expect(screen.getByRole('checkbox', { name: 'Show replaced features' })).toBeChecked();
  expect(keysIn(group('in-progress'))).toContain('replaced-1');
  expect(within(card('replaced-1')).getByText('Replaced')).toBeInTheDocument();
  expect(count('in-progress')).toBe('4');
  expect(screen.getByText('2 features have no stories and no document status')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'List them' }));
  expect(keysIn(screen.getByRole('list', { name: 'Features without a status' }))).toEqual(['row-9', 'replaced-2']);
  await user.click(screen.getByRole('checkbox', { name: 'Show replaced features' }));
  await waitFor(() => expect(window.location.hash).toBe('#/features'));
  expect(document.querySelector('[data-feature="replaced-1"]')).toBeNull();
});

test('each PRD whose table cannot be read is named with its reason', async () => {
  await open();
  expect(
    screen.getByText('The capability table of Core Platform cannot be read: it has no column "Specification". Features that have no specification yet may be missing.'),
  ).toBeInTheDocument();
});

test('"9 stories name no feature" links to the task view, filtered to the project, stories and "No feature"', async () => {
  await open();
  expect(screen.getByRole('link', { name: '9 stories name no feature' })).toHaveAttribute('href', '#/tasks?project=vertair-source&type=story&feature=none');
});

test('one story without a feature is said in the singular, and none shows no sentence', async () => {
  await open('#/features', withBody({ storiesWithoutFeature: 1 }));
  expect(screen.getByRole('link', { name: '1 story names no feature' })).toBeInTheDocument();
  cleanup();
  await open('#/features', withBody({ storiesWithoutFeature: 0 }));
  expect(screen.queryByText(/names? no feature/)).toBeNull();
});

test('the PRD filter has "All", a choice for each PRD and "No PRD", and applies to the cards, the numbers, the list and the tables', async () => {
  const { user } = await open('#/features?replaced=1');
  const filter = screen.getByRole('combobox', { name: 'PRD' });
  expect(within(filter).getAllByRole('option').map((o) => o.textContent)).toEqual(['All', 'Core Platform', 'Work in the UI', 'Old Plans', 'No PRD']);
  await user.selectOptions(filter, 'Core Platform');
  await waitFor(() => expect(window.location.hash).toBe('#/features?prd=prd-core&replaced=1'));
  expect(keysIn(group('planned'))).toEqual(['row-8']);
  expect(count('in-progress')).toBe('1');
  expect(count('delivered')).toBe('1');
  expect(screen.queryByText(/no stories and no document status/)).toBeNull();
  expect(screen.getByText(/The capability table of Core Platform cannot be read/)).toBeInTheDocument();
  // The stories without a feature have no PRD, so the filter leaves them.
  expect(screen.getByRole('link', { name: '9 stories name no feature' })).toBeInTheDocument();
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'Work in the UI');
  await waitFor(() => expect(window.location.hash).toBe('#/features?prd=prd-ui&replaced=1'));
  expect(screen.queryByText(/The capability table of/)).toBeNull();
  expect(screen.getByText('1 feature has no stories and no document status')).toBeInTheDocument();
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'No PRD');
  await waitFor(() => expect(window.location.hash).toBe('#/features?prd=none&replaced=1'));
  expect(keysIn(document.body)).toEqual(['no-prd']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'All');
  await waitFor(() => expect(window.location.hash).toBe('#/features?replaced=1'));
});

test('"No PRD" is offered only when a feature has no PRD', async () => {
  await open('#/features', withBody({ features: SEEDED_FEATURES.features.filter((f) => f.prd !== null) }));
  expect(within(screen.getByRole('combobox', { name: 'PRD' })).queryByRole('option', { name: 'No PRD' })).toBeNull();
});

test('"No feature matches this filter." when the filter leaves nothing', async () => {
  await open(`#/features?prd=${SEEDED_PRD.old}`);
  expect(screen.getByText('No feature matches this filter.')).toBeInTheDocument();
  expect(document.querySelector('[data-group]')).toBeNull();
});

test('the project select shows with more than one project, and a change reads the other project', async () => {
  const { api, user } = await open();
  const select = screen.getByRole('combobox', { name: 'Project' });
  expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['vertair-source', 'alpha']);
  await user.selectOptions(select, 'alpha');
  await waitFor(() => expect(window.location.hash).toBe('#/features?project=alpha'));
  expect(await screen.findByText('This project has no features.')).toBeInTheDocument();
  expect(featureReads(api).map((r) => r.path)).toEqual(['/api/features', '/api/features?project=alpha']);
});

test('with one project there is no project select', async () => {
  await open('#/features', withBody({ projects: ['vertair-source'] }));
  expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
});

describe('the projects of a shared library (Shared Library REQ-12)', () => {
  // A library named after neither project: the view learns the project from Core's answer, never from a name.
  const SHARED_PRD = { id: 'prd-shared', name: 'shared-lib/prds/billing.md', title: 'Billing' };
  const spec = (key: string, name: string) => ({
    key,
    name,
    document: { id: key, name: `shared-lib/features/${key}.md` },
    prd: SHARED_PRD.id,
    state: 'planned' as const,
    stories: { done: 0, total: 0 },
    needsAttention: false,
    shippedIn: null,
    replaced: false,
  });
  const answerOf = (project: string): Features => ({
    projects: ['alpha', 'beta'],
    project,
    prds: [SHARED_PRD],
    features: project === 'alpha' ? [spec('spec-alpha', 'Invoices of Alpha')] : [spec('spec-beta', 'Invoices of Beta')],
    unreadable: [],
    storiesWithoutFeature: 0,
  });
  // Without a project in the address, Core chooses beta, which is not the first of the list.
  const core = (project: string | undefined) => (project === undefined ? answerOf('beta') : ['alpha', 'beta'].includes(project) ? answerOf(project) : undefined);

  test("without a project in the address it shows the project that Core's answer names, in the select and in the links", async () => {
    const { api } = await open('#/features', core);
    expect(featureReads(api).map((r) => r.path)).toEqual(['/api/features']);
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('beta');
    expect(keysIn(group('planned'))).toEqual(['spec-beta']);
    expect(screen.getByRole('link', { name: 'New PRD' })).toHaveAttribute('href', '#/new-prd?project=beta');
  });

  test('a project in the address is read and chosen', async () => {
    const { api } = await open('#/features?project=alpha', core);
    expect(featureReads(api).map((r) => r.path)).toEqual(['/api/features?project=alpha']);
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha');
    expect(keysIn(group('planned'))).toEqual(['spec-alpha']);
  });

  test("a shared PRD stands under each project with only that project's features, as Core gives them", async () => {
    const { user } = await open('#/features?project=alpha', core);
    expect(within(card('spec-alpha')).getByRole('link', { name: 'Billing' })).toBeInTheDocument();
    expect(document.querySelector('[data-feature="spec-beta"]')).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'beta');
    await waitFor(() => expect(window.location.hash).toBe('#/features?project=beta'));
    await screen.findByRole('link', { name: 'Invoices of Beta' });
    expect(within(card('spec-beta')).getByRole('link', { name: 'Billing' })).toBeInTheDocument();
    expect(document.querySelector('[data-feature="spec-alpha"]')).toBeNull();
    expect(within(screen.getByRole('combobox', { name: 'PRD' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['All', 'Billing']);
  });

  test('the view filters nothing by project: each feature of the answer shows', async () => {
    const both = (project: string | undefined) => {
      const a = core(project);
      return a === undefined ? a : { ...a, features: [spec('spec-alpha', 'Invoices of Alpha'), spec('spec-beta', 'Invoices of Beta')] };
    };
    await open('#/features?project=alpha', both);
    expect(keysIn(group('planned'))).toEqual(['spec-alpha', 'spec-beta']);
  });

  test("with one project there is no select and no project's name on the page (REQ-15)", async () => {
    await open('#/features', () => ({ ...answerOf('alpha'), projects: ['alpha'] }));
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
    expect(keysIn(group('planned'))).toEqual(['spec-alpha']);
    expect(document.body.textContent).not.toMatch(/\balpha\b/);
  });
});

test('a failed read shows the error with "Try again", which reads again', async () => {
  const api = mockApi();
  let fail = true;
  api.on((req) => (fail && req.path.startsWith('/api/features') ? { status: 500, body: { error: 'Core could not read the library.' } } : undefined));
  const user = renderApp('#/features');
  expect(await screen.findByRole('alert')).toHaveTextContent('Core could not read the library.');
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('link', { name: 'Features View' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(featureReads(api)).toHaveLength(2);
});

test('it loads again when a work item changes in a modal above it, and keeps the cards on the screen meanwhile', async () => {
  const { api } = await open();
  let release: () => void = () => {};
  api.on((req) => (req.path.startsWith('/api/features') ? new Promise((resolve) => (release = () => resolve(undefined))) : undefined));
  act(() => announceWorkItem({ id: 'w1' } as WorkItem));
  await waitFor(() => expect(featureReads(api)).toHaveLength(2));
  expect(screen.getByRole('link', { name: 'Features View' })).toBeInTheDocument();
  expect(screen.queryByText('Loading features…')).toBeNull();
  await act(async () => release());
  expect(screen.getByRole('link', { name: 'Features View' })).toBeInTheDocument();
});

test('"This project has no features." when the list is empty', async () => {
  mockApi({ features: withBody({ features: [], prds: [], unreadable: [] }) });
  renderApp('#/features');
  expect(await screen.findByText('This project has no features.')).toBeInTheDocument();
});

// Workflow moves into Tasks and Ontology, R14 and A5, second half: New PRD stands on Features, in the row of the title.
describe('A5: New PRD on Features (R14)', () => {
  const newPrd = () => screen.getByRole('link', { name: 'New PRD' });
  const PROJECTS = [
    { project: 'vertair-source', folder: 'vertair-source/prds', repository: 'vertair-source', reason: null },
    { project: 'alpha', folder: 'alpha/prds', repository: 'alpha', reason: null },
  ];

  test('it stands in the row of the title, a row that wraps on a phone', async () => {
    await open();
    const row = screen.getByRole('heading', { name: 'Features', level: 1 }).parentElement!;
    expect(newPrd().parentElement).toBe(row);
    expect(row).toHaveClass('flex-wrap', 'min-w-0', 'max-w-full');
  });

  test('it shows while the page loads, with the project of the address, or none without one', async () => {
    for (const [hash, href] of [
      ['#/features', '#/new-prd'],
      ['#/features?project=alpha', '#/new-prd?project=alpha'],
    ]) {
      const api = mockApi();
      api.on((req) => (req.path.startsWith('/api/features') ? new Promise(() => {}) : undefined));
      renderApp(hash);
      expect(await screen.findByText('Loading features…')).toBeInTheDocument();
      expect(newPrd()).toHaveAttribute('href', href);
      cleanup();
    }
  });

  test('it shows after a failed read, with the project of the address', async () => {
    const api = mockApi();
    api.on((req) => (req.path.startsWith('/api/features') ? { status: 500, body: { error: 'Core could not read the library.' } } : undefined));
    renderApp('#/features?project=alpha');
    expect(await screen.findByRole('alert')).toHaveTextContent('Core could not read the library.');
    expect(newPrd()).toHaveAttribute('href', '#/new-prd?project=alpha');
  });

  test('once the answer came, it names the project of the answer', async () => {
    await open();
    expect(newPrd()).toHaveAttribute('href', '#/new-prd?project=vertair-source');
  });

  test('in a project without features it shows, and the form opens with that project chosen', async () => {
    mockApi({ prdRequestProjects: PROJECTS });
    const user = renderApp('#/features?project=alpha');
    expect(await screen.findByText('This project has no features.')).toBeInTheDocument();
    const link = newPrd();
    expect(link).toHaveAttribute('href', '#/new-prd?project=alpha');
    await user.click(link);
    expect(await screen.findByRole('form', { name: 'New PRD' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'alpha' })).toBeChecked());
    expect(screen.getByLabelText('Folder')).toHaveValue('alpha/prds');
  });
});

describe('one group at a time below 768 pixels', () => {
  test('In progress is chosen first; the groups that are not chosen carry the class that hides them below 768 pixels', async () => {
    await open();
    expect(group('in-progress')).not.toHaveClass('hidden');
    for (const g of ['planned', 'delivered']) expect(group(g)).toHaveClass('hidden', 'md:block');
    const buttons = within(screen.getByRole('group', { name: 'Group' }));
    expect(screen.getByRole('group', { name: 'Group' })).toHaveClass('md:hidden');
    expect(buttons.getAllByRole('button').map((b) => b.textContent)).toEqual(['Planned 4', 'In progress 3', 'Delivered 3']);
    expect(buttons.getByRole('button', { name: 'In progress 3' })).toHaveAttribute('aria-pressed', 'true');
    expect(buttons.getByRole('button', { name: 'Planned 4' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('the three buttons choose the group, and the address carries it', async () => {
    const { user } = await open();
    const buttons = within(screen.getByRole('group', { name: 'Group' }));
    await user.click(buttons.getByRole('button', { name: 'Planned 4' }));
    await waitFor(() => expect(window.location.hash).toBe('#/features?group=planned'));
    expect(buttons.getByRole('button', { name: 'Planned 4' })).toHaveAttribute('aria-pressed', 'true');
    expect(group('planned')).not.toHaveClass('hidden');
    expect(group('in-progress')).toHaveClass('hidden', 'md:block');
    await user.click(buttons.getByRole('button', { name: 'Delivered 3' }));
    await waitFor(() => expect(window.location.hash).toBe('#/features?group=delivered'));
    expect(group('delivered')).not.toHaveClass('hidden');
    expect(group('planned')).toHaveClass('hidden');
    await user.click(buttons.getByRole('button', { name: 'In progress 3' }));
    await waitFor(() => expect(window.location.hash).toBe('#/features'));
    expect(group('in-progress')).not.toHaveClass('hidden');
  });

  test('at each choice the pressed button has one background, bg-inverse, with text-on-inverse, and the others have no bg-inverse', async () => {
    const { user } = await open();
    const buttons = within(screen.getByRole('group', { name: 'Group' }));
    const names = ['Planned 4', 'In progress 3', 'Delivered 3'];
    const check = (chosen: string) => {
      for (const name of names) {
        const b = buttons.getByRole('button', { name });
        if (name === chosen) {
          expect(b).toHaveAttribute('aria-pressed', 'true');
          expect(b).toHaveClass('bg-inverse', 'text-on-inverse', 'h-8', 'border', 'border-border', 'focus-visible:ring-2');
          expect(b).not.toHaveClass('bg-transparent');
        } else {
          expect(b).toHaveAttribute('aria-pressed', 'false');
          expect(b).not.toHaveClass('bg-inverse');
        }
      }
    };
    check('In progress 3');
    for (const name of ['Planned 4', 'Delivered 3', 'In progress 3']) {
      await user.click(buttons.getByRole('button', { name }));
      await waitFor(() => expect(buttons.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true'));
      check(name);
    }
  });

  test('a link with a group shows that group, and an unknown group shows the default', async () => {
    await open('#/features?group=delivered');
    expect(group('delivered')).not.toHaveClass('hidden');
    expect(group('in-progress')).toHaveClass('hidden');
    cleanup();
    await open('#/features?group=sideways');
    expect(group('in-progress')).not.toHaveClass('hidden');
  });
});

test('it offers no drag, no due date, no percentage, no timeline and no control that sets a state', async () => {
  await open('#/features?replaced=1');
  const view = screen.getByRole('main');
  expect(view.querySelector('[draggable="true"]')).toBeNull();
  expect(view.querySelector('input[type="date"], input[type="datetime-local"], progress, meter')).toBeNull();
  expect(view.textContent).not.toMatch(/%|due|timeline/i);
  expect(within(view).getAllByRole('combobox').map((c) => c.getAttribute('aria-label') ?? c.closest('label')?.firstChild?.textContent)).toEqual(['Project', 'PRD']);
  expect(within(view).getAllByRole('checkbox')).toHaveLength(1);
  expect(within(view).getAllByRole('button').map((b) => b.textContent)).toEqual(['Planned 4', 'In progress 4', 'Delivered 3', 'List them']);
});

test('each list and its label may grow no wider than the view, so a long title stays inside a phone window', async () => {
  await open();
  for (const name of ['Project', 'PRD']) {
    const list = screen.getByRole('combobox', { name });
    expect(list).toHaveClass('max-w-full');
    expect(list.closest('label')).toHaveClass('min-w-0', 'max-w-full');
  }
});

// Reshape Features REQ-16: the selection and the merge form.
describe('merging features (Reshape Features REQ-16)', () => {
  const MAY = [{ project: 'vertair-source', folder: 'vertair-source/prds', repository: 'vertair-source', reason: null }];
  const chosenText = () => document.querySelector<HTMLElement>('[data-field="chosen"]')!;
  const view = () => screen.getByRole('main');

  async function openMay(hash = '#/features', options: Parameters<typeof mockApi>[0] = {}) {
    const api = mockApi({ prdRequestProjects: MAY, ...options });
    const user = renderApp(hash);
    await screen.findByRole('button', { name: 'Merge features' });
    return { api, user };
  }

  test('a person without the right sees no "Merge features": no project, a refusing reason, another project, a read that fails', async () => {
    for (const projects of [undefined, [{ ...MAY[0], reason: { error: 'AGENT_NOT_ENABLED', message: 'No.' } }], [{ ...MAY[0], project: 'alpha' }]]) {
      mockApi({ prdRequestProjects: projects });
      renderApp('#/features');
      await screen.findByRole('link', { name: 'Features View' });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Merge features' })).toBeNull());
      cleanup();
    }
    const api = mockApi();
    api.on((req) => (req.path === '/api/prd-requests/projects' ? { status: 500, body: { error: 'down' } } : undefined));
    renderApp('#/features');
    await screen.findByRole('link', { name: 'Features View' });
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/prd-requests/projects')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Merge features' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('while the read of the right loads, the cards show and "Merge features" does not', async () => {
    const api = mockApi({ prdRequestProjects: MAY });
    let release: () => void = () => {};
    const held = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
    api.on((req) => (req.path === '/api/prd-requests/projects' ? held : undefined));
    renderApp('#/features');
    await screen.findByRole('link', { name: 'Features View' });
    expect(screen.queryByRole('button', { name: 'Merge features' })).toBeNull();
    await act(async () => release());
    expect(await screen.findByRole('button', { name: 'Merge features' })).toBeInTheDocument();
  });

  test('the selection puts a checkbox on each Planned card that is not replaced, named by the feature', async () => {
    const { user } = await openMay('#/features?replaced=1');
    expect(within(view()).getAllByRole('checkbox')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    const boxes = within(view()).getAllByRole('checkbox', { name: /^Choose / });
    expect(boxes.map((b) => b.closest('[data-feature]')!.getAttribute('data-feature')).sort()).toEqual(['no-prd', 'row-10', 'row-5', 'row-8']);
    expect(screen.getByRole('checkbox', { name: 'Choose Nothing Started' })).toBeInTheDocument();
    for (const key of ['row-3', 'row-1', 'replaced-1']) expect(card(key).querySelector('input[type="checkbox"]')).toBeNull();
  });

  test('"Continue" is enabled when two are chosen, the view says how many, and the person can leave the selection', async () => {
    const { user } = await openMay();
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    const cont = screen.getByRole('button', { name: 'Continue' });
    expect(cont).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Choose Nothing Started' }));
    expect(chosenText()).toHaveTextContent('1 feature chosen');
    expect(cont).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Choose Planned Row' }));
    expect(chosenText()).toHaveTextContent('2 features chosen');
    expect(cont).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('checkbox', { name: /^Choose / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Merge features' })).toHaveFocus();
    // Turned on again, the selection starts empty.
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    expect(screen.getByRole('checkbox', { name: 'Choose Nothing Started' })).not.toBeChecked();
  });

  test('a change of the group or the PRD filter keeps the choice; a change of the project ends the selection', async () => {
    const { user } = await openMay();
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Nothing Started' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Audited Document' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), SEEDED_PRD.core);
    await waitFor(() => expect(window.location.hash).toContain('prd=prd-core'));
    expect(chosenText()).toHaveTextContent('2 features chosen');
    expect(screen.queryByRole('checkbox', { name: 'Choose Nothing Started' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Choose Audited Document' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: /^Delivered/ }));
    await waitFor(() => expect(window.location.hash).toContain('group=delivered'));
    expect(chosenText()).toHaveTextContent('2 features chosen');
    await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), '');
    expect(screen.getByRole('checkbox', { name: 'Choose Nothing Started' })).toBeChecked();
    // Neither the choice nor the selection is in the address.
    expect(window.location.hash).not.toMatch(/row-5|row-8|merge|choose/i);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'alpha');
    await waitFor(() => expect(window.location.hash).toContain('project=alpha'));
    await screen.findByText('This project has no features.');
    expect(screen.queryByRole('group', { name: 'Merge selection' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Merge features' })).toBeNull();
  });

  test('"Continue" opens the merge form with the chosen features; the request names them, and the link opens the drafting task over the view', async () => {
    const { api, user } = await openMay();
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Nothing Started' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Planned Row' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    const form = screen.getByRole('form', { name: 'Merge features' });
    expect(within(within(form).getByRole('list', { name: 'Chosen features' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Nothing Started', 'Planned Row']);
    expect(window.location.hash).toBe('#/features');
    await user.type(within(form).getByRole('textbox'), 'One plan.');
    await user.click(within(form).getByRole('button', { name: 'Request the merge' }));
    expect(await within(form).findByRole('status')).toHaveTextContent('The agent is drafting. You get a review task when it stops.');
    const body = api.reshapeRequests[0];
    expect(body).toEqual({ id: body.id, project: 'vertair-source', action: 'merge', features: ['row-5', 'row-10'], text: 'One plan.' });
    const taskLink = within(form).getByRole('link', { name: 'Open the drafting task' });
    expect(taskLink).toHaveAttribute('href', `#/features?item=${body.id}`);
    await user.click(taskLink);
    await waitFor(() => expect(window.location.hash).toBe(`#/features?item=${body.id}`));
    expect(screen.getByRole('heading', { name: 'Features', level: 1 })).toBeInTheDocument();
  });

  test('a refusal keeps the choice and the text, and Cancel goes back to the selection with the choice', async () => {
    const { user } = await openMay('#/features', { reshape: () => ({ status: 409, body: { error: 'FEATURES_OF_TWO_PRDS', message: 'The features belong to two PRDs.' } }) });
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Nothing Started' }));
    await user.click(screen.getByRole('checkbox', { name: 'Choose Audited Document' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    const form = screen.getByRole('form', { name: 'Merge features' });
    await user.type(within(form).getByRole('textbox'), 'Keep it.');
    await user.click(within(form).getByRole('button', { name: 'Request the merge' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('The features belong to two PRDs.');
    expect(within(form).getByRole('textbox')).toHaveValue('Keep it.');
    expect(within(form).getAllByRole('listitem')).toHaveLength(2);
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('checkbox', { name: 'Choose Nothing Started' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Choose Audited Document' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();
  });

  test('the whole merge goes with the keyboard alone', async () => {
    const { api, user } = await openMay('#/features?group=planned');
    screen.getByRole('button', { name: 'Merge features' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('group', { name: 'Merge selection' })).toHaveFocus();
    // Tab through the bar to the cards, and choose two with Space.
    const box1 = screen.getByRole('checkbox', { name: 'Choose Nothing Started' });
    const box2 = screen.getByRole('checkbox', { name: 'Choose Planned Row' });
    for (let i = 0; i < 40 && document.activeElement !== box1; i++) await user.tab();
    expect(box1).toHaveFocus();
    await user.keyboard(' ');
    for (let i = 0; i < 40 && document.activeElement !== box2; i++) await user.tab();
    expect(box2).toHaveFocus();
    await user.keyboard(' ');
    const cont = screen.getByRole('button', { name: 'Continue' });
    for (let i = 0; i < 60 && document.activeElement !== cont; i++) await user.tab({ shift: true });
    expect(cont).toHaveFocus();
    await user.keyboard('{Enter}');
    const form = screen.getByRole('form', { name: 'Merge features' });
    expect(within(form).getByRole('textbox')).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');
    await within(form).findByRole('status');
    expect(api.reshapeRequests).toHaveLength(1);
  });

  test('the selection bar and the form wrap inside a narrow page', async () => {
    const { user } = await openMay();
    await user.click(screen.getByRole('button', { name: 'Merge features' }));
    expect(screen.getByRole('group', { name: 'Merge selection' })).toHaveClass('flex-wrap', 'min-w-0');
    expect(card('row-5')).toHaveClass('min-w-0', 'break-words');
  });
});

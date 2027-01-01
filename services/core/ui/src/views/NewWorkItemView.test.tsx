import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { linesOf, type NewWorkItemOffer } from '../platform/newWorkItem';
import type { Route } from '../route';
import type { Features } from '../platform/features';
import { FEATURES_UNREAD_TEXT } from '../components/ItemChange';
import { mockApi, SEEDED_FEATURES, type MockOptions, type Recorded } from '../testing/mockApi';
import { FILES_TEXT, LAST_PROJECT_KEY, LOST, NewWorkItemView, NONE_TEXT, SERVICES_TEXT } from './NewWorkItemView';

/**
 * Write a Story REQ-04 (the form), REQ-05, REQ-06 and REQ-07, and Complete and File a Work Item REQ-08 (a bug), with canned
 * answers in the shapes of Core's.
 */

const OFFER: NewWorkItemOffer = {
  types: ['story', 'task', 'bug', 'improvement'],
  projects: [
    { project: 'alpha', statuses: ['proposed', 'ready', 'in-progress', 'in-review'], agents: ['coder', 'refinement-agent'], people: ['alice', 'bob'], reason: null },
    // A custom status, no `ready`, and one agent and one person of alpha's.
    { project: 'beta', statuses: ['proposed', 'triage', 'in-progress'], agents: ['coder'], people: ['carol'], reason: null },
    { project: 'gamma', statuses: ['proposed', 'ready'], agents: [], people: [], reason: { error: 'WRITE_GATE_REJECTED', message: 'gamma is recorded in its outside tracker.' } },
  ],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Answer = { status: number; body?: unknown };

/** The answer Core gives an accepted request: the item, as its read gives it, in the project the request named. */
const created = (req: Recorded): Answer => {
  const body = JSON.parse(req.body as string);
  return { status: 201, body: { id: body.id, project: body.project, type: body.type, status: body.status, display_name: body.name } };
};

/**
 * Renders the form with `offer`, records each create request sent, and records each view `go` opens. `answer` scripts
 * Core's answer to a create request; it may throw to stand for a lost answer.
 */
async function open({ project, offer = OFFER, answer = created, features }: { project?: string; offer?: NewWorkItemOffer; answer?: (req: Recorded) => Answer | Promise<Answer>; features?: MockOptions['features'] } = {}) {
  const api = mockApi(features === undefined ? {} : { features });
  const sent: Record<string, unknown>[] = [];
  api.on((req) => {
    if (req.path !== '/api/work-items/new') return undefined;
    if (req.method === 'GET') return { status: 200, body: offer };
    sent.push(JSON.parse(req.body as string));
    return answer(req);
  });
  const opened: Route[] = [];
  const user = userEvent.setup();
  render(<NewWorkItemView project={project} go={(next) => opened.push(next)} />);
  await screen.findByRole('form', { name: 'New work item' });
  return { api, user, sent, opened };
}

const byLabel = (label: string | RegExp) => screen.getByLabelText(label);
const save = () => screen.getByRole('button', { name: 'Save' });
const STORY_LABELS = ['Behavior', 'Acceptance Criteria', 'Constraints', 'Edge Cases', 'Out of Scope'];

/** Fills the name and the five story fields, each with `text`. */
async function fillStory(user: ReturnType<typeof userEvent.setup>, name = 'Orders survive a restart', text = 'None') {
  await user.type(byLabel('Name'), name);
  for (const label of STORY_LABELS) await user.type(byLabel(label), text);
}

const optionsOf = (label: string) => within(byLabel(label)).getAllByRole('option').map((o) => o.textContent);

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('the lines of a text area', () => {
  test('each line trimmed, blank lines dropped', () => {
    expect(linesOf('services/core/a.py\n\n  services/core/b.py  \r\n   \n')).toEqual(['services/core/a.py', 'services/core/b.py']);
    expect(linesOf('   \n')).toEqual([]);
  });
});

describe('REQ-04: the form', () => {
  test('every field with its start value, and one Save', async () => {
    await open();
    expect(byLabel('Project')).toHaveValue('alpha');
    expect(byLabel('Type')).toHaveValue('story');
    expect(byLabel('Name')).toHaveValue('');
    for (const label of STORY_LABELS) expect(byLabel(label)).toHaveValue('');
    expect(byLabel('Description')).toHaveValue('');
    expect(byLabel('Status')).toHaveValue('proposed');
    expect(byLabel('Agent')).toHaveDisplayValue('Nobody');
    expect(byLabel('Person')).toHaveDisplayValue('Nobody');
    expect(byLabel('Priority')).toHaveDisplayValue('None (sorted last)');
    expect(byLabel('Files it will change')).toHaveValue('');
    expect(byLabel('Files it will change')).toHaveAccessibleDescription(FILES_TEXT);
    expect(byLabel('Services it will change')).toHaveValue('');
    expect(byLabel('Services it will change')).toHaveAccessibleDescription(SERVICES_TEXT);
    expect(screen.getAllByRole('button', { name: 'Save' })).toHaveLength(1);
  });

  test('project, type, status, agent and person are choices only, from the lists Core offered', async () => {
    await open();
    for (const label of ['Project', 'Type', 'Status', 'Agent', 'Person', 'Priority']) expect(byLabel(label).tagName).toBe('SELECT');
    expect(optionsOf('Project')).toEqual(['alpha', 'beta', 'gamma']);
    expect(optionsOf('Type')).toEqual(['story', 'task', 'bug', 'improvement']);
    expect(optionsOf('Status')).toEqual(['proposed', 'ready', 'in-progress', 'in-review']);
    expect(optionsOf('Agent')).toEqual(['Nobody', 'coder', 'refinement-agent']);
    expect(optionsOf('Person')).toEqual(['Nobody', 'alice', 'bob']);
    expect(optionsOf('Priority')).toEqual(['None (sorted last)', '1 (most urgent)', '2', '3', '4 (least urgent)']);
    // The only free texts are the name and the text areas.
    expect(screen.getAllByRole('textbox')).toHaveLength(1 + 5 + 3);
  });

  test('the five story fields show for a story and not for a task, whose description label names the instructions', async () => {
    const { user } = await open();
    for (const label of STORY_LABELS) expect(byLabel(label)).toBeInTheDocument();
    await user.selectOptions(byLabel('Type'), 'task');
    for (const label of STORY_LABELS) expect(screen.queryByLabelText(label)).toBeNull();
    expect(byLabel('Description (the agent reads its instructions here)')).toBeInTheDocument();
  });

  test('the sentence shows while the chosen status and agent would start an agent, and not otherwise', async () => {
    const { user } = await open();
    const sentence = () => document.querySelector('[data-sentence]');
    expect(sentence()).toBeNull();
    await user.selectOptions(byLabel('Status'), 'ready');
    expect(sentence()).toBeNull();
    await user.selectOptions(byLabel('Agent'), 'refinement-agent');
    expect(sentence()).toHaveTextContent('Saving this starts the agent refinement-agent, or queues it when other work holds the item.');
    await user.selectOptions(byLabel('Status'), 'in-progress');
    expect(sentence()).toBeNull();
  });

  test('a change of the project keeps every text and sets back only a choice the new project does not offer', async () => {
    const { user } = await open();
    await fillStory(user, 'Orders survive a restart', 'Text');
    await user.type(byLabel('Description'), 'More words.');
    await user.type(byLabel('Files it will change'), 'services/core/a.py');
    await user.type(byLabel('Services it will change'), 'core');
    await user.selectOptions(byLabel('Priority'), '2');
    await user.selectOptions(byLabel('Status'), 'in-progress');
    await user.selectOptions(byLabel('Agent'), 'coder');
    await user.selectOptions(byLabel('Person'), 'alice');
    await user.selectOptions(byLabel('Project'), 'beta');
    // Offered in beta: kept. Not offered: set back.
    expect(byLabel('Status')).toHaveValue('in-progress');
    expect(byLabel('Agent')).toHaveValue('coder');
    expect(byLabel('Person')).toHaveDisplayValue('Nobody');
    expect(byLabel('Priority')).toHaveDisplayValue('2');
    expect(byLabel('Name')).toHaveValue('Orders survive a restart');
    for (const label of STORY_LABELS) expect(byLabel(label)).toHaveValue('Text');
    expect(byLabel('Description')).toHaveValue('More words.');
    expect(byLabel('Files it will change')).toHaveValue('services/core/a.py');
    expect(byLabel('Services it will change')).toHaveValue('core');
    await user.selectOptions(byLabel('Status'), 'triage');
    await user.selectOptions(byLabel('Project'), 'alpha');
    expect(byLabel('Status')).toHaveValue('proposed');
    expect(byLabel('Agent')).toHaveValue('coder');
    expect(byLabel('Person')).toHaveDisplayValue('Nobody');
    // A choice that was set back stays at its start value when the person returns to the project that offered it.
    await user.selectOptions(byLabel('Project'), 'beta');
    expect(byLabel('Status')).toHaveValue('proposed');
  });

  test("a project with a reason shows it and disables Save", async () => {
    const { user } = await open();
    await fillStory(user);
    expect(save()).toBeEnabled();
    await user.selectOptions(byLabel('Project'), 'gamma');
    expect(screen.getByRole('alert')).toHaveTextContent('A work item cannot be created in gamma: gamma is recorded in its outside tracker.');
    expect(save()).toBeDisabled();
    // A project without any agent or person offers only "Nobody".
    expect(optionsOf('Agent')).toEqual(['Nobody']);
    expect(optionsOf('Person')).toEqual(['Nobody']);
  });

  test('Save sends every key that holds a value, and leaves out each empty one', async () => {
    const { user, sent } = await open();
    await user.type(byLabel('Name'), 'Orders survive a restart');
    await user.type(byLabel('Behavior'), 'Orders are kept.');
    await user.type(byLabel('Acceptance Criteria'), 'A restart loses none.');
    await user.type(byLabel('Constraints'), 'None');
    await user.type(byLabel('Edge Cases'), 'A crash mid-write.');
    await user.type(byLabel('Out of Scope'), 'Backups.');
    await user.type(byLabel('Description'), 'Context.');
    await user.selectOptions(byLabel('Status'), 'ready');
    await user.selectOptions(byLabel('Agent'), 'refinement-agent');
    await user.selectOptions(byLabel('Person'), 'bob');
    await user.selectOptions(byLabel('Priority'), '1');
    await user.type(byLabel('Files it will change'), 'services/core/a.py{Enter}{Enter}  services/core/b.py  {Enter}');
    await user.type(byLabel('Services it will change'), 'core{Enter}');
    await user.click(save());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      id: sent[0].id,
      project: 'alpha',
      type: 'story',
      status: 'ready',
      name: 'Orders survive a restart',
      description: 'Context.',
      story: { behavior: 'Orders are kept.', acceptanceCriteria: 'A restart loses none.', constraints: 'None', edgeCases: 'A crash mid-write.', outOfScope: 'Backups.' },
      assigneeAgentId: 'refinement-agent',
      assigneeUser: 'bob',
      priority: 1,
      writesFiles: ['services/core/a.py', 'services/core/b.py'],
      writesServices: ['core'],
    });
    expect(sent[0].id).toMatch(UUID);
  });

  test('a task sends no story, and nobody, no priority and blank texts are left out', async () => {
    const { user, sent } = await open();
    await user.selectOptions(byLabel('Type'), 'task');
    await user.type(byLabel('Name'), 'Rename the module');
    await user.type(byLabel('Description (the agent reads its instructions here)'), '   ');
    await user.type(byLabel('Files it will change'), '{Enter}   {Enter}');
    await user.click(save());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ id: sent[0].id, project: 'alpha', type: 'task', status: 'proposed', name: 'Rename the module' });
  });

  test.each(['bug', 'improvement'])('%s: the form shows no story fields and sends no story; at proposed with nobody no agent is started', async (type) => {
    const { user, sent } = await open();
    await user.selectOptions(byLabel('Type'), type);
    for (const label of STORY_LABELS) expect(screen.queryByLabelText(label)).toBeNull();
    expect(document.querySelector('[data-sentence]')).toBeNull();
    await user.type(byLabel('Name'), 'The overview drops the last row');
    await user.type(byLabel('Description (the agent reads its instructions here)'), 'Open the overview with 21 items: 20 show.');
    await user.click(save());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      id: sent[0].id,
      project: 'alpha',
      type,
      status: 'proposed',
      name: 'The overview drops the last row',
      description: 'Open the overview with 21 items: 20 show.',
    });
    expect(sent[0].id).toMatch(UUID);
  });

  test('a bug at ready with an agent says that saving starts the agent', async () => {
    const { user } = await open();
    await user.selectOptions(byLabel('Type'), 'bug');
    await user.selectOptions(byLabel('Status'), 'ready');
    await user.selectOptions(byLabel('Agent'), 'coder');
    expect(document.querySelector('[data-sentence]')).toHaveTextContent('Saving this starts the agent coder, or queues it when other work holds the item.');
  });

  test('at 360 pixels nothing is wider than the form: every field fills its column and may shrink', async () => {
    await open();
    for (const label of ['Project', 'Type', 'Name', ...STORY_LABELS, 'Description', 'Status', 'Agent', 'Person', 'Priority', 'Files it will change', 'Services it will change']) {
      expect(byLabel(label)).toHaveClass('w-full', 'min-w-0');
      expect(byLabel(label).parentElement).toHaveClass('min-w-0');
    }
    const form = screen.getByRole('form', { name: 'New work item' });
    expect(form).toHaveClass('min-w-0');
    expect(form.parentElement).toHaveClass('w-full', 'min-w-0', 'max-w-[40rem]', 'px-4');
    // The long texts wrap instead of pushing the width.
    expect(screen.getByText(FILES_TEXT)).toHaveClass('break-words');
  });
});

describe('REQ-05: the start project', () => {
  test('with one project the form is filled in without a choice', async () => {
    await open({ offer: { ...OFFER, projects: [OFFER.projects[1]] } });
    expect(byLabel('Project')).toHaveValue('beta');
  });

  test("the address's project comes first, before a stored one", async () => {
    window.localStorage.setItem(LAST_PROJECT_KEY, 'gamma');
    await open({ project: 'beta' });
    expect(byLabel('Project')).toHaveValue('beta');
  });

  test('the project of the last accepted save comes next', async () => {
    window.localStorage.setItem(LAST_PROJECT_KEY, 'beta');
    await open();
    expect(byLabel('Project')).toHaveValue('beta');
  });

  test('a stored project, or an addressed one, that no longer exists gives the first project', async () => {
    window.localStorage.setItem(LAST_PROJECT_KEY, 'retired');
    await open({ project: 'gone' });
    expect(byLabel('Project')).toHaveValue('alpha');
  });

  test('an accepted save stores its project', async () => {
    const { user, opened } = await open();
    await user.selectOptions(byLabel('Project'), 'beta');
    await fillStory(user);
    await user.click(save());
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(window.localStorage.getItem(LAST_PROJECT_KEY)).toBe('beta');
  });

  test('a refused save stores nothing', async () => {
    const { user } = await open({ answer: () => ({ status: 409, body: { error: 'ASSIGNMENT_REJECTED', message: 'No.' } }) });
    await user.selectOptions(byLabel('Project'), 'beta');
    await fillStory(user);
    await user.click(save());
    await screen.findByRole('alert');
    expect(window.localStorage.getItem(LAST_PROJECT_KEY)).toBeNull();
  });

  test('storage that throws stops neither the form nor the save', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    const { user, opened } = await open();
    expect(byLabel('Project')).toHaveValue('alpha');
    await fillStory(user);
    await user.click(save());
    await waitFor(() => expect(opened).toHaveLength(1));
  });
});

describe('REQ-06: all five story fields at every status', () => {
  test("Save is disabled for a proposed story with one blank field, names it, and is enabled when it holds None", async () => {
    const { user } = await open();
    expect(byLabel('Status')).toHaveValue('proposed');
    await user.type(byLabel('Name'), 'Orders survive a restart');
    for (const label of STORY_LABELS.filter((l) => l !== 'Edge Cases')) await user.type(byLabel(label), 'Text');
    expect(save()).toBeDisabled();
    const missing = document.querySelector('[data-field="missing"]');
    expect(missing).toHaveTextContent(`Still blank: Edge Cases. ${NONE_TEXT}`);
    expect(save()).toHaveAccessibleDescription(`Still blank: Edge Cases. ${NONE_TEXT}`);
    await user.type(byLabel('Edge Cases'), 'None');
    expect(save()).toBeEnabled();
    expect(document.querySelector('[data-field="missing"]')).toBeNull();
  });

  test('a field of spaces is blank, and a blank name is named too', async () => {
    const { user } = await open();
    await fillStory(user, ' ', 'None');
    await user.clear(byLabel('Behavior'));
    await user.type(byLabel('Behavior'), '   ');
    expect(save()).toBeDisabled();
    expect(document.querySelector('[data-field="missing"]')).toHaveTextContent('Still blank: Name, Behavior.');
  });

  test('a task needs only its name', async () => {
    const { user } = await open();
    await user.selectOptions(byLabel('Type'), 'task');
    expect(save()).toBeDisabled();
    expect(document.querySelector('[data-field="missing"]')).toHaveTextContent('Still blank: Name.');
    await user.type(byLabel('Name'), 'Rename the module');
    expect(save()).toBeEnabled();
  });
});

describe('REQ-07: after the save', () => {
  test("an accepted save opens the item's project's task view with the new item in the modal", async () => {
    const { user, sent, opened } = await open({ project: 'beta' });
    await fillStory(user);
    await user.click(save());
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toEqual({ view: 'tasks', project: 'beta', mine: false, item: sent[0].id });
  });

  test("a refusal shows Core's message and keeps every field", async () => {
    const { user, opened } = await open({ answer: () => ({ status: 409, body: { error: 'ASSIGNMENT_REJECTED', message: 'coder is not enabled for alpha.' } }) });
    await fillStory(user, 'Orders survive a restart', 'Text');
    await user.selectOptions(byLabel('Agent'), 'coder');
    await user.selectOptions(byLabel('Status'), 'ready');
    await user.type(byLabel('Files it will change'), 'a.py');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('coder is not enabled for alpha.');
    expect(opened).toHaveLength(0);
    expect(byLabel('Project')).toHaveValue('alpha');
    expect(byLabel('Name')).toHaveValue('Orders survive a restart');
    for (const label of STORY_LABELS) expect(byLabel(label)).toHaveValue('Text');
    expect(byLabel('Agent')).toHaveValue('coder');
    expect(byLabel('Status')).toHaveValue('ready');
    expect(byLabel('Files it will change')).toHaveValue('a.py');
    expect(save()).toBeEnabled();
  });

  test("a refusal that has no message shows the form's own words, not Core's bare code", async () => {
    const { user } = await open({ answer: () => ({ status: 404, body: { error: 'Not found.' } }) });
    await fillStory(user);
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('Core refused to save the work item (status 404).');
  });

  test('after a lost answer, a second Save sends the same request with the same id', async () => {
    let calls = 0;
    const { user, sent, opened } = await open({
      answer: (req) => {
        calls += 1;
        if (calls === 1) throw new TypeError('Failed to fetch');
        return { ...created(req), status: 200 };
      },
    });
    await fillStory(user);
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(LOST);
    expect(byLabel('Name')).toHaveValue('Orders survive a restart');
    await user.click(save());
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  test.each([
    ['a refusal', (): Answer => ({ status: 409, body: { error: 'ASSIGNMENT_REJECTED', message: 'coder is not enabled for alpha.' } })],
    ['a lost answer', (): Answer => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on Save again, although a browser takes it from a disabled button', async (_, answer) => {
    const { user } = await open({
      answer: () => {
        // jsdom leaves the focus on a disabled button; a browser does not.
        (document.activeElement as HTMLElement).blur();
        return answer();
      },
    });
    await fillStory(user);
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toHaveFocus());
  });

  test('a person who moved to another control while the request ran keeps the focus there', async () => {
    const { user } = await open({
      answer: () => {
        byLabel('Name').focus();
        return { status: 409, body: { error: 'ASSIGNMENT_REJECTED', message: 'coder is not enabled for alpha.' } };
      },
    });
    await fillStory(user);
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toBeEnabled());
    expect(byLabel('Name')).toHaveFocus();
  });

  test('two fast clicks send one request, and Save is disabled while it runs', async () => {
    let release: (a: Answer) => void = () => undefined;
    const { user, sent, opened } = await open({ answer: () => new Promise<Answer>((resolve) => (release = resolve)) });
    await fillStory(user);
    await user.dblClick(save());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(save()).toBeDisabled();
    await user.click(save());
    expect(sent).toHaveLength(1);
    release({ status: 201, body: { id: sent[0].id, project: 'alpha' } });
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(sent).toHaveLength(1);
  });

  test("ID_IN_USE after a lost answer shows Core's message and a link that opens the item with that id", async () => {
    let calls = 0;
    const { user, sent, opened } = await open({
      answer: () => {
        calls += 1;
        if (calls === 1) throw new TypeError('Failed to fetch');
        return { status: 409, body: { error: 'ID_IN_USE', message: 'This id already belongs to a different work item.' } };
      },
    });
    await fillStory(user);
    await user.click(save());
    await screen.findByText(LOST);
    // The person edits the name, so the request is no longer a repeat.
    await user.type(byLabel('Name'), ' again');
    await user.click(save());
    const alert = await screen.findByText(/This id already belongs to a different work item\./);
    const link = within(alert).getByRole('link', { name: 'Open the work item with this id' });
    expect(link).toHaveAttribute('href', `#/tasks?project=alpha&item=${sent[0].id}`);
    expect(byLabel('Name')).toHaveValue('Orders survive a restart again');
    await user.click(link);
    expect(opened).toEqual([{ view: 'tasks', project: 'alpha', mine: false, item: sent[0].id }]);
    expect(sent[1].id).toBe(sent[0].id);
  });

  test('ID_IN_USE without a lost answer shows the message and no link', async () => {
    const { user } = await open({ answer: () => ({ status: 409, body: { error: 'ID_IN_USE', message: 'This id already belongs to a different work item.' } }) });
    await fillStory(user);
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('This id already belongs to a different work item.');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('the read of what the form offers', () => {
  test("a refused read shows the form's own words when Core sends no message", async () => {
    const api = mockApi();
    api.on((req) => (req.path === '/api/work-items/new' ? { status: 404, body: { error: 'Not found.' } } : undefined));
    render(<NewWorkItemView go={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Core refused to read what the form offers (status 404).');
  });

  test("a coded refusal shows Core's message", async () => {
    const api = mockApi();
    api.on((req) =>
      req.path === '/api/work-items/new' ? { status: 403, body: { error: 'MAY_NOT_CREATE', message: 'Creating a work item needs the permission workitems.add_workitem.' } } : undefined,
    );
    render(<NewWorkItemView go={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Creating a work item needs the permission workitems.add_workitem.');
  });

  test('no project says so and shows no form', async () => {
    const api = mockApi();
    api.on((req) => (req.path === '/api/work-items/new' ? { status: 200, body: { types: ['story', 'task'], projects: [] } } : undefined));
    render(<NewWorkItemView go={() => undefined} />);
    expect(await screen.findByText('There is no project to create a work item in.')).toBeInTheDocument();
    expect(screen.queryByRole('form')).toBeNull();
  });
});

describe('Features View REQ-03: the field "Feature"', () => {
  // alpha has the seeded features; beta has one feature of its own; any other project answers 404.
  const BETA: Features = {
    ...SEEDED_FEATURES,
    project: 'beta',
    prds: [{ id: 'prd-beta', name: 'beta/PRD.md', title: 'Beta Plans' }],
    features: [{ ...SEEDED_FEATURES.features[0], key: 'beta-1', name: 'Beta Feature', document: { id: 'doc-beta-1', name: 'beta/features/one.md' }, prd: 'prd-beta' }],
  };
  const features = (project: string | undefined) => (project === 'alpha' ? SEEDED_FEATURES : project === 'beta' ? BETA : undefined);
  const groupsOf = () => [...byLabel('Feature').querySelectorAll('optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)]);
  const reads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.split('?')[0] === '/api/features').map((r) => r.path);

  test('a story shows the field with "No feature" first and chosen; a task and a bug show no field', async () => {
    const { user } = await open({ features });
    expect(byLabel('Feature')).toHaveValue('');
    expect(optionsOf('Feature')[0]).toBe('No feature');
    await user.selectOptions(byLabel('Type'), 'task');
    expect(screen.queryByLabelText('Feature')).toBeNull();
    await user.selectOptions(byLabel('Type'), 'bug');
    expect(screen.queryByLabelText('Feature')).toBeNull();
  });

  test("the choices are the project's features with a document and not replaced, grouped by PRD, under their names in the view", async () => {
    const { api } = await open({ features });
    await waitFor(() => expect(groupsOf().length).toBe(3));
    expect(groupsOf()).toEqual([
      ['Core Platform', ['Delivered Document', 'Document In Progress', 'Audited Document']],
      ['Work in the UI', ['All Stories Done', 'One Story Done', 'Features View', 'One Story Started', 'Nothing Started', 'No Status']],
      ['No PRD', ['Without A PRD']],
    ]);
    expect(optionsOf('Feature')).not.toContain('Planned Row');
    expect(optionsOf('Feature')).not.toContain('Replaced Plan');
    expect(reads(api)).toEqual(['/api/features?project=alpha']);
  });

  test('a chosen feature is sent as the key feature; "No feature" sends no key', async () => {
    const { user, sent } = await open({ features });
    await waitFor(() => expect(groupsOf().length).toBe(3));
    await fillStory(user);
    await user.click(save());
    expect(sent[0]).not.toHaveProperty('feature');
    await user.selectOptions(byLabel('Feature'), 'Features View');
    expect(byLabel('Feature')).toHaveValue('doc-row-3');
    await user.click(save());
    expect(sent[1]).toMatchObject({ type: 'story', feature: 'doc-row-3' });
  });

  test('a story changed to a task sends no feature', async () => {
    const { user, sent } = await open({ features });
    await waitFor(() => expect(groupsOf().length).toBe(3));
    await user.selectOptions(byLabel('Feature'), 'Features View');
    await user.selectOptions(byLabel('Type'), 'task');
    await user.type(byLabel('Name'), 'A task');
    await user.click(save());
    expect(sent[0]).not.toHaveProperty('feature');
  });

  test('a change of project clears the chosen feature and reads the choices again', async () => {
    const { api, user } = await open({ features });
    await waitFor(() => expect(groupsOf().length).toBe(3));
    await user.selectOptions(byLabel('Feature'), 'Features View');
    await user.selectOptions(byLabel('Project'), 'beta');
    expect(byLabel('Feature')).toHaveValue('');
    await waitFor(() => expect(groupsOf()).toEqual([['Beta Plans', ['Beta Feature']]]));
    expect(reads(api)).toEqual(['/api/features?project=alpha', '/api/features?project=beta']);
    // Back to alpha: the feature chosen there is not chosen again.
    await user.selectOptions(byLabel('Project'), 'alpha');
    await waitFor(() => expect(groupsOf().length).toBe(3));
    expect(byLabel('Feature')).toHaveValue('');
  });

  test('an answer for an earlier project does not fill the choices of the present one', async () => {
    let release: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (release = resolve));
    const { api, user } = await open({ features });
    // alpha's read is held back until after the change to beta, then answers.
    api.on(async (req) => {
      if (req.path !== '/api/features?project=alpha') return undefined;
      await late;
      return { status: 200, body: SEEDED_FEATURES };
    });
    // The form read alpha before the override; a change away and back reads alpha again, and that read is held back.
    await user.selectOptions(byLabel('Project'), 'beta');
    await user.selectOptions(byLabel('Project'), 'alpha');
    await user.selectOptions(byLabel('Project'), 'beta');
    await waitFor(() => expect(groupsOf()).toEqual([['Beta Plans', ['Beta Feature']]]));
    expect(reads(api).filter((r) => r.endsWith('=alpha'))).toHaveLength(2);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(groupsOf()).toEqual([['Beta Plans', ['Beta Feature']]]);
    expect(optionsOf('Feature')).not.toContain('Features View');
  });

  test('a failed read, or a 404 for a project without a library repository, offers only "No feature", says so, and the story can be saved', async () => {
    const { user, sent } = await open({ features: () => undefined });
    expect(await screen.findByText(FEATURES_UNREAD_TEXT)).toBeInTheDocument();
    expect(optionsOf('Feature')).toEqual(['No feature']);
    expect(byLabel('Feature')).toHaveAccessibleDescription(FEATURES_UNREAD_TEXT);
    await fillStory(user);
    expect(save()).toBeEnabled();
    await user.click(save());
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('feature');
  });
});

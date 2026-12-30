import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { readWorkItem, type WorkItem, type WorkItemDetail, type WorkItemLink } from '../platform/workItems';
import { mockApi, type Recorded } from '../testing/mockApi';
import { FILES_LABEL, SERVICES_LABEL } from '../platform/newWorkItem';
import { EDITOR_NAMES } from './ItemEditor';
import { ADD_LOST_TEXT, ADD_LOST_UNREAD_TEXT, GONE_TEXT, GONE_UNREAD_TEXT, ItemRecord, NONE_DECLARED, NOT_FILLED_IN, REMOVE_LOST_TEXT, REMOVE_LOST_UNREAD_TEXT } from './ItemRecord';

/** Act on a Work Item REQ-08 (the record and the link controls) and REQ-09 for the links, with canned answers in the shapes of Core's. */

const ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const BLOCKER = '1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8';
const WAITER = '2c3d4e5f-6071-4b82-9ca3-b4c5d6e7f809';
const RELATED = '3d4e5f60-7182-4c93-adb4-c5d6e7f8091a';
const RECORD = '4e5f6071-8293-4da4-bec5-d6e7f8091a2b';
const OTHER = '5f607182-93a4-4eb5-8fd6-e7f8091a2b3c';

const link = (id: string, linkType: string, direction: 'from' | 'to', other: string, name: string, status = 'ready'): WorkItemLink => ({
  id,
  linkType,
  direction,
  item: { id: other, display_name: name, status },
});

const LINKS = [
  link('l1', 'blocks', 'to', BLOCKER, 'Pick the database', 'in-progress'),
  link('l2', 'blocks', 'from', WAITER, 'Ship the orders page', 'waiting-on-dependency'),
  link('l3', 'relates-to', 'from', RELATED, 'Review the PRD: orders'),
  link('l4', 'records', 'to', RECORD, 'Decision 4: Which queue?', 'done'),
];

const item = (patch: Partial<WorkItemDetail> = {}): WorkItemDetail => ({
  id: ID,
  project: 'alpha',
  type: 'story',
  display_name: 'Orders survive a restart',
  status: 'proposed',
  assignee_agent_id: null,
  assignee_user: null,
  priority: 0,
  parked: null,
  description: null,
  comments: [],
  decision: null,
  commentable: true,
  prdReview: null,
  updated_at: '2026-12-21T09:30:00.654321+00:00',
  storyDetail: {
    work_item_id: ID,
    behavior: 'An order placed before a restart\nis there after it.',
    acceptance_criteria: 'Restart with one open order; it is listed.',
    constraints: 'One host.',
    edge_cases: '  ',
    out_of_scope: 'Replication.',
    value_hypothesis: '',
    test_measurement: 'No order lost in a week.',
  },
  links: LINKS,
  history: [
    { id: 'h1', work_item_id: ID, field: 'status', old_value: null, new_value: 'proposed', actor: 'alice', occurred_at: '2026-12-20T09:00:00.000001+00:00' },
    { id: 'h2', work_item_id: ID, field: 'work_item_link', old_value: null, new_value: `blocks:${BLOCKER}`, actor: null, occurred_at: '2026-12-21T09:00:00.000001+00:00' },
  ],
  choices: { statuses: ['proposed', 'ready', 'cancelled'], agents: ['coder'], people: ['alice'], linkTypes: ['blocks', 'relates-to'] },
  ...patch,
});

const listed = (id: string, display_name: string, status = 'ready'): WorkItem => ({ id, project: 'alpha', type: 'task', display_name, status, assignee_agent_id: null, assignee_user: null, priority: 0 });
/** The project's items: the item itself, in capitals as another read could give its id, and three others. */
const PROJECT = [listed(ID.toUpperCase(), 'Orders survive a restart', 'proposed'), listed(OTHER, 'Orders page loads fast'), listed(BLOCKER, 'Pick the database', 'in-progress'), listed(WAITER, 'Write the runbook')];

type Answer = { status: number; body?: unknown };

/**
 * The record over a stand-in for Core: `read` is what `GET /api/work-items/<id>` gives, `links` answers each link write. The
 * harness holds the item as the modal does, takes Core's answer, and reads the item again when asked.
 */
function setup(first: WorkItemDetail, links: (req: Recorded) => Answer | Promise<Answer> = () => ({ status: 200, body: first })) {
  const api = mockApi();
  // `readFails` makes the read again fail, as a read whose answer is lost or refused.
  const core = { read: first, readFails: false };
  api.on((req) => {
    if (req.path === `/api/work-items/${ID}` && req.method === 'GET') return core.readFails ? { status: 500, body: { error: 'database unavailable' } } : { status: 200, body: core.read };
    if (req.path.startsWith(`/api/work-items/${ID}/links`)) return links(req);
    if (req.path.split('?')[0] === '/api/work-items') return { status: 200, body: PROJECT };
    return undefined;
  });
  const answers: WorkItemDetail[] = [];
  function Harness() {
    const [shown, setShown] = useState(first);
    return (
      <>
        <ItemRecord
          item={shown}
          onChanged={(i) => {
            answers.push(i);
            setShown(i);
          }}
          onReread={async () => setShown(await readWorkItem(ID))}
        />
        {/* A read of the item that the record did not ask for, as the modal's own reads after another panel's write. */}
        <button type="button" onClick={() => void readWorkItem(ID).then(setShown)}>
          Read the item
        </button>
      </>
    );
  }
  const user = userEvent.setup();
  render(<Harness />);
  const writes = () => api.requests.filter((r) => r.path.startsWith(`/api/work-items/${ID}/links`));
  const sent = () => writes().map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  const reads = () => api.requests.filter((r) => r.path === `/api/work-items/${ID}` && r.method === 'GET');
  const listReads = () => api.requests.filter((r) => r.path.split('?')[0] === '/api/work-items');
  return { api, core, user, answers, writes, sent, reads, listReads };
}

const linksRegion = () => screen.getByRole('region', { name: 'Links' });
const rowOf = (id: string) => document.querySelector(`[data-link="${id}"]`) as HTMLElement;
const addForm = () => screen.getByRole('form', { name: 'Add a link' });

/** Opens the add control, waits for the project's items, and chooses a kind and an item by a part of its name. */
async function chooseLink(user: ReturnType<typeof userEvent.setup>, kind: string, part: string, name: string) {
  await user.click(screen.getByRole('button', { name: 'Add a link' }));
  await within(addForm()).findByRole('radiogroup', { name: 'Other item' });
  await user.selectOptions(within(addForm()).getByRole('combobox', { name: 'Link' }), kind);
  await user.type(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' }), part);
  await user.click(within(addForm()).getByRole('radio', { name: new RegExp(name) }));
}

describe('the record', () => {
  it('shows the story fields under their names: an empty required field reads "Not filled in", an empty optional field is left out', () => {
    setup(item());
    const story = screen.getByRole('region', { name: 'Story' });
    const fields = [...story.querySelectorAll('[data-story-field]')].map((f) => f.getAttribute('data-story-field'));
    expect(fields).toEqual(['behavior', 'acceptance_criteria', 'constraints', 'edge_cases', 'out_of_scope', 'test_measurement']);
    expect(story.querySelector('[data-story-field="behavior"]')).toHaveTextContent('Behavior');
    expect(story.querySelector('[data-story-field="behavior"] dd')!.textContent).toBe('An order placed before a restart\nis there after it.');
    expect(story.querySelector('[data-story-field="edge_cases"] dd')).toHaveTextContent(NOT_FILLED_IN);
    expect(story.querySelector('[data-story-field="test_measurement"]')).toHaveTextContent('Test measurement');
    expect(story).not.toHaveTextContent('Value hypothesis');
  });

  it('shows every required field as "Not filled in" for a story written without its fields', () => {
    setup(item({ storyDetail: null }));
    const story = screen.getByRole('region', { name: 'Story' });
    expect(within(story).getAllByText(NOT_FILLED_IN)).toHaveLength(5);
  });

  it('shows no story section for an item that is not a story', () => {
    setup(item({ type: 'task', storyDetail: null }));
    expect(screen.queryByRole('region', { name: 'Story' })).toBeNull();
    expect(linksRegion()).toBeInTheDocument();
  });

  it('shows the links in words with the other item\'s name and status, each name opening that item, and Remove only on the types a person may remove', () => {
    setup(item());
    expect([...linksRegion().querySelectorAll('[data-field="link-words"]')].map((w) => w.textContent)).toEqual(['Waits for', 'Blocks', 'Related to', 'records']);
    const waits = rowOf('l1');
    expect(within(waits).getByRole('link', { name: 'Pick the database' })).toHaveAttribute('href', expect.stringContaining(`item=${BLOCKER}`));
    expect(waits).toHaveTextContent('(in-progress)');
    expect(within(rowOf('l2')).getByRole('link', { name: 'Ship the orders page' })).toHaveAttribute('href', expect.stringContaining(`item=${WAITER}`));
    for (const id of ['l1', 'l2', 'l3']) expect(within(rowOf(id)).getByRole('button', { name: /^Remove the link/ })).toBeInTheDocument();
    expect(within(rowOf('l4')).queryByRole('button')).toBeNull();
  });

  it('says so when the item has no links', () => {
    setup(item({ links: [] }));
    expect(within(linksRegion()).getByText('No links.')).toBeInTheDocument();
  });

  it('shows the history newest first, in a section that starts closed', async () => {
    const { user } = setup(item());
    const history = screen.getByRole('group', { name: 'History' });
    expect(history).not.toHaveAttribute('open');
    expect(history.querySelector('summary')).toHaveTextContent('History (2)');
    await user.click(history.querySelector('summary')!);
    expect(history).toHaveAttribute('open');
    const rows = [...history.querySelectorAll('[data-history]')];
    expect(rows.map((r) => r.getAttribute('data-history'))).toEqual(['h2', 'h1']);
    expect(rows[0]).toHaveTextContent(`unknown: work_item_link (none) → blocks:${BLOCKER}`);
    expect(rows[1]).toHaveTextContent('alice: status (none) → proposed');
  });

  it('shows the record but no link control for an item without choices', () => {
    setup(item({ choices: null }));
    expect(rowOf('l1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a link' })).toBeNull();
  });
});

describe('Complete and File a Work Item REQ-06: the declared lists and Edit', () => {
  const declared = () => screen.getByRole('region', { name: 'Files and services' });

  it('shows both declared lists, one entry on each line, for a story and for a task', () => {
    setup(item({ type: 'task', storyDetail: null, writes_files: ['services/orders/', 'docs/orders.md'], writes_services: ['orders'] }));
    const files = declared().querySelector('[data-declared="writes_files"]')!;
    expect(files.querySelector('dt')).toHaveTextContent(FILES_LABEL);
    expect([...files.querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['services/orders/', 'docs/orders.md']);
    const services = declared().querySelector('[data-declared="writes_services"]')!;
    expect(services.querySelector('dt')).toHaveTextContent(SERVICES_LABEL);
    expect([...services.querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['orders']);
  });

  it('shows a null list, an empty list and a missing list as empty', () => {
    setup(item({ writes_files: null, writes_services: [] }));
    expect(within(declared()).getAllByText(NONE_DECLARED)).toHaveLength(2);
    cleanup();
    const { writes_files: _f, writes_services: _s, ...older } = item();
    setup(older as WorkItemDetail);
    expect(within(declared()).getAllByText(NONE_DECLARED)).toHaveLength(2);
  });

  it('shows Edit on the story fields of a story and on the declared lists of every item', () => {
    setup(item());
    expect(screen.getByRole('button', { name: EDITOR_NAMES.story })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: EDITOR_NAMES.lists })).toBeInTheDocument();
    cleanup();
    setup(item({ type: 'task', storyDetail: null, status: 'in-progress' }));
    expect(screen.queryByRole('button', { name: EDITOR_NAMES.story })).toBeNull();
    expect(screen.getByRole('button', { name: EDITOR_NAMES.lists })).toBeInTheDocument();
  });

  it.each(['done', 'cancelled'])('shows no Edit for a %s item, and still shows its record', (status) => {
    setup(item({ status, writes_files: ['services/orders/'] }));
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.getByRole('region', { name: 'Story' })).toBeInTheDocument();
    expect(declared()).toHaveTextContent('services/orders/');
  });

  it('reports an accepted save through onSaved, not through onChanged', async () => {
    const api = mockApi();
    const answer = item({ updated_at: '2026-12-27T10:00:00.000001+00:00', writes_services: ['orders'] });
    api.on((req) => (req.path === `/api/work-items/${ID}/change` ? { status: 200, body: answer } : undefined));
    const changed: WorkItemDetail[] = [];
    const saved: WorkItemDetail[] = [];
    const user = userEvent.setup();
    render(<ItemRecord item={item()} onChanged={(i) => changed.push(i)} onSaved={(i) => saved.push(i)} onReread={() => true} />);
    await user.click(screen.getByRole('button', { name: EDITOR_NAMES.lists }));
    const form = screen.getByRole('form', { name: EDITOR_NAMES.lists });
    await user.type(within(form).getByRole('textbox', { name: SERVICES_LABEL }), 'orders');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toEqual([answer]));
    expect(changed).toEqual([]);
  });
});

describe('adding a link', () => {
  it("reads the project's items when the person opens the control, not before, and never offers the item itself", async () => {
    const { user, listReads } = setup(item());
    expect(listReads()).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Add a link' }));
    const group = await within(addForm()).findByRole('radiogroup', { name: 'Other item' });
    expect(listReads()).toHaveLength(1);
    expect(listReads()[0].path).toBe('/api/work-items?project=alpha');
    expect(within(group).getAllByRole('radio').map((r) => r.closest('label')!.textContent)).toEqual(['Orders page loads fast(ready)', 'Pick the database(in-progress)', 'Write the runbook(ready)']);
    expect(within(addForm()).getByRole('combobox', { name: 'Link' }).querySelectorAll('option')).toHaveLength(3);
    expect([...within(addForm()).getByRole('combobox', { name: 'Link' }).querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Waits for', 'Blocks', 'Related to']);
  });

  it('finds the other item by a part of its name, in any case', async () => {
    const { user } = setup(item());
    await user.click(screen.getByRole('button', { name: 'Add a link' }));
    await within(addForm()).findByRole('radiogroup', { name: 'Other item' });
    await user.type(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' }), 'ORDERS');
    expect(within(addForm()).getAllByRole('radio')).toHaveLength(1);
    expect(within(addForm()).getByRole('radio', { name: /Orders page loads fast/ })).toBeInTheDocument();
    await user.clear(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' }));
    await user.type(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' }), 'nothing like it');
    expect(within(addForm()).getByText('No item of this project matches.')).toBeInTheDocument();
  });

  it.each([
    ['Waits for', { linkType: 'blocks', direction: 'to' }],
    ['Blocks', { linkType: 'blocks', direction: 'from' }],
    ['Related to', { linkType: 'relates-to', direction: 'from' }],
  ])('sends "%s" as exactly its type, this item\'s end and the other id, and shows Core\'s answer', async (kind, expected) => {
    const answer = item({ links: [...LINKS, link('l5', expected.linkType, expected.direction as 'from' | 'to', OTHER, 'Orders page loads fast')] });
    const { user, sent, answers } = setup(item(), () => ({ status: 200, body: answer }));
    await chooseLink(user, kind, 'page', 'Orders page loads fast');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(sent()).toEqual([{ ...expected, item: OTHER }]);
    expect(rowOf('l5')).toHaveTextContent(kind);
    expect(screen.queryByRole('form', { name: 'Add a link' })).toBeNull();
  });

  // Build audit F6: "Add link" never sends an item that the search hides.
  it('disables "Add link" while the search hides the picked item, and enables it again when the text shows the item', async () => {
    const { user, sent } = setup(item(), () => ({ status: 200, body: item() }));
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    const search = within(addForm()).getByRole('searchbox', { name: 'Find an item by name' });
    const addButton = within(addForm()).getByRole('button', { name: 'Add link' });
    expect(addButton).toBeEnabled();
    await user.clear(search);
    await user.type(search, 'database');
    expect(within(addForm()).queryByRole('radio', { name: /Write the runbook/ })).toBeNull();
    expect(addButton).toBeDisabled();
    await user.click(addButton);
    expect(sent()).toHaveLength(0);
    await user.clear(search);
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
    expect(addButton).toBeEnabled();
  });

  it('disables the control while its request runs', async () => {
    let release: (a: Answer) => void = () => undefined;
    const { user, sent } = setup(item(), () => new Promise<Answer>((resolve) => (release = resolve)));
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(within(addForm()).getByRole('button', { name: 'Add link' })).toBeDisabled();
    expect(within(addForm()).getByRole('combobox', { name: 'Link' })).toBeDisabled();
    expect(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' })).toBeDisabled();
    release({ status: 200, body: item() });
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a link' })).toBeNull());
  });

  it("shows Core's message beside the control on a refusal, and keeps every choice", async () => {
    const message = 'The other work item belongs to another project.';
    const { user, reads } = setup(item(), () => ({ status: 409, body: { error: 'VALIDATION_ERROR', message } }));
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(message);
    expect(within(addForm()).getByRole('combobox', { name: 'Link' })).toHaveDisplayValue('Blocks');
    expect(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' })).toHaveValue('runbook');
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
    expect(within(addForm()).getByRole('button', { name: 'Add link' })).toBeEnabled();
    expect(reads()).toHaveLength(0);
  });

  it('on a lost answer reads the item once more, says the link may or may not have been added, and keeps the choices', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.read = item({ links: [...LINKS, link('l5', 'blocks', 'from', WAITER, 'Write the runbook')] });
      throw new TypeError('Failed to fetch');
    });
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(ADD_LOST_TEXT);
    expect(reads()).toHaveLength(1);
    expect(rowOf('l5')).toBeInTheDocument();
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
  });

  // Build audit F8: the notice says whether the item was read again.
  it('on a lost answer whose read again fails, says the item could not be read again, and keeps the choices', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      throw new TypeError('Failed to fetch');
    });
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(ADD_LOST_UNREAD_TEXT);
    expect(within(addForm()).getByRole('alert')).not.toHaveTextContent('The item was read again');
    expect(reads()).toHaveLength(1);
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
  });

  // BF-103: after a 404 the words follow whether the read again succeeded.
  it('on a 404 whose read again fails, says the item could not be read again, and keeps the choices', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      return { status: 404, body: { error: 'no such work item' } };
    });
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(GONE_UNREAD_TEXT);
    expect(within(addForm()).getByRole('alert')).not.toHaveTextContent('The item was read again');
    expect(reads()).toHaveLength(1);
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
  });

  // BF-105: a newer read makes "could not be read again" untrue, so that notice goes; the choices stay.
  it('clears the notice that the item could not be read again when a newer read arrives, and keeps the choices', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      throw new TypeError('Failed to fetch');
    });
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(ADD_LOST_UNREAD_TEXT);
    core.readFails = false;
    core.read = item({ links: [...LINKS, link('l5', 'blocks', 'from', WAITER, 'Write the runbook')] });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(rowOf('l5')).toBeInTheDocument());
    expect(reads()).toHaveLength(2);
    expect(within(addForm()).queryByRole('alert')).toBeNull();
    expect(within(addForm()).getByRole('searchbox', { name: 'Find an item by name' })).toHaveValue('runbook');
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
  });

  it('keeps a refusal when the item is read again, and keeps the choices', async () => {
    const message = 'The other work item belongs to another project.';
    const { core, user, reads } = setup(item(), () => ({ status: 409, body: { error: 'VALIDATION_ERROR', message } }));
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    expect(await within(addForm()).findByRole('alert')).toHaveTextContent(message);
    core.read = item({ links: LINKS.filter((l) => l.id !== 'l3') });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(rowOf('l3')).toBeNull());
    expect(reads()).toHaveLength(1);
    expect(within(addForm()).getByRole('alert')).toHaveTextContent(message);
    expect(within(addForm()).getByRole('radio', { name: /Write the runbook/ })).toBeChecked();
  });
});

describe('removing a link', () => {
  it("sends the removal of that link and shows Core's answer", async () => {
    const { user, writes, answers } = setup(item(), () => ({ status: 200, body: item({ links: LINKS.filter((l) => l.id !== 'l1') }) }));
    await user.click(within(rowOf('l1')).getByRole('button', { name: 'Remove the link: Waits for Pick the database' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(writes().map((r) => [r.method, r.path])).toEqual([['DELETE', `/api/work-items/${ID}/links/l1`]]);
    expect(rowOf('l1')).toBeNull();
  });

  it('disables the Remove buttons while a removal runs', async () => {
    let release: (a: Answer) => void = () => undefined;
    const { user, writes } = setup(item(), () => new Promise<Answer>((resolve) => (release = resolve)));
    await user.click(within(rowOf('l3')).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    for (const id of ['l1', 'l2', 'l3']) expect(within(rowOf(id)).getByRole('button', { name: /^Remove/ })).toBeDisabled();
    release({ status: 200, body: item() });
    await waitFor(() => expect(within(rowOf('l1')).getByRole('button', { name: /^Remove/ })).toBeEnabled());
  });

  it("shows Core's message on a refusal and keeps the link", async () => {
    const message = 'An open decision is changed through its card.';
    const { user, reads } = setup(item(), () => ({ status: 409, body: { error: 'OPEN_DECISION', message } }));
    await user.click(within(rowOf('l2')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(message);
    expect(rowOf('l2')).toBeInTheDocument();
    expect(reads()).toHaveLength(0);
  });

  it('shows its own text for a 404, which carries no sentence, and reads the item again', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.read = item({ links: LINKS.filter((l) => l.id !== 'l2') });
      return { status: 404, body: { error: 'no such work item link' } };
    });
    await user.click(within(rowOf('l2')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(GONE_TEXT);
    expect(GONE_TEXT).toBe('This link or work item is no longer there. The item was read again.');
    await waitFor(() => expect(reads()).toHaveLength(1));
    await waitFor(() => expect(rowOf('l2')).toBeNull());
  });

  it('on a lost answer reads the item once more and says the link may or may not have been removed', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.read = item({ links: LINKS.filter((l) => l.id !== 'l1') });
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(rowOf('l1')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(REMOVE_LOST_TEXT);
    expect(reads()).toHaveLength(1);
    expect(rowOf('l1')).toBeNull();
  });

  it('on a lost answer whose read again fails, says the link may or may not have been removed and the item could not be read again', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(rowOf('l1')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(REMOVE_LOST_UNREAD_TEXT);
    expect(within(linksRegion()).getByRole('alert')).not.toHaveTextContent('The item was read again');
    expect(reads()).toHaveLength(1);
    expect(rowOf('l1')).toBeInTheDocument();
  });

  // BF-103: after a 404 the words follow whether the read again succeeded.
  it('on a 404 whose read again fails, says the link is gone and the item could not be read again', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      return { status: 404, body: { error: 'no such work item link' } };
    });
    await user.click(within(rowOf('l2')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(GONE_UNREAD_TEXT);
    expect(within(linksRegion()).getByRole('alert')).not.toHaveTextContent('The item was read again');
    expect(reads()).toHaveLength(1);
  });

  // BF-105: a newer read makes "could not be read again" untrue, so that notice goes.
  it('clears the notice that the item could not be read again when a newer read arrives', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.readFails = true;
      throw new TypeError('Failed to fetch');
    });
    await user.click(within(rowOf('l1')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(REMOVE_LOST_UNREAD_TEXT);
    core.readFails = false;
    core.read = item({ links: LINKS.filter((l) => l.id !== 'l1') });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(rowOf('l1')).toBeNull());
    expect(reads()).toHaveLength(2);
    expect(within(linksRegion()).queryByRole('alert')).toBeNull();
  });

  it('keeps a refusal when the item is read again', async () => {
    const message = 'An open decision is changed through its card.';
    const { core, user, reads } = setup(item(), () => ({ status: 409, body: { error: 'OPEN_DECISION', message } }));
    await user.click(within(rowOf('l2')).getByRole('button', { name: /^Remove/ }));
    expect(await within(linksRegion()).findByRole('alert')).toHaveTextContent(message);
    core.read = item({ links: LINKS.filter((l) => l.id !== 'l3') });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(rowOf('l3')).toBeNull());
    expect(reads()).toHaveLength(1);
    expect(within(linksRegion()).getByRole('alert')).toHaveTextContent(message);
  });
});

describe('the keyboard focus of "Add a link"', () => {
  const addButton = () => screen.getByRole('button', { name: 'Add a link' });

  it('gives the focus to the select "Link" when the control opens', async () => {
    const { user } = setup(item());
    await user.click(addButton());
    expect(within(addForm()).getByRole('combobox', { name: 'Link' })).toHaveFocus();
  });

  it('gives the focus back to "Add a link" after Cancel', async () => {
    const { user } = setup(item());
    await user.click(addButton());
    await user.click(within(addForm()).getByRole('button', { name: 'Cancel' }));
    expect(addButton()).toHaveFocus();
  });

  it('gives the focus back to "Add a link" after a successful add', async () => {
    const { user } = setup(item());
    await chooseLink(user, 'Blocks', 'fast', 'Orders page loads fast');
    await user.click(within(addForm()).getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(addButton()).toHaveFocus());
  });
});

// A browser takes the focus from a disabled control and gives it to the page's body; jsdom does not, so each test blurs the
// control itself while the request runs.
describe('the keyboard focus after a link write', () => {
  const blurred = (answer: () => Answer) => () => {
    (document.activeElement as HTMLElement).blur();
    return answer();
  };
  const refusal = (): Answer => ({ status: 409, body: { error: 'VALIDATION_ERROR', message: 'Core refused the link.' } });
  const lost = (): Answer => {
    throw new TypeError('Failed to fetch');
  };

  it.each([
    ['a refusal', refusal],
    ['a lost answer', lost],
  ])('after %s the focus is on "Add link" again', async (_, answer) => {
    const { user } = setup(item(), blurred(answer));
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    const send = within(addForm()).getByRole('button', { name: 'Add link' });
    await user.click(send);
    await within(addForm()).findByRole('alert');
    await waitFor(() => expect(send).toHaveFocus());
  });

  it.each([
    ['a refusal', refusal],
    ['a lost answer', lost],
  ])('after %s the focus is on the "Remove" button that was pressed', async (_, answer) => {
    const { user } = setup(item(), blurred(answer));
    const remove = within(rowOf('l2')).getByRole('button', { name: /^Remove/ });
    await user.click(remove);
    await within(linksRegion()).findByRole('alert');
    await waitFor(() => expect(remove).toHaveFocus());
  });

  it('a person who moved to another control while a link was added keeps the focus there', async () => {
    const other = () => screen.getByRole('button', { name: 'Read the item' });
    const { user } = setup(item(), () => {
      other().focus();
      return refusal();
    });
    await chooseLink(user, 'Blocks', 'runbook', 'Write the runbook');
    const send = within(addForm()).getByRole('button', { name: 'Add link' });
    await user.click(send);
    await within(addForm()).findByRole('alert');
    await waitFor(() => expect(send).toBeEnabled());
    expect(other()).toHaveFocus();
  });

  it('a person who moved to another control while a link was removed keeps the focus there', async () => {
    const other = () => screen.getByRole('button', { name: 'Read the item' });
    const { user } = setup(item(), () => {
      other().focus();
      return refusal();
    });
    const remove = within(rowOf('l2')).getByRole('button', { name: /^Remove/ });
    await user.click(remove);
    await within(linksRegion()).findByRole('alert');
    await waitFor(() => expect(remove).toBeEnabled());
    expect(other()).toHaveFocus();
  });
});

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { FILES_LABEL, FILES_TEXT, SERVICES_LABEL, SERVICES_TEXT } from '../platform/newWorkItem';
import { readWorkItem, type WorkItemDetail } from '../platform/workItems';
import { mockApi, type Recorded } from '../testing/mockApi';
import { AGENT_TEXT, EDIT_CHANGED_TEXT, EDIT_CHANGED_UNREAD_TEXT, EDIT_LOST_TEXT, EDIT_LOST_UNREAD_TEXT, EDITOR_NAMES, ItemEditor, PRESENT_TEXT, type EditorKind } from './ItemEditor';

/** Complete and File a Work Item REQ-06 and REQ-07 for the editor, with canned answers in the shapes of Core's. */

const ID = '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e';
const UPDATED = '2026-12-27T09:30:00.654321+00:00';
const NEWER = '2026-12-27T09:31:00.000001+00:00';

const item = (patch: Partial<WorkItemDetail> = {}): WorkItemDetail => ({
  id: ID,
  project: 'alpha',
  type: 'story',
  display_name: 'Orders survive a restart',
  status: 'in-review',
  assignee_agent_id: null,
  assignee_user: null,
  priority: 0,
  parked: null,
  description: null,
  comments: [],
  decision: null,
  commentable: true,
  prdReview: null,
  updated_at: UPDATED,
  storyDetail: {
    work_item_id: ID,
    behavior: 'An order placed before a restart is there after it.',
    acceptance_criteria: '',
    constraints: 'One host.',
    edge_cases: '',
    out_of_scope: 'Replication.',
    value_hypothesis: '',
    test_measurement: '',
  },
  writes_files: ['services/orders/'],
  writes_services: null,
  links: [],
  history: [],
  choices: { statuses: ['in-review', 'done'], agents: ['coder'], people: ['alice'], linkTypes: [] },
  ...patch,
});

type Answer = { status: number; body?: unknown };

/**
 * The editor over a stand-in for Core: `read` is what the item's read gives, `change` answers each save. The harness holds
 * the item as the modal does, takes Core's answer through `onSaved`, and reads the item again when asked.
 */
function setup(first: WorkItemDetail, kind: EditorKind = 'story', change: (req: Recorded) => Answer | Promise<Answer> = () => ({ status: 200, body: first }), editable = true) {
  const api = mockApi();
  // `readFails` makes the item's read fail, as when Core can not be reached for it.
  const core: { read: WorkItemDetail; readFails?: boolean } = { read: first };
  api.on((req) => {
    if (req.path === `/api/work-items/${ID}` && req.method === 'GET')
      return core.readFails ? { status: 500, body: { error: 'INTERNAL_ERROR' } } : { status: 200, body: core.read };
    if (req.path === `/api/work-items/${ID}/change`) return change(req);
    return undefined;
  });
  const saved: WorkItemDetail[] = [];
  function Harness() {
    const [shown, setShown] = useState(first);
    return (
      <>
        <ItemEditor
          kind={kind}
          item={shown}
          editable={editable && shown.status !== 'done'}
          onSaved={(i) => {
            saved.push(i);
            setShown(i);
          }}
          onReread={async () => setShown(await readWorkItem(ID))}
        >
          <p>The record</p>
        </ItemEditor>
        {/* A newer item that the editor did not ask for, as after a save of the status control. */}
        <button type="button" onClick={() => void readWorkItem(ID).then(setShown)}>
          Read the item
        </button>
      </>
    );
  }
  const user = userEvent.setup();
  render(<Harness />);
  const writes = () => api.requests.filter((r) => r.path === `/api/work-items/${ID}/change`);
  const sent = () => writes().map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  return { api, core, user, saved, sent };
}

const form = (kind: EditorKind = 'story') => screen.getByRole('form', { name: EDITOR_NAMES[kind] });
const area = (label: string, kind: EditorKind = 'story') => within(form(kind)).getByRole('textbox', { name: label }) as HTMLTextAreaElement;
const saveButton = (kind: EditorKind = 'story') => within(form(kind)).getByRole('button', { name: 'Save' });

async function open(user: ReturnType<typeof userEvent.setup>, kind: EditorKind = 'story') {
  await user.click(screen.getByRole('button', { name: EDITOR_NAMES[kind] }));
}

describe('REQ-06: the editor', () => {
  it('shows the record and Edit; Edit opens the present values in text areas with the form labels', async () => {
    const { user } = setup(item());
    expect(screen.getByText('The record')).toBeInTheDocument();
    await open(user);
    expect(screen.queryByText('The record')).toBeNull();
    expect(area('Behavior').value).toBe('An order placed before a restart is there after it.');
    expect(area('Acceptance Criteria').value).toBe('');
    expect(area('Out of Scope').value).toBe('Replication.');
    expect(within(form()).queryByRole('textbox', { name: /Value hypothesis/i })).toBeNull();
    expect(within(form()).queryByRole('textbox', { name: /Test measurement/i })).toBeNull();
  });

  it('shows the declared lists one entry on each line with the form labels and hints, a null list empty', async () => {
    const { user } = setup(item(), 'lists');
    await open(user, 'lists');
    expect(area(FILES_LABEL, 'lists').value).toBe('services/orders/');
    expect(area(SERVICES_LABEL, 'lists').value).toBe('');
    expect(form('lists')).toHaveTextContent(FILES_TEXT);
    expect(form('lists')).toHaveTextContent(SERVICES_TEXT);
  });

  it('shows no Edit when it may not edit', () => {
    setup(item({ status: 'done' }), 'story', undefined, false);
    expect(screen.getByText('The record')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: EDITOR_NAMES.story })).toBeNull();
  });

  it('keeps Save disabled until a field differs, and Cancel drops the text and sends nothing', async () => {
    const { user, sent } = setup(item());
    await open(user);
    expect(saveButton()).toBeDisabled();
    await user.type(area('Constraints'), ' Two disks.');
    expect(saveButton()).toBeEnabled();
    await user.clear(area('Constraints'));
    await user.type(area('Constraints'), 'One host.');
    expect(saveButton()).toBeDisabled();
    await user.type(area('Constraints'), '!');
    await user.click(within(form()).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('The record')).toBeInTheDocument();
    await open(user);
    expect(area('Constraints').value).toBe('One host.');
    expect(sent()).toEqual([]);
  });

  it('sends only the changed story field and updatedAt, and reports the accepted save through onSaved', async () => {
    const answer = item({ updated_at: NEWER, storyDetail: { ...item().storyDetail!, acceptance_criteria: 'Restart with one open order; it is listed.' } });
    const { user, sent, saved } = setup(item(), 'story', () => ({ status: 200, body: answer }));
    await open(user);
    await user.type(area('Acceptance Criteria'), 'Restart with one open order; it is listed.');
    await user.click(saveButton());
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(sent()).toEqual([{ updatedAt: UPDATED, story: { acceptanceCriteria: 'Restart with one open order; it is listed.' } }]);
    expect(saved[0]).toEqual(answer);
    expect(screen.getByText('The record')).toBeInTheDocument();
  });

  it('sends a changed list as its entries, trimmed and without blank lines, and an emptied list as an empty one', async () => {
    const { user, sent } = setup(item(), 'lists');
    await open(user, 'lists');
    await user.clear(area(FILES_LABEL, 'lists'));
    await user.click(saveButton('lists'));
    await open(user, 'lists');
    await user.type(area(SERVICES_LABEL, 'lists'), '  orders {enter}{enter}core  ');
    await user.click(saveButton('lists'));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()).toEqual([
      { updatedAt: UPDATED, writesFiles: [] },
      { updatedAt: UPDATED, writesServices: ['orders', 'core'] },
    ]);
  });

  it('sends nothing for a list whose text differs only in spaces and blank lines', async () => {
    const { user } = setup(item(), 'lists');
    await open(user, 'lists');
    await user.type(area(FILES_LABEL, 'lists'), '  {enter}');
    expect(saveButton('lists')).toBeDisabled();
  });

  it('shows the sentence at in-progress and at assigned with an agent, and not at proposed or without an agent', async () => {
    for (const [status, agent, shown] of [
      ['in-progress', 'coder', true],
      ['assigned', 'coder', true],
      ['proposed', 'coder', false],
      ['in-progress', null, false],
    ] as const) {
      const { user } = setup(item({ status, assignee_agent_id: agent }));
      await open(user);
      if (shown) expect(within(form()).getByText(AGENT_TEXT)).toBeInTheDocument();
      else expect(within(form()).queryByText(AGENT_TEXT)).toBeNull();
      cleanup();
    }
  });
});

describe('REQ-07: a refusal keeps what the person typed', () => {
  it.each([
    ['403', { status: 403, body: { error: 'MAY_NOT_CHANGE', message: 'You may not change this work item.' } }, 'You may not change this work item.'],
    ['409 VALIDATION_ERROR', { status: 409, body: { error: 'VALIDATION_ERROR', message: 'A story at in-review must keep its Constraints.' } }, 'A story at in-review must keep its Constraints.'],
    ['409 ITEM_CHANGED', { status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }, EDIT_CHANGED_TEXT],
  ])('on %s keeps the text and shows the message', async (_name, answer, message) => {
    const { user } = setup(item(), 'story', () => answer);
    await open(user);
    await user.type(area('Edge Cases'), 'A restart during a write.');
    await user.click(saveButton());
    expect(await within(form()).findByRole('alert')).toHaveTextContent(message);
    expect(area('Edge Cases').value).toBe('A restart during a write.');
  });

  it('on a lost answer reads the item again, keeps the text and says the edit may or may not have been saved', async () => {
    const { user, api } = setup(item(), 'story', () => {
      throw new TypeError('Failed to fetch');
    });
    await open(user);
    await user.type(area('Edge Cases'), 'A restart during a write.');
    await user.click(saveButton());
    expect(await within(form()).findByRole('alert')).toHaveTextContent(EDIT_LOST_TEXT);
    expect(api.requests.filter((r) => r.path === `/api/work-items/${ID}` && r.method === 'GET')).toHaveLength(1);
    expect(area('Edge Cases').value).toBe('A restart during a write.');
  });

  it.each([
    ['ITEM_CHANGED', { status: 409, body: { error: 'ITEM_CHANGED', message: 'Changed.' } }, EDIT_CHANGED_UNREAD_TEXT],
    ['a lost answer', null, EDIT_LOST_UNREAD_TEXT],
  ])('after %s with a failed read shows that the values are old and keeps the text, until a newer item arrives', async (_name, answer, message) => {
    const { core, user } = setup(item(), 'story', () => {
      if (answer === null) throw new TypeError('Failed to fetch');
      return answer;
    });
    await open(user);
    await user.type(area('Edge Cases'), 'A restart during a write.');
    core.readFails = true;
    await user.click(saveButton());
    expect(await within(form()).findByRole('alert')).toHaveTextContent(message);
    expect(area('Edge Cases').value).toBe('A restart during a write.');
    core.readFails = false;
    core.read = item({ updated_at: NEWER });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(within(form()).queryByRole('alert')).toBeNull());
    expect(area('Edge Cases').value).toBe('A restart during a write.');
  });

  it('after ITEM_CHANGED shows both texts; an unedited field follows the newer item and is not sent', async () => {
    let first = true;
    const { core, user, sent } = setup(item(), 'story', () => {
      if (first) {
        first = false;
        return { status: 409, body: { error: 'ITEM_CHANGED', message: 'Changed.' } };
      }
      return { status: 200, body: core.read };
    });
    await open(user);
    await user.clear(area('Constraints'));
    await user.type(area('Constraints'), 'Two hosts.');
    core.read = item({ updated_at: NEWER, storyDetail: { ...item().storyDetail!, constraints: 'Three hosts.', behavior: 'Bob wrote this.' } });
    await user.click(saveButton());
    expect(await within(form()).findByRole('alert')).toHaveTextContent(EDIT_CHANGED_TEXT);
    expect(area('Constraints').value).toBe('Two hosts.');
    const present = form().querySelector('[data-present="constraints"]')!;
    expect(present).toHaveTextContent(PRESENT_TEXT);
    expect(present).toHaveTextContent('Three hosts.');
    expect(area('Behavior').value).toBe('Bob wrote this.');
    expect(form().querySelector('[data-present="behavior"]')).toBeNull();
    await user.click(saveButton());
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ updatedAt: NEWER, story: { constraints: 'Two hosts.' } });
  });

  it('keeps the typed text through a newer item that it did not ask for', async () => {
    const { core, user } = setup(item(), 'lists');
    await open(user, 'lists');
    await user.type(area(SERVICES_LABEL, 'lists'), 'orders');
    core.read = item({ updated_at: NEWER, writes_files: ['services/billing/'], writes_services: ['core'] });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(area(FILES_LABEL, 'lists').value).toBe('services/billing/'));
    expect(area(SERVICES_LABEL, 'lists').value).toBe('orders');
    expect(form('lists').querySelector('[data-present="writesServices"]')).toHaveTextContent('core');
  });

  it('stays open with the typed text when the newer item is done, and shows the refusal of the next save', async () => {
    const answers: Answer[] = [
      { status: 409, body: { error: 'ITEM_CHANGED', message: 'Changed.' } },
      { status: 409, body: { error: 'VALIDATION_ERROR', message: 'This item is done, so its fields can not change.' } },
    ];
    const { core, user } = setup(item(), 'story', () => answers.shift()!);
    await open(user);
    await user.type(area('Edge Cases'), 'A restart during a write.');
    core.read = item({ updated_at: NEWER, status: 'done' });
    await user.click(saveButton());
    expect(await within(form()).findByRole('alert')).toHaveTextContent(EDIT_CHANGED_TEXT);
    expect(area('Edge Cases').value).toBe('A restart during a write.');
    await user.click(saveButton());
    await waitFor(() => expect(within(form()).getByRole('alert')).toHaveTextContent('This item is done, so its fields can not change.'));
    expect(area('Edge Cases').value).toBe('A restart during a write.');
    await user.click(within(form()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: EDITOR_NAMES.story })).toBeNull();
  });

  it('a field typed back to the value it started from follows the newer item again', async () => {
    const { core, user } = setup(item());
    await open(user);
    await user.type(area('Constraints'), '!{Backspace}');
    core.read = item({ updated_at: NEWER, storyDetail: { ...item().storyDetail!, constraints: 'Three hosts.' } });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(area('Constraints').value).toBe('Three hosts.'));
    expect(form().querySelector('[data-present="constraints"]')).toBeNull();
    expect(saveButton()).toBeDisabled();
  });

  it('a list that differs only in blank lines follows a newer list, and the next letter edits the newer list', async () => {
    const { core, user, sent } = setup(item(), 'lists');
    await open(user, 'lists');
    await user.type(area(FILES_LABEL, 'lists'), '{enter}');
    expect(area(FILES_LABEL, 'lists').value).toBe('services/orders/\n');
    core.read = item({ updated_at: NEWER, writes_files: ['services/billing/'] });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(area(FILES_LABEL, 'lists').value).toBe('services/billing/'));
    expect(form('lists').querySelector('[data-present="writesFiles"]')).toBeNull();
    expect(saveButton('lists')).toBeDisabled();
    await user.type(area(FILES_LABEL, 'lists'), 'x');
    expect(area(FILES_LABEL, 'lists').value).toBe('services/billing/x');
    expect(form('lists').querySelector('[data-present="writesFiles"]')).toBeNull();
    await user.click(saveButton('lists'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({ updatedAt: NEWER, writesFiles: ['services/billing/x'] });
  });

  it('keeps Save disabled after a letter typed and removed in a story text stored with Windows line ends', async () => {
    const { user } = setup(item({ storyDetail: { ...item().storyDetail!, constraints: 'one\r\ntwo' } }));
    await open(user);
    await user.type(area('Constraints'), '!');
    expect(saveButton()).toBeEnabled();
    await user.type(area('Constraints'), '{Backspace}');
    expect(saveButton()).toBeDisabled();
  });
});

describe('the keyboard focus of Edit', () => {
  const edit = () => screen.getByRole('button', { name: EDITOR_NAMES.story });

  it('gives the focus to the first text area when the editor opens', async () => {
    const { user } = setup(item());
    await open(user);
    expect(area('Behavior')).toHaveFocus();
  });

  it('gives the focus back to Edit after Cancel', async () => {
    const { user } = setup(item());
    await open(user);
    await user.click(within(form()).getByRole('button', { name: 'Cancel' }));
    expect(edit()).toHaveFocus();
  });

  it('gives the focus back to Edit after a successful save', async () => {
    const { user } = setup(item());
    await open(user);
    await user.type(area('Constraints'), ' Two disks.');
    await user.click(saveButton());
    await waitFor(() => expect(edit()).toHaveFocus());
  });

  it('does not take the focus from a place the person chose while the save ran', async () => {
    let answer: (a: Answer) => void = () => {};
    const { user } = setup(item(), 'story', () => new Promise<Answer>((r) => (answer = r)));
    await open(user);
    await user.type(area('Constraints'), ' Two disks.');
    await user.click(saveButton());
    const elsewhere = screen.getByRole('button', { name: 'Read the item' });
    elsewhere.focus();
    answer({ status: 200, body: item() });
    await waitFor(() => expect(edit()).toBeInTheDocument());
    expect(elsewhere).toHaveFocus();
  });
});

// Save is disabled, with the fieldset, while the save runs, and a browser then gives the focus to the page's body.
describe('the keyboard focus after a refused or lost save', () => {
  const refusal = (): Answer => ({ status: 409, body: { error: 'VALIDATION_ERROR', message: 'A story at in-review must keep its Constraints.' } });
  const lost = (): Answer => {
    throw new TypeError('Failed to fetch');
  };
  const blurred = (answer: () => Answer) => () => {
    // jsdom leaves the focus on a disabled button; a browser does not.
    (document.activeElement as HTMLElement).blur();
    return answer();
  };

  it.each([
    ['story', 'a refusal', refusal, 'Edge Cases'],
    ['story', 'a lost answer', lost, 'Edge Cases'],
    ['lists', 'a refusal', refusal, FILES_LABEL],
    ['lists', 'a lost answer', lost, FILES_LABEL],
  ] as const)('in the %s editor, after %s the focus is on Save again', async (kind, _, answer, label) => {
    const { user } = setup(item(), kind, blurred(answer));
    await open(user, kind);
    await user.type(area(label, kind), 'x');
    await user.click(saveButton(kind));
    await within(form(kind)).findByRole('alert');
    await waitFor(() => expect(saveButton(kind)).toHaveFocus());
  });

  it('a person who moved to another control while the save was sent keeps the focus there', async () => {
    const elsewhere = () => screen.getByRole('button', { name: 'Read the item' });
    const { user } = setup(item(), 'story', () => {
      elsewhere().focus();
      return refusal();
    });
    await open(user);
    await user.type(area('Edge Cases'), 'A restart during a write.');
    await user.click(saveButton());
    await within(form()).findByRole('alert');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(elsewhere()).toHaveFocus();
  });
});

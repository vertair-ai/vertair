import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Features } from '../platform/features';
import { readWorkItem, type WorkItemDetail } from '../platform/workItems';
import { mockApi, type Recorded } from '../testing/mockApi';
import { agentSentence, ItemChange, ItemFeature, ITEM_CHANGED_TEXT, ITEM_CHANGED_UNREAD_TEXT, LOST_TEXT, LOST_UNREAD_TEXT } from './ItemChange';

/** Act on a Work Item REQ-08 (the status and assignee control), REQ-04, REQ-09 and REQ-10, with canned answers in the shapes of Core's. */

const ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
/** Microseconds that a JavaScript `Date` would lose: the request must carry them as they are. */
const UPDATED_AT = '2026-12-21T09:30:00.654321+00:00';

const item = (patch: Partial<WorkItemDetail> = {}): WorkItemDetail => ({
  id: ID,
  project: 'alpha',
  type: 'task',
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
  updated_at: UPDATED_AT,
  storyDetail: null,
  links: [],
  history: [],
  choices: { statuses: ['proposed', 'ready', 'in-progress', 'in-review', 'done', 'cancelled'], agents: ['coder', 'tester'], people: ['alice', 'bob'], linkTypes: ['blocks', 'relates-to'] },
  ...patch,
});

type Answer = { status: number; body?: unknown };

/**
 * The control over a stand-in for Core: `read` is what `GET /api/work-items/<id>` gives, and `change` answers each change
 * request. The harness holds the item as the modal will, takes Core's answer, and reads the item again when asked.
 */
function setup(first: WorkItemDetail, change: (req: Recorded) => Answer | Promise<Answer> = () => ({ status: 200, body: first })) {
  const api = mockApi();
  // `readFails` makes the read again fail, as a read whose answer is lost or refused.
  const core = { read: first, readFails: false };
  api.on((req) => {
    if (req.path === `/api/work-items/${ID}` && req.method === 'GET') return core.readFails ? { status: 500, body: { error: 'database unavailable' } } : { status: 200, body: core.read };
    if (req.path === `/api/work-items/${ID}/change`) return change(req);
    return undefined;
  });
  const answers: WorkItemDetail[] = [];
  function Harness() {
    const [shown, setShown] = useState(first);
    return (
      <>
        <ItemChange
          item={shown}
          onChanged={(i) => {
            answers.push(i);
            setShown(i);
          }}
          onReread={async () => setShown(await readWorkItem(ID))}
        />
        {/* A read of the item that the control did not ask for, as the modal's own reads after another panel's write. */}
        <button type="button" onClick={() => void readWorkItem(ID).then(setShown)}>
          Read the item
        </button>
      </>
    );
  }
  const user = userEvent.setup();
  render(<Harness />);
  const sent = () => api.requests.filter((r) => r.path.endsWith('/change')).map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
  const reads = () => api.requests.filter((r) => r.path === `/api/work-items/${ID}` && r.method === 'GET');
  return { api, core, user, answers, sent, reads };
}

const box = (name: string) => screen.getByRole('combobox', { name });
const save = () => screen.getByRole('button', { name: 'Save' });
const optionsOf = (name: string) => within(box(name)).getAllByRole('option').map((o) => o.textContent);

describe('the status and assignee control', () => {
  it("offers Core's lists, Nobody for each assignee, and still shows a present value that the lists leave out", () => {
    setup(item({ type: 'story', status: 'done', assignee_agent_id: 'retired-agent', assignee_user: 'bob', choices: { statuses: ['proposed', 'ready', 'cancelled'], agents: ['coder'], people: ['alice', 'bob'], linkTypes: [] } }));
    expect(optionsOf('Status')).toEqual(['done', 'proposed', 'ready', 'cancelled']);
    expect(box('Status')).toHaveValue('done');
    expect(optionsOf('Agent')).toEqual(['Nobody', 'retired-agent', 'coder']);
    expect(box('Agent')).toHaveValue('retired-agent');
    expect(optionsOf('Person')).toEqual(['Nobody', 'alice', 'bob']);
    expect(box('Person')).toHaveValue('bob');
    expect(save()).toBeDisabled();
  });

  it('shows nothing for an open decision, and no status control for a release', () => {
    const { container } = render(<ItemChange item={item({ decision: 'open', choices: null })} onChanged={() => {}} onReread={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    render(<ItemChange item={item({ type: 'release', choices: { statuses: [], agents: ['coder'], people: ['alice'], linkTypes: ['blocks', 'relates-to'] } })} onChanged={() => {}} onReread={() => {}} />);
    expect(screen.queryByRole('combobox', { name: 'Status' })).toBeNull();
    expect(box('Agent')).toBeInTheDocument();
    expect(box('Person')).toBeInTheDocument();
  });

  it("sends only what the person changed, with the read's updated_at to the last digit, and shows Core's answer", async () => {
    const answer = item({ status: 'ready', assignee_agent_id: 'coder', updated_at: '2026-12-21T09:31:00.000001+00:00' });
    const { user, sent, answers } = setup(item({ assignee_user: 'alice' }), () => ({ status: 200, body: answer }));
    await user.selectOptions(box('Status'), 'ready');
    await user.selectOptions(box('Agent'), 'coder');
    await user.click(save());
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(sent()).toEqual([{ updatedAt: UPDATED_AT, status: 'ready', assigneeAgentId: 'coder' }]);
    expect(answers[0]).toEqual(answer);
    expect(box('Status')).toHaveValue('ready');
    expect(save()).toBeDisabled();
  });

  it('sends null for Nobody, and leaves out a value changed back to the present one', async () => {
    const { user, sent } = setup(item({ status: 'in-progress', assignee_agent_id: 'coder', assignee_user: 'alice' }), () => ({ status: 200, body: item() }));
    await user.selectOptions(box('Person'), 'Nobody');
    await user.selectOptions(box('Status'), 'ready');
    await user.selectOptions(box('Status'), 'in-progress');
    await user.click(save());
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({ updatedAt: UPDATED_AT, assigneeUser: null });
    expect('status' in sent()[0]).toBe(false);
  });

  it('sends nothing while no value differs from the present one', async () => {
    const { user, sent } = setup(item({ assignee_agent_id: 'coder' }));
    await user.selectOptions(box('Agent'), 'tester');
    await user.selectOptions(box('Agent'), 'coder');
    expect(save()).toBeDisabled();
    await user.click(save());
    expect(sent()).toHaveLength(0);
  });

  it('is disabled while its request runs', async () => {
    let release!: (a: Answer) => void;
    const { user } = setup(item(), () => new Promise<Answer>((r) => (release = r)));
    await user.selectOptions(box('Status'), 'cancelled');
    await user.click(save());
    await waitFor(() => expect(save()).toBeDisabled());
    expect(box('Status')).toBeDisabled();
    expect(box('Agent')).toBeDisabled();
    release({ status: 200, body: item({ status: 'cancelled' }) });
    await waitFor(() => expect(box('Status')).not.toBeDisabled());
  });

  it("shows Core's message beside the control on a refusal at ready, and keeps every choice", async () => {
    const message = "The story cannot be ready: the field 'acceptance_criteria' is empty.";
    const { user, reads } = setup(item({ type: 'story' }), () => ({ status: 409, body: { error: 'STORY_INCOMPLETE', message } }));
    await user.selectOptions(box('Status'), 'ready');
    await user.selectOptions(box('Agent'), 'coder');
    await user.selectOptions(box('Person'), 'bob');
    await user.click(save());
    const form = screen.getByRole('form', { name: 'Change the status and assignees' });
    expect(await within(form).findByRole('alert')).toHaveTextContent(message);
    expect([box('Status'), box('Agent'), box('Person')].map((b) => (b as HTMLSelectElement).value)).toEqual(['ready', 'coder', 'bob']);
    expect(save()).not.toBeDisabled();
    expect(reads()).toHaveLength(0);
  });

  it('shows its own text for a refusal that carries no message', async () => {
    const { user } = setup(item(), () => ({ status: 404, body: { error: 'no such work item' } }));
    await user.selectOptions(box('Status'), 'ready');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('This work item is no longer there.');
  });

  it('on ITEM_CHANGED reads the item again, shows its present values, keeps the choice and says the item changed', async () => {
    const { core, user, sent, reads } = setup(item(), () => ({ status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }));
    await user.selectOptions(box('Status'), 'ready');
    // An agent assigns someone behind the page.
    core.read = item({ assignee_user: 'alice', updated_at: '2026-12-21T09:40:00.111111+00:00' });
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_TEXT);
    expect(reads()).toHaveLength(1);
    expect(box('Person')).toHaveValue('alice');
    expect(box('Status')).toHaveValue('ready');
    // The next save carries the new updated_at and still only the person's change.
    await user.click(save());
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ updatedAt: '2026-12-21T09:40:00.111111+00:00', status: 'ready' });
  });

  it('on a lost answer reads the item once more and says the change may or may not have been saved', async () => {
    const { core, user, reads } = setup(item(), () => {
      core.read = item({ status: 'cancelled', updated_at: '2026-12-21T09:41:00.222222+00:00' });
      throw new TypeError('Failed to fetch');
    });
    await user.selectOptions(box('Status'), 'cancelled');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(LOST_TEXT);
    expect(reads()).toHaveLength(1);
    // The change was saved after all: the present value equals the choice, so nothing is left to send.
    expect(box('Status')).toHaveValue('cancelled');
    expect(save()).toBeDisabled();
  });

  // Build audit F5: a choice changed back to the present value must not outlive a read that brings another value.
  it.each([
    ['Agent', { assignee_agent_id: 'coder' }, ['tester', 'coder'], { assignee_agent_id: 'reviewer' }, 'reviewer', 'Status', 'ready', { status: 'ready' }],
    ['Person', { assignee_user: 'alice' }, ['bob', 'alice'], { assignee_user: 'carol' }, 'carol', 'Status', 'ready', { status: 'ready' }],
    ['Status', { status: 'proposed' }, ['ready', 'proposed'], { status: 'in-progress' }, 'in-progress', 'Agent', 'tester', { assigneeAgentId: 'tester' }],
  ] as const)(
    'drops a %s choice that equals the present value, so that after ITEM_CHANGED the new value shows and the next save keeps it',
    async (name, present, picks, behind, shown, otherName, otherPick, otherSent) => {
      const lists = { statuses: ['proposed', 'ready', 'in-progress', 'cancelled'], agents: ['coder', 'tester', 'reviewer'], people: ['alice', 'bob', 'carol'], linkTypes: [] };
      const { core, user, sent } = setup(item({ ...present, choices: lists }), () => ({ status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }));
      for (const pick of picks) await user.selectOptions(box(name), pick);
      await user.selectOptions(box(otherName), otherPick);
      // Another person sets a third value behind the page.
      core.read = item({ ...present, ...behind, choices: lists, updated_at: '2026-12-21T09:45:00.333333+00:00' });
      await user.click(save());
      expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_TEXT);
      expect(box(name)).toHaveValue(shown);
      expect(box(otherName)).toHaveValue(otherPick);
      await user.click(save());
      await waitFor(() => expect(sent()).toHaveLength(2));
      expect(sent()[1]).toEqual({ updatedAt: '2026-12-21T09:45:00.333333+00:00', ...otherSent });
    },
  );

  // Build audit F8: the notice says whether the item was read again.
  it('on ITEM_CHANGED whose read again fails, says the item could not be read again and keeps the choice', async () => {
    const { core, user, reads } = setup(item(), () => ({ status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }));
    core.readFails = true;
    await user.selectOptions(box('Status'), 'ready');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_UNREAD_TEXT);
    expect(screen.getByRole('alert')).not.toHaveTextContent('present values are shown');
    expect(reads()).toHaveLength(1);
    expect(box('Status')).toHaveValue('ready');
  });

  it('on a lost answer whose read again fails, says the change may or may not have been saved and the item could not be read again', async () => {
    const { core, user, reads } = setup(item(), () => {
      throw new TypeError('Failed to fetch');
    });
    core.readFails = true;
    await user.selectOptions(box('Status'), 'cancelled');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(LOST_UNREAD_TEXT);
    expect(screen.getByRole('alert')).not.toHaveTextContent('The item was read again');
    expect(reads()).toHaveLength(1);
    expect(box('Status')).toHaveValue('cancelled');
  });

  it('takes a read again that answers false as a failed read', async () => {
    const api = mockApi();
    api.on((req) => (req.path === `/api/work-items/${ID}/change` ? { status: 409, body: { error: 'ITEM_CHANGED', message: 'Changed.' } } : undefined));
    const user = userEvent.setup();
    render(<ItemChange item={item()} onChanged={() => {}} onReread={async () => false} />);
    await user.selectOptions(box('Status'), 'ready');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_UNREAD_TEXT);
  });

  // BF-104: the box shows what Save sends, even when the newer read's list no longer offers the kept choice.
  it.each([
    ['Status', 'cancelled', { choices: { statuses: ['proposed', 'ready'], agents: ['coder', 'tester'], people: ['alice', 'bob'], linkTypes: [] } }, { status: 'cancelled' }],
    ['Agent', 'tester', { choices: { statuses: ['proposed', 'ready', 'cancelled'], agents: ['coder'], people: ['alice', 'bob'], linkTypes: [] } }, { assigneeAgentId: 'tester' }],
    ['Person', 'bob', { choices: { statuses: ['proposed', 'ready', 'cancelled'], agents: ['coder', 'tester'], people: ['alice'], linkTypes: [] } }, { assigneeUser: 'bob' }],
  ] as [string, string, Partial<WorkItemDetail>, Record<string, unknown>][])('shows a kept %s choice that the newer lists leave out, and Save sends that choice', async (name, pick, behind, expected) => {
    const { core, user, sent } = setup(item(), () => ({ status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }));
    await user.selectOptions(box(name), pick);
    core.read = item({ ...behind, updated_at: '2026-12-21T09:50:00.444444+00:00' });
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_TEXT);
    expect(optionsOf(name)).toContain(pick);
    expect(box(name)).toHaveValue(pick);
    await user.click(save());
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ updatedAt: '2026-12-21T09:50:00.444444+00:00', ...expected });
  });

  // BF-105: a newer read makes "could not be read again" untrue, so that notice goes; the choices stay.
  it('clears the notice that the item could not be read again when a newer read arrives, and keeps the choice', async () => {
    const { core, user, reads } = setup(item(), () => ({ status: 409, body: { error: 'ITEM_CHANGED', message: 'This work item changed since it was read.' } }));
    core.readFails = true;
    await user.selectOptions(box('Status'), 'ready');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(ITEM_CHANGED_UNREAD_TEXT);
    core.readFails = false;
    core.read = item({ assignee_user: 'alice', updated_at: '2026-12-21T09:51:00.555555+00:00' });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(box('Person')).toHaveValue('alice'));
    expect(reads()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(box('Status')).toHaveValue('ready');
  });

  it('keeps a refusal when the item is read again, and keeps the choices', async () => {
    const message = "The story cannot be ready: the field 'acceptance_criteria' is empty.";
    const { core, user, reads } = setup(item({ type: 'story' }), () => ({ status: 409, body: { error: 'STORY_INCOMPLETE', message } }));
    await user.selectOptions(box('Status'), 'ready');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    core.read = item({ type: 'story', assignee_user: 'alice' });
    await user.click(screen.getByRole('button', { name: 'Read the item' }));
    await waitFor(() => expect(box('Person')).toHaveValue('alice'));
    expect(reads()).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(box('Status')).toHaveValue('ready');
  });

  it('says above Save that the save starts the agent, and asks for no confirmation', async () => {
    const { user } = setup(item({ assignee_agent_id: 'coder' }));
    expect(document.querySelector('[data-sentence]')).toBeNull();
    await user.selectOptions(box('Status'), 'ready');
    const sentence = document.querySelector('[data-sentence]');
    expect(sentence).toHaveTextContent('Saving this starts the agent coder, or queues it when other work holds the item.');
    expect(sentence!.compareDocumentPosition(save()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.selectOptions(box('Status'), 'cancelled');
    expect(document.querySelector('[data-sentence]')).toBeNull();
  });
});

describe('agentSentence', () => {
  const STARTS = 'Saving this starts the agent coder, or queues it when other work holds the item.';
  const v = (status: string | null, agent: string | null) => ({ status, agent });

  it.each([
    ['a move to ready with an agent', v('proposed', 'coder'), v('ready', 'coder'), STARTS],
    ['a move to ready that assigns the agent', v('proposed', null), v('ready', 'coder'), STARTS],
    ['a return from review with an agent', v('in-review', 'coder'), v('in-progress', 'coder'), STARTS],
    ['an agent for an item already ready', v('ready', null), v('ready', 'coder'), 'This item is already ready, so assigning an agent does not start it. Save another status first, and then ready.'],
    ['a clear while assigned', v('assigned', 'coder'), v('assigned', null), 'Work that has started goes on. No later step is given to this agent.'],
    ['a clear while in progress', v('in-progress', 'coder'), v('in-progress', null), 'Work that has started goes on. No later step is given to this agent.'],
    ['a new item at ready with an agent', v(null, null), v('ready', 'coder'), STARTS],
  ])('%s', (_case, present, chosen, sentence) => {
    expect(agentSentence(present, chosen)).toBe(sentence);
  });

  it.each([
    ['a change to cancelled', v('in-review', 'coder'), v('cancelled', 'coder')],
    ['a move to ready without an agent', v('proposed', null), v('ready', null)],
    ['a return from review without an agent', v('in-review', null), v('in-progress', null)],
    ['another agent for an item already ready', v('ready', 'coder'), v('ready', 'tester')],
    ['a clear while proposed', v('proposed', 'coder'), v('proposed', null)],
    ['a new item at proposed', v(null, null), v('proposed', 'coder')],
  ])('no sentence for %s', (_case, present, chosen) => {
    expect(agentSentence(present, chosen)).toBeNull();
  });
});

describe('a long title in a list', () => {
  it('keeps the status, agent and person lists, their labels and their fieldset no wider than the modal', () => {
    setup(item());
    for (const name of ['Status', 'Agent', 'Person']) {
      expect(box(name)).toHaveClass('max-w-full');
      expect(box(name).closest('label')).toHaveClass('min-w-0', 'max-w-full');
      expect(box(name).closest('fieldset')).toHaveClass('min-w-0');
    }
  });

  it('keeps the feature list, its label and its fieldset no wider than the modal', async () => {
    mockApi();
    const user = userEvent.setup();
    render(<ItemFeature item={item({ type: 'story' })} onChanged={() => {}} onReread={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Change feature' }));
    expect(box('Feature')).toHaveClass('max-w-full');
    expect(box('Feature').closest('label')).toHaveClass('min-w-0', 'max-w-full');
    expect(box('Feature').closest('fieldset')).toHaveClass('min-w-0');
  });
});

describe('the keyboard focus of "Change feature"', () => {
  const FEATURE = { id: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f', name: 'Orders survive a restart' };

  /** The row inside a stand-in for the modal, over a stand-in for Core whose answer to the change is `answer`. */
  function featureSetup(answer: WorkItemDetail) {
    const api = mockApi();
    api.on((req) => (req.path === `/api/work-items/${ID}/change` ? { status: 200, body: answer } : undefined));
    function Harness() {
      const [shown, setShown] = useState(item({ type: 'story', feature: FEATURE }));
      return (
        <div role="dialog" aria-label="Work item" tabIndex={-1}>
          <ItemFeature item={shown} onChanged={setShown} onReread={() => {}} />
        </div>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    return { user };
  }

  const change = () => screen.getByRole('button', { name: 'Change feature' });

  it('gives the focus to the select "Feature" when the form opens', async () => {
    const { user } = featureSetup(item({ type: 'story' }));
    await user.click(change());
    expect(box('Feature')).toHaveFocus();
  });

  it('gives the focus back to "Change feature" after Cancel', async () => {
    const { user } = featureSetup(item({ type: 'story' }));
    await user.click(change());
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(change()).toHaveFocus();
  });

  it('gives the focus back to "Change feature" after a successful save', async () => {
    const { user } = featureSetup(item({ type: 'story', feature: null }));
    await user.click(change());
    await user.selectOptions(box('Feature'), 'No feature');
    await user.click(save());
    await waitFor(() => expect(change()).toHaveFocus());
  });

  it('gives the focus to the modal when the button is not there after the save', async () => {
    const { user } = featureSetup(item({ type: 'story', feature: null, choices: null }));
    await user.click(change());
    await user.selectOptions(box('Feature'), 'No feature');
    await user.click(save());
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Work item' })).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Change feature' })).toBeNull();
  });
});

// The Save buttons are disabled, with their fieldset, while the request runs, and a browser then gives the focus to the page's body.
describe('the keyboard focus after a refused or lost change', () => {
  const FEATURE = { id: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f', name: 'Orders survive a restart' };
  const refusal = (): Answer => ({ status: 409, body: { error: 'WRITE_GATE_REJECTED', message: 'The gate refused the change.' } });
  const lost = (): Answer => {
    throw new TypeError('Failed to fetch');
  };
  const blurred = (answer: () => Answer) => () => {
    // jsdom leaves the focus on a disabled button; a browser does not.
    (document.activeElement as HTMLElement).blur();
    return answer();
  };

  it.each([
    ['a refusal', refusal],
    ['a lost answer', lost],
  ])('after %s the focus is on "Save" of the status and assignees again', async (_, answer) => {
    const { user } = setup(item(), blurred(answer));
    await user.selectOptions(box('Status'), 'cancelled');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toHaveFocus());
  });

  it('a person who moved to another control while the change was sent keeps the focus there', async () => {
    const { user } = setup(item(), () => {
      box('Agent').focus();
      return refusal();
    });
    await user.selectOptions(box('Status'), 'cancelled');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toBeEnabled());
    expect(box('Agent')).toHaveFocus();
  });

  /** The feature row inside a stand-in for the modal, over a stand-in for Core whose answer to the change is `answer`. */
  function featureSetup(answer: () => Answer) {
    const api = mockApi();
    const first = item({ type: 'story', feature: FEATURE });
    api.on((req) => {
      if (req.path === `/api/work-items/${ID}` && req.method === 'GET') return { status: 200, body: first };
      if (req.path === `/api/work-items/${ID}/change`) return answer();
      return undefined;
    });
    function Harness() {
      const [shown, setShown] = useState(first);
      return (
        <div role="dialog" aria-label="Work item" tabIndex={-1}>
          <ItemFeature item={shown} onChanged={setShown} onReread={async () => setShown(await readWorkItem(ID))} />
        </div>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    return { user };
  }

  it.each([
    ['a refusal', refusal],
    ['a lost answer', lost],
  ])('after %s the focus is on "Save" of the feature again', async (_, answer) => {
    const { user } = featureSetup(blurred(answer));
    await user.click(screen.getByRole('button', { name: 'Change feature' }));
    await user.selectOptions(box('Feature'), 'No feature');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toHaveFocus());
  });

  it('a person who moved to Cancel while the feature was sent keeps the focus there', async () => {
    const { user } = featureSetup(() => {
      screen.getByRole('button', { name: 'Cancel' }).focus();
      return refusal();
    });
    await user.click(screen.getByRole('button', { name: 'Change feature' }));
    await user.selectOptions(box('Feature'), 'No feature');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });
});

describe('the Feature field of a story in a shared library (Shared Library REQ-11)', () => {
  const OWN = { id: 'spec-beta', name: 'Invoices of Beta' };
  const answer = (project: string): Features => ({
    projects: ['alpha', 'beta'],
    project,
    prds: [{ id: 'prd-shared', name: 'shared-lib/prds/billing.md', title: 'Billing' }],
    features: [
      {
        key: `spec-${project}`,
        name: project === 'beta' ? OWN.name : 'Invoices of Alpha',
        document: { id: `spec-${project}`, name: `shared-lib/features/spec-${project}.md` },
        prd: 'prd-shared',
        state: 'planned',
        stories: { done: 0, total: 0 },
        needsAttention: false,
        shippedIn: null,
        replaced: false,
      },
    ],
    unreadable: [],
    storiesWithoutFeature: 0,
  });
  const REFUSAL = 'The story belongs to the project beta, and the specification spec-beta belongs to the project alpha.';

  function storySetup(change: () => Answer) {
    const api = mockApi({ features: (project) => (project === undefined ? undefined : answer(project)) });
    api.on((req) => (req.path === `/api/work-items/${ID}/change` ? change() : undefined));
    const user = userEvent.setup();
    render(<ItemFeature item={item({ project: 'beta', type: 'story', feature: null })} onChanged={() => {}} onReread={() => {}} />);
    return { api, user };
  }

  it("offers the features of the story's own project, under the shared PRD", async () => {
    const { api, user } = storySetup(() => ({ status: 200, body: item() }));
    await user.click(screen.getByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(optionsOf('Feature')).toEqual(['No feature', OWN.name]));
    expect(within(box('Feature')).getByRole('group', { name: 'Billing' })).toBeInTheDocument();
    expect(api.requests.filter((r) => r.path.startsWith('/api/features')).map((r) => r.path)).toEqual(['/api/features?project=beta']);
  });

  it("shows Core's refusal of a specification of another project as Core words it, naming both projects", async () => {
    const { user } = storySetup(() => ({ status: 409, body: { error: 'FEATURE_NOT_OFFERED', message: REFUSAL } }));
    await user.click(screen.getByRole('button', { name: 'Change feature' }));
    await waitFor(() => expect(optionsOf('Feature')).toContain(OWN.name));
    await user.selectOptions(box('Feature'), OWN.name);
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSAL);
    expect(screen.getByRole('alert').textContent).toBe(REFUSAL);
  });
});

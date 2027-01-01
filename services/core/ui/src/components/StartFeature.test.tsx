import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import type { FeatureStart, FeatureState } from '../platform/features';
import { onWorkItemChanged, type WorkItem } from '../platform/workItems';
import { mockApi, START_NOT_OFFERED, type MockOptions } from '../testing/mockApi';
import { REQUESTED_TEXT, START_LABEL, START_LOST, StartFeature, TASK_LINK_TEXT, TOKENS_TEXT } from './StartFeature';

// Reshape Features REQ-16, the start: the control in the feature modal, against the mocked Core.

const BRIEF = { id: '11111111-2222-5333-8444-555555555555', name: 'build-brief-reshape.md' };
const OFFERED: FeatureStart = {
  offered: true,
  missing: null,
  links: [],
  brief: BRIEF,
  approval: 'Approved by Vertair Manager, December 30, 2026.',
  covers: [
    { key: 'row-5', name: 'Nothing Started' },
    { key: 'row-10', name: 'Planned Row' },
  ],
  task: null,
};
const TASK: WorkItem = {
  id: `task-${BRIEF.id}`,
  project: 'vertair-source',
  type: 'task',
  display_name: 'Write the stories',
  status: 'ready',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
};

function setup({ start = OFFERED, state = 'planned' as FeatureState | null, options = {} as MockOptions } = {}) {
  const api = mockApi({ workItems: [TASK], ...options });
  const onReadAgain = vi.fn();
  const user = userEvent.setup();
  const props = { featureKey: 'row-5', itemLink: (id: string) => `#/features?item=${id}`, docLink: (id: string) => `#/features?doc=${id}`, onReadAgain };
  const view = render(
    <div role="dialog" tabIndex={-1} aria-label="Feature">
      <StartFeature {...props} state={state} start={start} />
    </div>,
  );
  const rerender = (next: FeatureStart) =>
    view.rerender(
      <div role="dialog" tabIndex={-1} aria-label="Feature">
        <StartFeature {...props} state={state} start={next} />
      </div>,
    );
  const confirmation = () => document.querySelector<HTMLElement>('[data-field="start-confirmation"]');
  const startButton = () => within(confirmation()!).getByRole('button', { name: 'Start' });
  return { api, user, onReadAgain, rerender, confirmation, startButton };
}

describe('what shows (REQ-16)', () => {
  test('offered: the button "Start this feature"', () => {
    setup();
    expect(screen.getByRole('button', { name: START_LABEL })).toBeInTheDocument();
    expect(document.querySelector('[data-field="start-missing"]')).toBeNull();
  });

  test('not offered and planned: the sentence, a link to each brief by its name, and the link to the task', () => {
    const start = {
      ...START_NOT_OFFERED,
      missing: 'More than one approved build brief covers this feature.',
      links: [BRIEF, { id: 'b2', name: 'other-brief.md' }],
      task: 'task-1',
    };
    setup({ start });
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
    expect(screen.getByText('More than one approved build brief covers this feature.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'build-brief-reshape.md' })).toHaveAttribute('href', `#/features?doc=${BRIEF.id}`);
    expect(screen.getByRole('link', { name: 'other-brief.md' })).toHaveAttribute('href', '#/features?doc=b2');
    expect(screen.getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', '#/features?item=task-1');
  });

  test('not offered and planned without a task: the sentence only', () => {
    setup({ start: START_NOT_OFFERED });
    expect(screen.getByText(START_NOT_OFFERED.missing!)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('not offered and in progress: only the link to the task', () => {
    setup({ start: { ...START_NOT_OFFERED, missing: 'The stories are requested.', task: 'task-1' }, state: 'in-progress' });
    expect(screen.getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', '#/features?item=task-1');
    expect(screen.queryByText('The stories are requested.')).toBeNull();
  });

  test.each([
    ['in progress without a task', 'in-progress' as const, null],
    ['delivered', 'delivered' as const, 'task-1'],
    ['in no group', null, 'task-1'],
  ])('not offered and %s: nothing at all', (_, state, task) => {
    setup({ start: { ...START_NOT_OFFERED, task }, state });
    expect(document.querySelector('[data-field="start"]')).toBeNull();
  });
});

describe('the confirmation (REQ-16)', () => {
  test('says the sentence, names the brief with a link, quotes the approval and lists every covered feature; the focus moves to it', async () => {
    const { user, confirmation } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    const c = confirmation()!;
    expect(c).toHaveFocus();
    expect(within(c).getByText(TOKENS_TEXT)).toBeInTheDocument();
    expect(within(c).getByRole('link', { name: BRIEF.name })).toHaveAttribute('href', `#/features?doc=${BRIEF.id}`);
    expect(c.querySelector('[data-field="start-approval"]')!.textContent).toBe(OFFERED.approval);
    expect(within(within(c).getByRole('list', { name: 'Covered features' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Nothing Started', 'Planned Row']);
    expect(within(c).getByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(within(c).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
  });

  test('"Cancel" closes it, sends nothing, and gives the focus back to "Start this feature"', async () => {
    const { api, user, confirmation } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(within(confirmation()!).getByRole('button', { name: 'Cancel' }));
    expect(confirmation()).toBeNull();
    expect(screen.getByRole('button', { name: START_LABEL })).toHaveFocus();
    expect(api.startRequests).toEqual([]);
  });

  test('sends exactly {"brief": "<id>"} to the feature\'s address, with the key encoded', async () => {
    const { api, user, startButton } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    const sent = api.requests.filter((r) => r.path.endsWith('/start'));
    expect(sent.map((r) => [r.method, r.path, r.body])).toEqual([['POST', '/api/features/row-5/start', JSON.stringify({ brief: BRIEF.id })]]);
  });

  test('two presses of "Start" make one request', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { api, user, startButton } = setup();
    api.on(async (req) => {
      if (req.path.endsWith('/start')) await held;
      return undefined;
    });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    const b = startButton();
    act(() => {
      b.click();
      b.click();
    });
    await act(async () => release());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.startRequests).toHaveLength(1);
  });

  test('after a lost answer it says so, keeps the confirmation, and a second send sends the same brief and makes one task', async () => {
    let calls = 0;
    const { api, user, startButton, confirmation } = setup({
      options: {
        start: () => {
          calls += 1;
          if (calls === 1) throw new TypeError('Failed to fetch');
          return undefined;
        },
      },
    });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    expect(await within(confirmation()!).findByRole('alert')).toHaveTextContent(START_LOST);
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.startRequests.map((r) => r.body)).toEqual([{ brief: BRIEF.id }, { brief: BRIEF.id }]);
  });

  test("after a refusal it shows Core's sentence and keeps the confirmation open", async () => {
    const { user, startButton, confirmation } = setup({
      options: { start: () => ({ status: 409, body: { error: 'BRIEF_CHANGED', message: 'The build brief of this feature has changed. Read it again.' } }) },
    });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    expect(await within(confirmation()!).findByRole('alert')).toHaveTextContent('The build brief of this feature has changed. Read it again.');
    expect(screen.queryByText(REQUESTED_TEXT)).toBeNull();
    expect(startButton()).toBeEnabled();
  });

  test.each([
    ['a refusal', () => ({ status: 409, body: { error: 'BRIEF_CHANGED', message: 'Changed.' } })],
    ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on "Start" again, although a browser takes it from a disabled button', async (_, answer) => {
    const { user, startButton, confirmation } = setup({
      options: {
        start: () => {
          // jsdom leaves the focus on a disabled button; a browser does not.
          (document.activeElement as HTMLElement).blur();
          return answer();
        },
      },
    });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    await within(confirmation()!).findByRole('alert');
    await waitFor(() => expect(startButton()).toHaveFocus());
  });

  test('a GateError shows nothing here', async () => {
    const { user, startButton, confirmation } = setup({ options: { start: () => ({ status: 401, body: { error: 'not signed in' } }) } });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    await waitFor(() => expect(startButton()).toBeEnabled());
    expect(within(confirmation()!).queryByRole('alert')).toBeNull();
  });

  test('a changed start while it is open changes nothing that it shows, and it sends the brief that it showed', async () => {
    const { api, user, rerender, confirmation, startButton } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    rerender({ ...OFFERED, brief: { id: 'other', name: 'other-brief.md' }, approval: 'Other words.', covers: [{ key: 'row-9', name: 'Other' }] });
    const c = confirmation()!;
    expect(within(c).getByRole('link', { name: BRIEF.name })).toBeInTheDocument();
    expect(within(c).queryByText('Other words.')).toBeNull();
    expect(within(c).queryByText('Other')).toBeNull();
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.startRequests).toEqual([{ key: 'row-5', body: { brief: BRIEF.id } }]);
  });
});

describe('after the start (REQ-16)', () => {
  test('shows "The stories are requested." with the link to the task, moves the focus there, and announces the task', async () => {
    const announced: WorkItem[] = [];
    const off = onWorkItemChanged((item) => announced.push(item));
    const { api, user, startButton, onReadAgain } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    const done = await screen.findByRole('status');
    expect(done).toHaveTextContent(REQUESTED_TEXT);
    expect(within(done).getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', `#/features?item=${TASK.id}`);
    await waitFor(() => expect(done).toHaveFocus());
    await waitFor(() => expect(announced.map((i) => i.id)).toEqual([TASK.id]));
    expect(api.requests.some((r) => r.method === 'GET' && r.path === `/api/work-items/${TASK.id}`)).toBe(true);
    expect(onReadAgain).not.toHaveBeenCalled();
    off();
  });

  test('when the read of the task fails, the start still counts as made and the feature is read again', async () => {
    const { user, startButton, onReadAgain } = setup({ options: { workItems: [] } });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    await waitFor(() => expect(onReadAgain).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toHaveTextContent(REQUESTED_TEXT);
  });

  test('the sentence and its link stay when the feature is now in progress', async () => {
    const { user, startButton, rerender } = setup();
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    rerender({ ...START_NOT_OFFERED, missing: 'The stories are requested.', task: TASK.id });
    expect(screen.getByRole('status')).toHaveTextContent(REQUESTED_TEXT);
    expect(screen.getByRole('link', { name: TASK_LINK_TEXT })).toBeInTheDocument();
  });
});

describe('the width (REQ-16)', () => {
  test('long names, an approval without spaces and paths wrap at 360 pixels', async () => {
    const long = 'A'.repeat(300);
    const { user, confirmation } = setup({ start: { ...OFFERED, brief: { id: BRIEF.id, name: `strategy/${long}/brief.md` }, approval: long, covers: [{ key: 'k', name: long }] } });
    await user.click(screen.getByRole('button', { name: START_LABEL }));
    const c = confirmation()!;
    expect(c).toHaveClass('min-w-0');
    expect(c.querySelector('[data-field="start-approval"]')).toHaveClass('min-w-0', 'break-words');
    expect(within(c).getByRole('link', { name: /brief\.md$/ }).parentElement).toHaveClass('min-w-0', 'break-words');
    expect(c.querySelector('[data-covered="k"]')).toHaveClass('min-w-0', 'break-words');
  });
});

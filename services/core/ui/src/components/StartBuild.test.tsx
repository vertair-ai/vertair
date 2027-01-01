import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BuildStart } from '../platform/buildBriefs';
import { onWorkItemChanged, type WorkItem } from '../platform/workItems';
import { BUILD_START_NOT_APPROVED, mockApi, type MockOptions } from '../testing/mockApi';
import { NO_STATE, NO_STATUS, REQUESTED_TEXT, START_LABEL, START_LOST, StartBuild, TASK_LINK_TEXT, TOKENS_TEXT } from './StartBuild';

// Reshape Features REQ-16, the start: the control on the page of a build brief, against the mocked Core.

const BRIEF = '11111111-2222-5333-8444-555555555555';
const OFFERED: BuildStart = {
  offered: true,
  missing: null,
  approval: 'Approved by Vertair Manager, December 30, 2026.',
  covers: [
    { key: 'row-5', name: 'Nothing Started', state: 'planned', status: 'Audited' },
    { key: 'row-10', name: 'Planned Row', state: 'planned', status: 'Ready for Audit' },
  ],
  task: null,
};
const TASK: WorkItem = {
  id: `task-${BRIEF}`,
  project: 'vertair-source',
  type: 'task',
  display_name: 'Write the stories',
  status: 'ready',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
};
const CHANGED = 'The features of this build brief changed. Check the list and press again.';

function setup({ start = OFFERED as BuildStart | (() => BuildStart), options = {} as MockOptions } = {}) {
  const read = typeof start === 'function' ? start : () => start;
  const api = mockApi({ workItems: [TASK], buildStart: () => read(), ...options });
  const user = userEvent.setup();
  const props = { briefId: BRIEF, itemLink: (id: string) => `#/documents?item=${id}`, featureLink: (key: string) => `#/features?open=${key}` };
  const view = render(<StartBuild {...props} reads={0} />);
  const readAgain = (reads: number) => view.rerender(<StartBuild {...props} reads={reads} />);
  const confirmation = () => document.querySelector<HTMLElement>('[data-field="start-confirmation"]');
  const startButton = () => within(confirmation()!).getByRole('button', { name: 'Start' });
  const reads = () => api.requests.filter((r) => r.method === 'GET' && r.path === `/api/build-briefs/${BRIEF}/start`).length;
  const opened = async () => {
    await user.click(await screen.findByRole('button', { name: START_LABEL }));
    return confirmation()!;
  };
  return { api, user, readAgain, confirmation, startButton, reads, opened };
}

describe('what shows (REQ-16)', () => {
  test('offered: each covered feature as a link with its state and status, then "Start this build"', async () => {
    setup();
    expect(await screen.findByRole('button', { name: START_LABEL })).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Covered features' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Nothing Started — Planned, Audited', 'Planned Row — Planned, Ready for Audit']);
    expect(within(list).getByRole('link', { name: 'Nothing Started' })).toHaveAttribute('href', '#/features?open=row-5');
    expect(within(list).getByRole('link', { name: 'Planned Row' })).toHaveAttribute('href', '#/features?open=row-10');
    expect(document.querySelector('[data-field="start-missing"]')).toBeNull();
  });

  test('a null state or status shows as "No state" and "No status"', async () => {
    setup({ start: { ...OFFERED, offered: false, missing: 'These specifications are not ready to build: X (no status)', covers: [{ key: 'x', name: 'X', state: null, status: null }] } });
    const item = await screen.findByText('X');
    expect(item.closest('li')).toHaveTextContent(`X — ${NO_STATE}, ${NO_STATUS}`);
  });

  test('not offered: the sentence and no button; with a task, the link to it follows the sentence', async () => {
    setup({ start: { ...OFFERED, offered: false, missing: 'The stories of this build brief are already requested.', task: 'task-1' } });
    const missing = await screen.findByText(/already requested/);
    expect(missing).toHaveAttribute('data-field', 'start-missing');
    expect(within(missing).getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', '#/documents?item=task-1');
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
  });

  test('not offered without a task: the sentence only', async () => {
    setup({ start: BUILD_START_NOT_APPROVED });
    expect(await screen.findByText(BUILD_START_NOT_APPROVED.missing!)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  test('a failed read shows its sentence and no button', async () => {
    setup({ options: { buildStart: () => ({ status: 503, body: { error: 'UNAVAILABLE', message: 'The library cannot be read now.' } }) } });
    expect(await screen.findByRole('alert')).toHaveTextContent('The library cannot be read now.');
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
  });
});

describe('the confirmation (REQ-16)', () => {
  test('says the sentence, quotes the approval and lists every covered feature; the focus moves to it', async () => {
    const { opened } = setup();
    const c = await opened();
    expect(c).toHaveFocus();
    expect(within(c).getByText(TOKENS_TEXT)).toBeInTheDocument();
    expect(c.querySelector('[data-field="start-approval"]')!.textContent).toBe(OFFERED.approval);
    expect(within(within(c).getByRole('list', { name: 'Features to start' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Nothing Started', 'Planned Row']);
    expect(within(c).getByRole('button', { name: 'Start' })).toBeInTheDocument();
    expect(within(c).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
  });

  test('"Cancel" closes it, sends nothing, and gives the focus back to "Start this build"', async () => {
    const { api, user, confirmation, opened } = setup();
    const c = await opened();
    await user.click(within(c).getByRole('button', { name: 'Cancel' }));
    expect(confirmation()).toBeNull();
    expect(screen.getByRole('button', { name: START_LABEL })).toHaveFocus();
    expect(api.buildStartRequests).toEqual([]);
  });

  test('sends exactly {"features": [<keys>]} to the brief\'s address', async () => {
    const { api, user, startButton, opened } = setup();
    await opened();
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    const sent = api.requests.filter((r) => r.method === 'POST');
    expect(sent.map((r) => [r.path, r.body])).toEqual([[`/api/build-briefs/${BRIEF}/start`, JSON.stringify({ features: ['row-5', 'row-10'] })]]);
  });

  test('two presses of "Start" make one request', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { api, startButton, opened } = setup();
    api.on(async (req) => {
      if (req.method === 'POST') await held;
      return undefined;
    });
    await opened();
    const b = startButton();
    act(() => {
      b.click();
      b.click();
    });
    await act(async () => release());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.buildStartRequests).toHaveLength(1);
  });

  test('after a lost answer it says so, keeps the confirmation, and a second send sends the same keys and makes one task', async () => {
    let calls = 0;
    const { api, user, startButton, confirmation, opened } = setup({
      options: {
        startBuild: () => {
          calls += 1;
          if (calls === 1) throw new TypeError('Failed to fetch');
          return undefined;
        },
      },
    });
    await opened();
    await user.click(startButton());
    expect(await within(confirmation()!).findByRole('alert')).toHaveTextContent(START_LOST);
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.buildStartRequests.map((r) => r.body)).toEqual([{ features: ['row-5', 'row-10'] }, { features: ['row-5', 'row-10'] }]);
  });

  test('after a lost answer the focus is on "Start" again, although a browser takes it from a disabled button', async () => {
    const { user, startButton, confirmation, opened } = setup({
      options: {
        startBuild: () => {
          // jsdom leaves the focus on a disabled button; a browser does not.
          (document.activeElement as HTMLElement).blur();
          throw new TypeError('Failed to fetch');
        },
      },
    });
    await opened();
    await user.click(startButton());
    await within(confirmation()!).findByRole('alert');
    await waitFor(() => expect(startButton()).toHaveFocus());
  });

  test("BRIEF_CHANGED: Core's sentence shows, the confirmation closes, the start is read again and the next confirmation lists the present features", async () => {
    let now: BuildStart = OFFERED;
    const { api, user, startButton, confirmation, opened, reads } = setup({
      start: () => now,
      options: {
        startBuild: () => {
          now = { ...OFFERED, covers: [...OFFERED.covers, { key: 'row-11', name: 'Added Row', state: 'planned', status: 'Audited' }] };
          return { status: 409, body: { error: 'BRIEF_CHANGED', message: CHANGED } };
        },
      },
    });
    await opened();
    const before = reads();
    await user.click(startButton());
    const refusal = await screen.findByText(CHANGED);
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(confirmation()).toBeNull();
    expect(screen.queryByText(REQUESTED_TEXT)).toBeNull();
    expect(await screen.findByRole('link', { name: 'Added Row' })).toBeInTheDocument();
    expect(reads()).toBe(before + 1);
    const c = await opened();
    expect(within(within(c).getByRole('list', { name: 'Features to start' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Nothing Started', 'Planned Row', 'Added Row']);
    expect(api.buildStartRequests).toHaveLength(1);
  });

  test('a refusal that the next read gives as `missing` shows once, and keeps the focus', async () => {
    let now: BuildStart = OFFERED;
    const said = 'These specifications are not ready to build: Planned Row (WIP)';
    const { user, startButton, opened } = setup({
      start: () => now,
      options: {
        startBuild: () => {
          now = { ...OFFERED, offered: false, missing: said };
          return { status: 409, body: { error: 'NOT_OFFERED', message: said } };
        },
      },
    });
    await opened();
    await user.click(startButton());
    await waitFor(() => expect(document.querySelector('[data-field="start-missing"]')).not.toBeNull());
    expect(screen.getAllByText(said)).toHaveLength(1);
    expect(screen.getByText(said)).toHaveFocus();
  });

  test('a new value of `reads` takes the refusal away', async () => {
    const { user, readAgain, startButton, opened, reads } = setup({ options: { startBuild: () => ({ status: 409, body: { error: 'BRIEF_CHANGED', message: CHANGED } }) } });
    await opened();
    await user.click(startButton());
    await screen.findByText(CHANGED);
    await waitFor(() => expect(reads()).toBe(2));
    expect(screen.getByText(CHANGED)).toBeInTheDocument();
    readAgain(1);
    await waitFor(() => expect(reads()).toBe(3));
    expect(screen.queryByText(CHANGED)).toBeNull();
    expect(screen.getByRole('button', { name: START_LABEL })).toBeInTheDocument();
  });

  test('a GateError shows nothing here', async () => {
    const { startButton, confirmation, opened, user } = setup({ options: { startBuild: () => ({ status: 401, body: { error: 'not signed in' } }) } });
    await opened();
    await user.click(startButton());
    await waitFor(() => expect(startButton()).toBeEnabled());
    expect(within(confirmation()!).queryByRole('alert')).toBeNull();
  });

  test('a read while it is open changes nothing that it shows, and it sends the keys that it showed', async () => {
    let now: BuildStart = OFFERED;
    const { api, user, readAgain, confirmation, startButton, opened, reads } = setup({ start: () => now });
    await opened();
    now = { ...OFFERED, approval: 'Other words.', covers: [{ key: 'row-9', name: 'Other', state: 'planned', status: 'Audited' }] };
    readAgain(1);
    await waitFor(() => expect(reads()).toBe(2));
    await screen.findByRole('link', { name: 'Other' });
    const c = confirmation()!;
    expect(within(c).queryByText('Other words.')).toBeNull();
    expect(within(c).queryByText('Other')).toBeNull();
    expect(within(c).getByText('Nothing Started')).toBeInTheDocument();
    await user.click(startButton());
    await screen.findByText(REQUESTED_TEXT);
    expect(api.buildStartRequests).toEqual([{ id: BRIEF, body: { features: ['row-5', 'row-10'] } }]);
  });
});

describe('when it reads (REQ-16)', () => {
  test('once when it mounts, and again at each new value of `reads`', async () => {
    const { readAgain, reads } = setup();
    await screen.findByRole('button', { name: START_LABEL });
    expect(reads()).toBe(1);
    readAgain(1);
    await waitFor(() => expect(reads()).toBe(2));
    readAgain(2);
    await waitFor(() => expect(reads()).toBe(3));
  });

  test('the answer of an earlier read is ignored', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let text = 'First read.';
    const { api, readAgain, reads } = setup({ start: () => ({ ...BUILD_START_NOT_APPROVED, missing: text }) });
    await screen.findByText('First read.');
    let holding = true;
    api.on(async (req) => {
      if (req.method !== 'GET' || !req.path.startsWith('/api/build-briefs/') || !holding) return undefined;
      holding = false;
      await held;
      return { status: 200, body: { ...BUILD_START_NOT_APPROVED, missing: 'Earlier read.' } };
    });
    readAgain(1);
    await waitFor(() => expect(reads()).toBe(2));
    text = 'Later read.';
    readAgain(2);
    expect(await screen.findByText('Later read.')).toBeInTheDocument();
    await act(async () => release());
    expect(screen.getByText('Later read.')).toBeInTheDocument();
    expect(screen.queryByText('Earlier read.')).toBeNull();
  });
});

describe('after the start (REQ-16)', () => {
  test('shows "The stories are requested." with the link to the task, moves the focus there, announces the task and reads again', async () => {
    const announced: WorkItem[] = [];
    const off = onWorkItemChanged((item) => announced.push(item));
    const { api, user, startButton, opened, reads } = setup();
    await opened();
    const before = reads();
    await user.click(startButton());
    const done = await screen.findByRole('status');
    expect(done).toHaveTextContent(REQUESTED_TEXT);
    expect(within(done).getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', `#/documents?item=${TASK.id}`);
    await waitFor(() => expect(done).toHaveFocus());
    await waitFor(() => expect(announced.map((i) => i.id)).toEqual([TASK.id]));
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(api.requests.some((r) => r.method === 'GET' && r.path === `/api/work-items/${TASK.id}`)).toBe(true);
    off();
  });

  test('when the read of the task fails, the start still counts as made', async () => {
    const { user, startButton, opened } = setup({ options: { workItems: [] } });
    await opened();
    await user.click(startButton());
    expect(await screen.findByRole('status')).toHaveTextContent(REQUESTED_TEXT);
    expect(screen.queryByRole('button', { name: START_LABEL })).toBeNull();
  });
});

describe('the width (REQ-16)', () => {
  test('long names and an approval without spaces wrap at 360 pixels', async () => {
    const long = 'A'.repeat(300);
    const { opened } = setup({ start: { ...OFFERED, approval: long, covers: [{ key: 'k', name: long, state: 'planned', status: 'Audited' }] } });
    const c = await opened();
    expect(c).toHaveClass('min-w-0');
    expect(c.querySelector('[data-field="start-approval"]')).toHaveClass('min-w-0', 'break-words');
    expect(c.querySelector('[data-confirmed="k"]')).toHaveClass('min-w-0', 'break-words');
    expect(document.querySelector('[data-covered="k"]')).toHaveClass('min-w-0', 'break-words');
  });
});

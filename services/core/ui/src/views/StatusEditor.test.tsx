import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onGate, setCsrfToken, type Gate } from '../platform/api';
import { mockApi, type MockApi } from '../testing/mockApi';
import { MINIMUM, mockWorkflow, type MockWorkflowOptions } from './workflow/mockWorkflow';
import { StatusEditor } from './StatusEditor';

/**
 * The editor of a project's own statuses (Workflow View REQ-05, in Tasks by R5), against the stand-in for Core's
 * status routes (mockWorkflow). The cases are those of the Workflow page's editor.
 */

const ITEMS = [
  { project: 'alpha', status: 'ready' },
  { project: 'alpha', status: 'in-qa' },
  { project: 'beta', status: 'ready' },
];

function setup(options: MockWorkflowOptions = {}, project = 'alpha') {
  setCsrfToken('tok');
  const api = mockApi();
  const core = mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS, ...options });
  const onChanged = vi.fn();
  const user = userEvent.setup();
  const view = render(<StatusEditor project={project} onChanged={onChanged} />);
  return { api, core, user, onChanged, view };
}

const listed = () => [...document.querySelectorAll('[data-custom]')].map((n) => n.getAttribute('data-custom'));
const written = (api: MockApi) => api.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/projects'));
const ready = () => screen.findByRole('heading', { name: 'Custom statuses' });

afterEach(() => setCsrfToken(''));

test('lists the custom statuses and says, with a link to the Lifecycle tab, that it shows the moves', async () => {
  const { api } = setup();
  await ready();
  expect(listed()).toEqual(['in-qa']);
  const region = screen.getByRole('region', { name: 'Statuses' });
  expect(region).toHaveTextContent('The Lifecycle tab shows how items move from one status to the next.');
  expect(within(region).getByRole('link', { name: 'The Lifecycle tab' })).toHaveAttribute('href', '#/graph?tab=lifecycle');
  expect(within(screen.getByRole('combobox', { name: 'Baseline of in-qa' })).getAllByRole('option').map((o) => o.textContent)).toEqual(MINIMUM);
  expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
  for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
});

test('a project with no custom status says so', async () => {
  setup({}, 'beta');
  await ready();
  expect(screen.getByText('This project declares no custom status.')).toBeInTheDocument();
  expect(listed()).toEqual([]);
});

test('adds, changes and removes a custom status, reading again and calling onChanged after each', async () => {
  const { api, core, user, onChanged } = setup();
  await ready();
  await user.type(screen.getByRole('textbox', { name: 'New status' }), 'in-uat');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Baseline' }), 'in-progress');
  await user.click(screen.getByRole('button', { name: 'Add status' }));
  await waitFor(() => expect(listed()).toContain('in-uat'));
  let w = written(api);
  expect(w[0].method).toBe('PUT');
  expect(w[0].path).toBe('/api/projects/alpha/statuses/in-uat');
  expect(JSON.parse(String(w[0].body))).toEqual({ baseline: 'in-progress' });
  expect(w[0].headers.get('X-CSRFToken')).toBe('tok');
  expect(screen.getByRole('combobox', { name: 'Baseline of in-uat' })).toHaveValue('in-progress');
  expect(screen.getByRole('textbox', { name: 'New status' })).toHaveValue('');
  expect(onChanged).toHaveBeenCalledTimes(1);

  await user.selectOptions(screen.getByRole('combobox', { name: 'Baseline of in-uat' }), 'done');
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Baseline of in-uat' })).toHaveValue('done'));
  expect(JSON.parse(String(written(api)[1].body))).toEqual({ baseline: 'done' });
  expect(core.customOf('alpha').find((c) => c.status === 'in-uat')?.baseline).toBe('done');
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));

  await user.click(screen.getByRole('button', { name: 'Remove in-uat' }));
  await waitFor(() => expect(listed()).not.toContain('in-uat'));
  w = written(api);
  expect(w[2].method).toBe('DELETE');
  expect(w[2].path).toBe('/api/projects/alpha/statuses/in-uat');
  expect(core.customOf('alpha').map((c) => c.status)).toEqual(['in-qa']);
  expect(onChanged).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('alert')).toBeNull();
});

test("shows Core's 409 text for a removal an item blocks, keeps the status, and does not call onChanged", async () => {
  const { user, onChanged } = setup();
  await ready();
  await user.click(screen.getByRole('button', { name: 'Remove in-qa' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('1 work item of alpha carry in-qa; move them first.');
  expect(listed()).toContain('in-qa');
  expect(onChanged).not.toHaveBeenCalled();
});

test("shows Core's 409 text for a project that is not in local mode", async () => {
  const { user } = setup({ mode: { alpha: 'managed' } });
  await ready();
  await user.type(screen.getByRole('textbox', { name: 'New status' }), 'in-uat');
  await user.click(screen.getByRole('button', { name: 'Add status' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Project alpha is in managed mode; edit its statuses in the admin.');
});

test("shows Core's 400 text for a status Core refuses", async () => {
  const { user, onChanged } = setup();
  await ready();
  await user.type(screen.getByRole('textbox', { name: 'New status' }), 'done');
  await user.click(screen.getByRole('button', { name: 'Add status' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('done is not a valid custom status name.');
  expect(onChanged).not.toHaveBeenCalled();
});

test("a write Core answers 403 without a coded message goes to the page's gate with Core's text, not to the editor", async () => {
  const { user, core, onChanged } = setup();
  await ready();
  const gates: Gate[] = [];
  const off = onGate((g) => gates.push(g));
  core.state.forbidWrites = true;
  await user.click(screen.getByRole('button', { name: 'Remove in-qa' }));
  await waitFor(() => expect(gates).toHaveLength(1));
  off();
  // A 403 without a coded message is the session's own refusal (platform/api.ts gateOf): the shell's gate shows it.
  expect(gates[0]).toEqual({ kind: 'forbidden', error: 'You lack the permission to change a project status.' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(listed()).toContain('in-qa');
  expect(onChanged).not.toHaveBeenCalled();
});

test('after a quick project switch, the first project\'s late read does not replace the second project\'s list', async () => {
  setCsrfToken('tok');
  const api = mockApi();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let heldOnce = false;
  api.on(async (req) => {
    if (req.method === 'GET' && req.path === '/api/projects/alpha/statuses' && !heldOnce) {
      heldOnce = true;
      await held;
    }
    return undefined;
  });
  mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS });
  const { rerender } = render(<StatusEditor project="alpha" />);
  await waitFor(() => expect(heldOnce).toBe(true));
  rerender(<StatusEditor project="beta" />);
  await screen.findByText('This project declares no custom status.');
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(listed()).toEqual([]);
  expect(screen.getByText('This project declares no custom status.')).toBeInTheDocument();
});

test('a write begun on one project does not redraw the editor after a switch to another project', async () => {
  setCsrfToken('tok');
  const api = mockApi();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let heldPut = false;
  api.on(async (req) => {
    if (req.method === 'PUT' && req.path === '/api/projects/alpha/statuses/in-uat') {
      heldPut = true;
      await held;
    }
    return undefined;
  });
  mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS });
  const onChanged = vi.fn();
  const user = userEvent.setup();
  const { rerender } = render(<StatusEditor project="alpha" onChanged={onChanged} />);
  await ready();
  await user.type(screen.getByRole('textbox', { name: 'New status' }), 'in-uat');
  await user.click(screen.getByRole('button', { name: 'Add status' }));
  await waitFor(() => expect(heldPut).toBe(true));
  rerender(<StatusEditor project="beta" onChanged={onChanged} />);
  await screen.findByText('This project declares no custom status.');
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(listed()).toEqual([]);
  expect(screen.getByText('This project declares no custom status.')).toBeInTheDocument();
  // The write itself succeeded, so the caller still hears of it.
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(api.requests.filter((r) => r.method === 'GET' && r.path === '/api/projects/alpha/statuses')).toHaveLength(1);
});

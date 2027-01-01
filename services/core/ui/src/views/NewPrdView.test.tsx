import { screen, waitFor } from '@testing-library/react';
import { mockApi, renderApp, type Recorded } from '../testing/mockApi';
import { newRequestId, proposedFolder, slugOf, type PrdRequestProject } from '../platform/prdRequests';
import { LOST } from './NewPrdView';

const PROJECTS: PrdRequestProject[] = [
  // Its last PRD is strategy/prds/billing/PRD.md, so Core proposes the folder above billing.
  { project: 'alpha', folder: 'alpha/strategy/prds', repository: 'alpha', reason: null },
  // Its repository has no PRD.
  { project: 'beta', folder: 'beta/prds', repository: 'beta', reason: null },
  // No library repository has its name.
  { project: 'gamma', folder: null, repository: null, reason: null },
  { project: 'delta', folder: 'delta/prds', repository: 'delta', reason: { error: 'AGENT_NOT_ENABLED', message: 'The PM drafting agent is not enabled for delta.' } },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Opens the form with the four projects, and records each request sent; `answer` scripts Core's answer to a request. */
async function open(hash = '#/new-prd', answer?: (req: Recorded) => { status: number; body?: unknown } | undefined) {
  const api = mockApi();
  const sent: Record<string, string>[] = [];
  api.on((req) => {
    if (req.method === 'GET' && req.path === '/api/prd-requests/projects') return { status: 200, body: PROJECTS };
    if (req.method === 'POST' && req.path === '/api/prd-requests') {
      sent.push(JSON.parse(req.body as string));
      return answer?.(req) ?? { status: 201, body: { stepItem: 'step-1', draftingTask: 'task-1' } };
    }
    return undefined;
  });
  const user = renderApp(hash);
  await screen.findByRole('form', { name: 'New PRD' });
  return { api, user, sent };
}

const projectField = () => screen.getByLabelText('Project');
const titleField = () => screen.getByLabelText('Title');
const folderField = () => screen.getByLabelText('Folder');
const briefField = () => screen.getByLabelText('Brief');
const save = () => screen.getByRole('button', { name: 'Save' });

describe('the folder proposal', () => {
  test('lower case, every run of other characters as one hyphen, no hyphen at either end', () => {
    expect(slugOf('Work, in the UI!')).toBe('work-in-the-ui');
    expect(slugOf('  --Ünïcode  & 2026 plan__  ')).toBe('n-code-2026-plan');
    expect(slugOf('!!!')).toBe('');
    expect(proposedFolder('alpha/strategy/prds', 'Work, in the UI!')).toBe('alpha/strategy/prds/work-in-the-ui');
    expect(proposedFolder('alpha/strategy/prds', '¿?')).toBe('alpha/strategy/prds');
  });

  test('a request id is a version 4 UUID, new each time', () => {
    const a = newRequestId();
    expect(a).toMatch(UUID);
    expect(newRequestId()).not.toBe(a);
  });
});

describe('the New PRD form', () => {
  test('four labelled fields and one Save, with the sentence beside Brief', async () => {
    await open();
    expect(projectField()).toHaveValue('alpha');
    for (const f of [projectField(), titleField(), folderField(), briefField()]) expect(f).toBeInTheDocument();
    expect(briefField()).toHaveAccessibleDescription('Write what the PRD should cover, in your own words.');
    expect(screen.getAllByRole('button', { name: 'Save' })).toHaveLength(1);
  });

  test('Folder follows the title until the person edits it, then keeps the edit', async () => {
    const { user } = await open();
    expect(folderField()).toHaveValue('alpha/strategy/prds');
    await user.type(titleField(), 'Work, in the UI!');
    expect(folderField()).toHaveValue('alpha/strategy/prds/work-in-the-ui');
    await user.selectOptions(projectField(), 'beta');
    expect(folderField()).toHaveValue('beta/prds/work-in-the-ui');
    await user.clear(folderField());
    await user.type(folderField(), 'beta/elsewhere');
    await user.type(titleField(), ' again');
    expect(folderField()).toHaveValue('beta/elsewhere');
  });

  test('a project without a repository proposes nothing, says why, and keeps Save', async () => {
    const { user } = await open('#/new-prd?project=gamma');
    expect(projectField()).toHaveValue('gamma');
    await user.type(titleField(), 'Work, in the UI!');
    expect(folderField()).toHaveValue('');
    expect(folderField()).toHaveAccessibleDescription(/No library repository has the name gamma\. Name a folder in a library repository/);
    expect(save()).toBeInTheDocument();
  });

  test('a project with a reason shows it in plain words and offers no Save', async () => {
    const { user } = await open();
    await user.selectOptions(projectField(), 'delta');
    expect(screen.getByRole('alert')).toHaveTextContent('A PRD cannot be requested for delta: The PM drafting agent is not enabled for delta.');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  test("Save sends the four fields with the form's id, then opens the project's task view with the drafting task", async () => {
    const { user, sent } = await open('#/new-prd?project=beta');
    expect(save()).toBeDisabled();
    await user.type(titleField(), 'Work, in the UI!');
    await user.type(briefField(), 'Cover the form.\nAnd the panel.');
    await user.click(save());
    await waitFor(() => expect(window.location.hash).toBe('#/tasks?project=beta&item=task-1'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ id: sent[0].id, project: 'beta', title: 'Work, in the UI!', folder: 'beta/prds/work-in-the-ui', brief: 'Cover the form.\nAnd the panel.' });
    expect(sent[0].id).toMatch(UUID);
  });

  test('after a lost answer, a second Save sends the same id, so Core keeps one request', async () => {
    let calls = 0;
    const { user, sent } = await open('#/new-prd', () => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return { status: 200, body: { stepItem: 'step-1', draftingTask: 'task-1' } };
    });
    await user.type(titleField(), 'Work, in the UI!');
    await user.type(briefField(), 'Cover the form.');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(LOST);
    expect(titleField()).toHaveValue('Work, in the UI!');
    await user.click(save());
    await waitFor(() => expect(window.location.hash).toBe('#/tasks?project=alpha&item=task-1'));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    // Core's rule: the same id with the same values is one request.
    expect(new Set(sent.map((s) => s.id)).size).toBe(1);
  });

  test("a refusal shows Core's message and keeps every field", async () => {
    const { user } = await open('#/new-prd', () => ({ status: 400, body: { error: 'BAD_FOLDER', message: 'alpha/strategy/prds/x already holds a PRD.' } }));
    await user.type(titleField(), 'X');
    await user.type(briefField(), 'Brief text.');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('alpha/strategy/prds/x already holds a PRD.');
    expect(window.location.hash).toBe('#/new-prd');
    expect(projectField()).toHaveValue('alpha');
    expect(titleField()).toHaveValue('X');
    expect(folderField()).toHaveValue('alpha/strategy/prds/x');
    expect(briefField()).toHaveValue('Brief text.');
  });

  test.each([
    ['a refusal', (): { status: number; body?: unknown } => ({ status: 400, body: { error: 'BAD_FOLDER', message: 'alpha/strategy/prds/x already holds a PRD.' } })],
    ['a lost answer', (): { status: number; body?: unknown } => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on Save again, although a browser takes it from a disabled button', async (_, answer) => {
    const { user } = await open('#/new-prd', () => {
      // jsdom leaves the focus on a disabled button; a browser does not.
      (document.activeElement as HTMLElement).blur();
      return answer();
    });
    await user.type(titleField(), 'X');
    await user.type(briefField(), 'Brief text.');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toHaveFocus());
  });

  test('a person who moved to another control while the request ran keeps the focus there', async () => {
    const { user } = await open('#/new-prd', () => {
      titleField().focus();
      return { status: 400, body: { error: 'BAD_FOLDER', message: 'alpha/strategy/prds/x already holds a PRD.' } };
    });
    await user.type(titleField(), 'X');
    await user.type(briefField(), 'Brief text.');
    await user.click(save());
    await screen.findByRole('alert');
    await waitFor(() => expect(save()).toBeEnabled());
    expect(titleField()).toHaveFocus();
  });

  test('at 360 pixels nothing is wider than the form: every field fills its column and may shrink', async () => {
    await open();
    for (const f of [projectField(), titleField(), folderField(), briefField()]) expect(f).toHaveClass('w-full', 'min-w-0');
    const form = screen.getByRole('form', { name: 'New PRD' });
    expect(form).toHaveClass('min-w-0');
    expect(form.parentElement).toHaveClass('w-full', 'min-w-0', 'max-w-[40rem]', 'px-4');
    // The long texts wrap instead of pushing the width.
    expect(screen.getByText(/Write what the PRD should cover/).closest('div')).toHaveClass('min-w-0');
  });
});

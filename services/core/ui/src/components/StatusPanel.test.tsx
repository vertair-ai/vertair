import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StatusPanel } from './StatusPanel';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import type { DocumentStatus } from '../platform/library';

/** The keyboard focus around "Set status" (build brief 12, X35), through the document view against the mocked library API. */

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const REF = 'git/library/docs/a.md';
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const files = { [REF]: { bytes: new TextEncoder().encode('Body\n'), id: 'd1', status: status() } };

const panel = () => screen.getByRole('region', { name: 'Facts in Vertair' });
const setButton = () => within(panel()).getByRole('button', { name: 'Set status' });
const blur = () => (document.activeElement as HTMLElement | null)?.blur();

test('the panel does not take the focus when it first shows', async () => {
  await openDocument('', { files });
  expect(setButton()).not.toHaveFocus();
  expect(within(panel()).getByRole('button', { name: 'History' })).not.toHaveFocus();
});

test('after a refusal the focus is on "Set status" again, although a browser takes it from a disabled button', async () => {
  const { user, api } = await openDocument('', { files });
  api.on((req) => {
    // jsdom leaves the focus on a disabled button; a browser does not.
    if (req.method === 'POST') {
      blur();
      return { status: 400, body: { error: 'not-a-specification', message: 'A PRD has no such status.' } };
    }
    if (req.method === 'GET' && req.path.endsWith('/status')) blur();
    return undefined;
  });
  await user.click(setButton());
  expect(await within(panel()).findByRole('alert')).toHaveTextContent('A PRD has no such status.');
  await vi.waitFor(() => expect(setButton()).toBeEnabled());
  await vi.waitFor(() => expect(setButton()).toHaveFocus());
});

test('after a success the focus is on "Set status" again, also when the status read again disables it for a moment', async () => {
  const { user, api } = await openDocument('', { files });
  let posted = false;
  api.on((req) => {
    if (req.method === 'POST') {
      posted = true;
      blur();
    }
    // The view reads the status again, with the button disabled; a browser takes the focus from it once more.
    if (posted && req.method === 'GET' && req.path.endsWith('/status')) blur();
    return undefined;
  });
  await user.selectOptions(within(panel()).getByRole('combobox'), 'WIP');
  await user.click(setButton());
  await vi.waitFor(() => expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
  expect(api.statusSets).toEqual([{ id: 'd1', status: 'WIP' }]);
  await vi.waitFor(() => expect(setButton()).toHaveFocus());
});

test('a person who moved to another control while "Set status" ran keeps the focus there', async () => {
  const { user, api } = await openDocument('', { files });
  const history = () => within(panel()).getByRole('button', { name: 'History' });
  api.on((req) => {
    if (req.method === 'POST') history().focus();
    return undefined;
  });
  await user.selectOptions(within(panel()).getByRole('combobox'), 'WIP');
  await user.click(setButton());
  await vi.waitFor(() => expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
  await vi.waitFor(() => expect(setButton()).toBeEnabled());
  expect(history()).toHaveFocus();
});

describe('the section "Facts in Vertair" on its own (Facts about a Document REQ-11)', () => {
  const show = (s: DocumentStatus | null, facts: DocumentStatus | null = s) =>
    render(<StatusPanel status={s} refusal={null} busy={false} onSet={() => undefined} facts={facts} onSaveFacts={() => Promise.resolve(true)} />);
  const toggle = () => screen.getByRole('button', { name: /^Facts in Vertair: / });
  const content = () => panel().querySelector('[data-facts-content]')!;

  test('the section has the label "Facts in Vertair" and keeps the status, the choice, "Set status" and "History"', () => {
    show(status());
    expect(screen.queryByRole('region', { name: 'Document status' })).toBeNull();
    expect(within(panel()).getByText('Draft', { selector: '[data-field="status"]' })).toBeInTheDocument();
    expect(within(panel()).getByRole('combobox')).toBeInTheDocument();
    expect(setButton()).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'History' })).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'Edit facts' })).toBeInTheDocument();
  });

  test('the button shows the status, or "No status", and only below 768 pixels', () => {
    const { unmount } = show(status({ status: 'WIP' }));
    expect(toggle()).toHaveTextContent('Facts in Vertair: WIP');
    expect(toggle()).toHaveClass('md:hidden');
    unmount();
    show(status({ status: null }));
    expect(toggle()).toHaveTextContent('Facts in Vertair: No status');
  });

  test('the content starts closed below 768 pixels, is always open from 768 on, and the button opens and closes it', async () => {
    const user = userEvent.setup();
    show(status());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(toggle()).toHaveAttribute('aria-controls', content().id);
    expect(content()).toHaveClass('hidden', 'md:flex');
    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(content()).toHaveClass('flex');
    expect(content()).not.toHaveClass('hidden');
    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(content()).toHaveClass('hidden');
  });

  test('while the status is read again the facts stay, from the last status read', () => {
    show(null, status({ targetVersion: 'v11.1' }));
    expect(panel().querySelector('[data-field="status"]')).toHaveTextContent('…');
    expect(within(panel()).getByText('v11.1')).toBeInTheDocument();
    expect(toggle()).toHaveTextContent('Facts in Vertair: Draft');
  });

  test('the history holds the status, the facts and the governing PRD, the newest first', async () => {
    const user = userEvent.setup();
    const s = {
      ...status({
        statusHistory: [{ previousStatus: 'Draft', newStatus: 'WIP', actor: 'alice', changedAt: '2027-01-01T10:00:00Z' }],
        factHistory: [
          { fact: 'documentIdentifier', previousValue: null, newValue: 'FEATURE-SAMPLE', actor: 'anna', changedAt: '2027-01-01T11:00:00Z' },
          { fact: 'targetVersion', previousValue: 'v11.0', newValue: null, actor: 'bob', changedAt: '2027-01-01T13:00:00Z' },
        ],
      }),
      governingPrdHistory: [{ previousPrd: null, newPrd: 'p1', actor: 'carl', changedAt: '2027-01-01T12:00:00Z' }],
    };
    show(s);
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    const lines = within(within(panel()).getByRole('list', { name: 'Status history' })).getAllByRole('listitem').map((l) => l.textContent);
    const time = (at: string) => new Date(at).toLocaleString();
    expect(lines).toEqual([
      `Target version: none — by bob, ${time('2027-01-01T13:00:00Z')}, previously v11.0`,
      `Governing PRD changed — by carl, ${time('2027-01-01T12:00:00Z')}`,
      `Document ID: FEATURE-SAMPLE — by anna, ${time('2027-01-01T11:00:00Z')}, previously none`,
      `WIP — by alice, ${time('2027-01-01T10:00:00Z')}, previously Draft`,
    ]);
  });

  test('a document without any change shows "No changes."', async () => {
    const user = userEvent.setup();
    show(status());
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    expect(within(panel()).getByRole('list', { name: 'Status history' })).toHaveTextContent(/^No changes\.$/);
  });

  test('a reader without the permission sees the facts without the controls, and a document without any fact shows none', () => {
    const { unmount } = render(<StatusPanel status={status({ targetVersion: 'v11.1' })} refusal={null} busy={false} onSet={() => undefined} facts={status({ targetVersion: 'v11.1' })} />);
    expect(within(panel()).getByText('v11.1')).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: 'Edit facts' })).toBeNull();
    unmount();
    render(<StatusPanel status={status()} refusal={null} busy={false} onSet={() => undefined} facts={status()} />);
    expect(panel().querySelector('dl')).toBeNull();
  });
});

/** The projects beside the type and the status (Shared Library REQ-05, REQ-15). Each library here has a name of its own. */
describe('the projects of the document', () => {
  const prd = (s: Partial<DocumentStatus> = {}) =>
    status({ documentType: 'Major-version PRD', severalProjects: true, projects: ['alpha', 'beta'], projectMissing: false, projectChoices: ['alpha', 'beta', 'gamma'], projectsHistory: [], ...s });
  const spec = (s: Partial<DocumentStatus> = {}) =>
    status({ documentType: 'Feature Specification', severalProjects: true, projects: ['alpha'], projectMissing: false, projectChoices: ['alpha', 'beta'], projectsHistory: [], ...s });
  const shown = () => panel().querySelector('[data-field="projects"]');
  const show = (s: DocumentStatus, onSaveProjects?: (p: string[]) => Promise<boolean>, refusal: string | null = null) =>
    render(<StatusPanel status={s} refusal={refusal} busy={false} onSet={() => undefined} facts={s} onSaveProjects={onSaveProjects} />);
  const choiceNames = () => within(panel()).getAllByRole('checkbox').map((c) => [c.closest('label')!.textContent, (c as HTMLInputElement).checked]);

  test('a PRD shows its projects, the first first, beside the status', () => {
    show(prd(), vi.fn());
    expect(within(panel()).getByText(/^Projects:/)).toBeInTheDocument();
    expect(shown()).toHaveTextContent(/^alpha, beta$/);
  });

  test('a PRD the person can change offers every choice, the chosen in their order, and marks the first', async () => {
    const user = userEvent.setup();
    show(prd(), vi.fn());
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    expect(choiceNames()).toEqual([
      ['alpha', true],
      ['beta', true],
      ['gamma', false],
    ]);
    const first = within(panel()).getByText('(first)');
    expect(first.closest('li')).toHaveTextContent(/^alpha/);
    expect(within(panel()).queryByRole('button', { name: 'Make alpha first' })).toBeNull();
    expect(within(panel()).getByRole('button', { name: 'Make beta first' })).toBeInTheDocument();
  });

  test('exchanging the first project saves the list in its new order', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve(true));
    show(prd(), onSave);
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    const save = within(panel()).getByRole('button', { name: 'Save projects' });
    expect(save).toBeDisabled();
    await user.click(within(panel()).getByRole('button', { name: 'Make beta first' }));
    expect(choiceNames().map(([n]) => n)).toEqual(['beta', 'alpha', 'gamma']);
    await user.click(save);
    expect(onSave).toHaveBeenCalledWith(['beta', 'alpha']);
    // Core took it: the form closes.
    await vi.waitFor(() => expect(within(panel()).queryByRole('button', { name: 'Save projects' })).toBeNull());
  });

  test('a project is added at the end and removed by its box; an empty list cannot be saved', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve(true));
    show(prd(), onSave);
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'gamma' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'alpha' }));
    expect(choiceNames()).toEqual([
      ['beta', true],
      ['gamma', true],
      ['alpha', false],
    ]);
    await user.click(within(panel()).getByRole('checkbox', { name: 'beta' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'gamma' }));
    expect(within(panel()).getByRole('button', { name: 'Save projects' })).toBeDisabled();
    await user.click(within(panel()).getByRole('checkbox', { name: 'alpha' }));
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    expect(onSave).toHaveBeenCalledWith(['alpha']);
  });

  test('a specification of a shared PRD shows one project and offers one choice of the PRD\'s projects', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve(true));
    show(spec(), onSave);
    expect(within(panel()).getByText(/^Project:/)).toBeInTheDocument();
    expect(shown()).toHaveTextContent(/^alpha$/);
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    expect(within(panel()).queryAllByRole('checkbox')).toHaveLength(0);
    const select = within(panel()).getByRole('combobox', { name: 'Project' });
    expect([...(select as HTMLSelectElement).options].map((o) => o.value)).toEqual(['alpha', 'beta']);
    await user.selectOptions(select, 'beta');
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    expect(onSave).toHaveBeenCalledWith(['beta']);
  });

  test('a specification without a project of its PRD shows "project missing", and a choice must be made to save', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve(true));
    show(spec({ projects: [], projectMissing: true }), onSave);
    expect(shown()).toHaveTextContent(/^project missing$/);
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    expect(within(panel()).getByRole('button', { name: 'Save projects' })).toBeDisabled();
    await user.selectOptions(within(panel()).getByRole('combobox', { name: 'Project' }), 'alpha');
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    expect(onSave).toHaveBeenCalledWith(['alpha']);
  });

  test('with projectChoices null the names show without a control', () => {
    show(spec({ projectChoices: null }), vi.fn());
    expect(shown()).toHaveTextContent(/^alpha$/);
    expect(within(panel()).queryByRole('button', { name: 'Change projects' })).toBeNull();
  });

  test('a person without the right sees the names without a control', () => {
    show(prd());
    expect(shown()).toHaveTextContent(/^alpha, beta$/);
    expect(within(panel()).queryByRole('button', { name: 'Change projects' })).toBeNull();
  });

  test('a refusal shows Core\'s message in the panel and keeps the person\'s choice', async () => {
    const user = userEvent.setup();
    const message = 'beta is in use by the specification "Search".';
    const onSave = vi.fn(() => Promise.resolve(false));
    const { rerender } = show(prd(), onSave);
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    await user.click(within(panel()).getByRole('checkbox', { name: 'beta' }));
    await user.click(within(panel()).getByRole('button', { name: 'Save projects' }));
    expect(onSave).toHaveBeenCalledWith(['alpha']);
    rerender(<StatusPanel status={prd()} refusal={message} busy={false} onSet={() => undefined} facts={prd()} onSaveProjects={onSave} />);
    expect(within(panel()).getByRole('alert')).toHaveTextContent(message);
    expect(choiceNames()).toEqual([
      ['alpha', true],
      ['beta', false],
      ['gamma', false],
    ]);
    expect(shown()).toHaveTextContent(/^alpha, beta$/);
  });

  test('a document without a project shows none', () => {
    show(status({ documentType: 'Decision', severalProjects: true, projects: [], projectMissing: false, projectChoices: null }), vi.fn());
    expect(shown()).toBeNull();
    expect(within(panel()).queryByText(/Project/)).toBeNull();
  });

  test('the names are plain text', async () => {
    const user = userEvent.setup();
    const name = '<b>bold</b>';
    show(prd({ projects: [name], projectChoices: [name, 'beta'] }), vi.fn());
    expect(shown()).toHaveTextContent(name);
    expect(panel().querySelector('b')).toBeNull();
    await user.click(within(panel()).getByRole('button', { name: 'Change projects' }));
    expect(within(panel()).getByRole('checkbox', { name })).toBeChecked();
    expect(panel().querySelector('b')).toBeNull();
  });

  test('the history names each change of the projects', async () => {
    const user = userEvent.setup();
    show(prd({ projectsHistory: [{ previous: ['alpha'], new: ['alpha', 'beta'], actor: 'dana', changedAt: '2027-01-01T14:00:00Z' }] }), vi.fn());
    await user.click(within(panel()).getByRole('button', { name: 'History' }));
    const lines = within(within(panel()).getByRole('list', { name: 'Status history' })).getAllByRole('listitem').map((l) => l.textContent);
    expect(lines).toEqual([`Projects: alpha, beta — by dana, ${new Date('2027-01-01T14:00:00Z').toLocaleString()}, previously alpha`]);
  });

  test('with one project the panel shows exactly what it shows without the keys', async () => {
    const user = userEvent.setup();
    const older = status({ projectsHistory: undefined });
    const one = prd({ severalProjects: false, projects: ['alpha'], projectChoices: ['alpha'], projectsHistory: [{ previous: [], new: ['alpha'], actor: 'dana', changedAt: '2027-01-01T14:00:00Z' }] });
    const text = async (s: DocumentStatus) => {
      const { unmount } = show(s, vi.fn());
      await user.click(within(panel()).getByRole('button', { name: 'History' }));
      const t = panel().textContent;
      const controls = within(panel()).queryAllByRole('button').length + within(panel()).queryAllByRole('checkbox').length;
      unmount();
      return { t, controls };
    };
    const before = await text(older);
    const after = await text(one);
    expect(after).toEqual(before);
    expect(after.t).not.toMatch(/alpha|project/i);
  });
});

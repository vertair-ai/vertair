import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { DocumentsByStatus } from './DocumentsByStatus';
import { onGate } from '../platform/api';
import { useDocumentsByStatus, type DocumentsByStatusList, type StatusDocument } from '../platform/documentsByStatus';
import { EMPTY_DOCUMENTS_BY_STATUS, mockApi } from '../testing/mockApi';
import { parseHash } from '../route';

/** The list "By status" (Documents by Status REQ-12, REQ-14), with its reader, against the stub of `GET /api/documents/by-status`. */

const PATH = '/api/documents/by-status';

function Harness({ on = true, onOpen = () => {}, openRef = null }: { on?: boolean; onOpen?: (ref: string) => void; openRef?: string | null }) {
  const { list, failed, reload } = useDocumentsByStatus(on);
  return <DocumentsByStatus list={list} failed={failed} onRetry={reload} onOpen={onOpen} openRef={openRef} />;
}

const spec = (id: string, title: string, patch: Partial<StatusDocument> = {}): StatusDocument => ({
  id,
  ref: `git/library/strategy/${id}.md`,
  title,
  type: 'Feature Specification',
  prdTitle: 'Work in the UI',
  ...patch,
});

/** A list with a document in each of the seven groups but WIP, and two entries in the first group. */
function fullList(): DocumentsByStatusList {
  const docs: Record<string, StatusDocument[]> = {
    Draft: [spec('d1', 'Draft one')],
    WIP: [],
    'Ready for Audit': [spec('r1', 'Ready one'), spec('r2', 'Ready two')],
    Audited: [spec('a1', 'Audited one', { type: 'PRD', prdTitle: null })],
    'In Progress': [spec('p1', 'Progress one')],
    Delivered: [spec('v1', 'Delivered one')],
    'No status': [spec('n1', 'Nothing set', { type: null, prdTitle: null })],
  };
  return {
    attention: [
      {
        document: { id: 'b1', ref: 'git/library/strategy/brief.md', title: 'Work in the UI', type: 'Build Brief' },
        items: [
          { id: 'item-approve', kind: 'approval', name: 'Approve the brief' },
          { id: 'item-decide', kind: 'decision', name: 'Which list first?' },
        ],
      },
      { document: { id: 'r1', ref: 'git/library/strategy/r1.md', title: 'Ready one', type: 'Feature Specification' }, items: [{ id: 'item-review', kind: 'review', name: 'Review the draft' }] },
    ],
    groups: EMPTY_DOCUMENTS_BY_STATUS.groups.map((g) => ({ status: g.status, documents: docs[g.status ?? 'No status'] })),
    failures: [],
  };
}

const group = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name} \\d+$`) });
const reads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path === PATH).length;

test('before the first answer the list says that it reads', async () => {
  const api = mockApi();
  let release: () => void = () => {};
  api.on((req) => (req.path === PATH ? new Promise((resolve) => (release = () => resolve(undefined))) : undefined));
  render(<Harness />);
  expect(screen.getByText('Reading the documents…')).toBeInTheDocument();
  await act(async () => release());
  expect(await screen.findByText('Nothing needs your attention.')).toBeInTheDocument();
  expect(screen.queryByText('Reading the documents…')).not.toBeInTheDocument();
});

test('"Needs your attention" comes first, then the groups in the order of the answer, and an empty group does not show', async () => {
  mockApi({ documentsByStatus: fullList() });
  render(<Harness />);
  await screen.findByText('Needs your attention');
  const headings = [...document.querySelectorAll('h3, [data-group]')].map((e) => (e.tagName === 'H3' ? e.textContent : e.getAttribute('data-group')));
  expect(headings).toEqual(['Needs your attention', 'Draft', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered', 'No status']);
  expect(screen.queryByRole('button', { name: /^WIP/ })).not.toBeInTheDocument();
  expect(screen.queryByText('Every required section is filled. A decision or a spike is still open.')).not.toBeInTheDocument();
});

test('each group shows its name, its number of documents and the line about its meaning', async () => {
  mockApi({ documentsByStatus: fullList() });
  render(<Harness />);
  await screen.findByText('Needs your attention');
  const lines: [string, number, string][] = [
    ['Draft', 1, 'A stub. A required section is missing or empty.'],
    ['Ready for Audit', 2, 'Every required section is filled, and nothing is outstanding.'],
    ['Audited', 1, 'The text has passed its audit and has not changed since.'],
    ['In Progress', 1, 'The work on it has started.'],
    ['Delivered', 1, 'All its work is done.'],
    ['No status', 1, 'Nobody has set a status.'],
  ];
  for (const [name, count, line] of lines) {
    const section = document.querySelector(`[data-group="${name}"]`) as HTMLElement;
    expect(within(section).getByRole('button', { name: `${name} ${count}` })).toBeInTheDocument();
    expect(within(section).getByText(line)).toBeInTheDocument();
  }
});

test('the WIP line is the one of REQ-12 when the group has documents', async () => {
  const list = fullList();
  list.groups[1].documents = [spec('w1', 'Work one')];
  mockApi({ documentsByStatus: list });
  render(<Harness />);
  expect(await screen.findByText('Every required section is filled. A decision or a spike is still open.')).toBeInTheDocument();
});

test('Delivered and No status are closed at first, the others open, and a person can open and close each group', async () => {
  const user = userEvent.setup();
  mockApi({ documentsByStatus: fullList() });
  render(<Harness />);
  await screen.findByText('Needs your attention');
  for (const name of ['Draft', 'Ready for Audit', 'Audited', 'In Progress']) expect(group(name)).toHaveAttribute('aria-expanded', 'true');
  for (const name of ['Delivered', 'No status']) expect(group(name)).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByRole('button', { name: 'Draft one' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Delivered one' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Nothing set' })).not.toBeInTheDocument();

  await user.click(group('Delivered'));
  expect(group('Delivered')).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'Delivered one' })).toBeInTheDocument();
  await user.click(group('Draft'));
  expect(group('Draft')).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { name: 'Draft one' })).not.toBeInTheDocument();
  await user.click(group('Draft'));
  expect(screen.getByRole('button', { name: 'Draft one' })).toBeInTheDocument();
});

test('the open groups survive a new read', async () => {
  const user = userEvent.setup();
  const api = mockApi({ documentsByStatus: fullList });
  const { rerender } = render(<Harness on />);
  await screen.findByText('Needs your attention');
  await user.click(group('Delivered'));
  await user.click(group('Draft'));
  rerender(<Harness on={false} />);
  rerender(<Harness on />);
  await vi.waitFor(() => expect(reads(api)).toBe(2));
  expect(group('Delivered')).toHaveAttribute('aria-expanded', 'true');
  expect(group('Draft')).toHaveAttribute('aria-expanded', 'false');
});

test('the first group shows each title and one word for each item, with the title in the accessible name', async () => {
  window.location.hash = '#/documents?ref=git%2Flibrary%2Fdocs%2Fa.md';
  const onOpen = vi.fn();
  const user = userEvent.setup();
  mockApi({ documentsByStatus: fullList() });
  render(<Harness onOpen={onOpen} />);
  const section = (await screen.findByText('Needs your attention')).closest('section') as HTMLElement;
  const approve = within(section).getByRole('link', { name: 'Approve: Work in the UI' });
  expect(approve).toHaveTextContent('Approve');
  expect(within(section).getByRole('link', { name: 'Decide: Work in the UI' })).toHaveTextContent('Decide');
  expect(within(section).getByRole('link', { name: 'Review: Ready one' })).toHaveTextContent('Review');
  // The word opens the item over the present address, which keeps the open document.
  const route = parseHash(approve.getAttribute('href')!);
  expect(route).toMatchObject({ view: 'documents', ref: 'git/library/docs/a.md', item: 'item-approve' });
  await user.click(approve);
  expect(parseHash(window.location.hash)).toMatchObject({ view: 'documents', ref: 'git/library/docs/a.md', item: 'item-approve' });
  expect(onOpen).not.toHaveBeenCalled();
  // The title opens the document.
  await user.click(within(section).getByRole('button', { name: 'Work in the UI' }));
  expect(onOpen).toHaveBeenCalledWith('git/library/strategy/brief.md');
  expect(screen.queryByText('Nothing needs your attention.')).not.toBeInTheDocument();
});

test('a specification in the first group also stays in its status group', async () => {
  mockApi({ documentsByStatus: fullList() });
  render(<Harness />);
  await screen.findByText('Needs your attention');
  const ready = document.querySelector('[data-group="Ready for Audit"]') as HTMLElement;
  expect(within(ready).getByRole('button', { name: 'Ready one' })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'Ready one' })).toHaveLength(2);
});

test('an empty first group says "Nothing needs your attention."', async () => {
  mockApi();
  render(<Harness />);
  expect(await screen.findByText('Nothing needs your attention.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('a row shows the title, the type and, for a feature specification, the title of its PRD; the rows are sorted by title, then by path', async () => {
  const onOpen = vi.fn();
  const user = userEvent.setup();
  const list = fullList();
  list.groups[0].documents = [
    spec('z', 'beta'),
    spec('b', 'Alpha', { ref: 'git/library/strategy/b.md' }),
    spec('a', 'alpha', { ref: 'git/library/strategy/a.md' }),
    spec('p', 'Gamma', { type: 'PRD', prdTitle: null }),
  ];
  mockApi({ documentsByStatus: list });
  render(<Harness onOpen={onOpen} openRef="git/library/strategy/z.md" />);
  await screen.findByText('Needs your attention');
  const draft = document.querySelector('[data-group="Draft"]') as HTMLElement;
  const rows = [...draft.querySelectorAll('li')];
  expect(rows.map((r) => r.getAttribute('data-document'))).toEqual([
    'git/library/strategy/a.md',
    'git/library/strategy/b.md',
    'git/library/strategy/z.md',
    'git/library/strategy/p.md',
  ]);
  expect(rows[0]).toHaveTextContent('Feature Specification · Work in the UI');
  expect(rows[3]).toHaveTextContent('PRD');
  expect(rows[3]).not.toHaveTextContent('Work in the UI');
  // The open document is marked.
  expect(within(rows[2]).getByRole('button', { name: 'beta' })).toHaveAttribute('aria-current', 'true');
  expect(within(rows[0]).getByRole('button', { name: 'alpha' })).not.toHaveAttribute('aria-current');
  await user.click(within(rows[3]).getByRole('button', { name: 'Gamma' }));
  expect(onOpen).toHaveBeenCalledWith('git/library/strategy/p.md');
});

test('a long title without a space breaks onto the next line and is not cut off', async () => {
  const list = fullList();
  const long = 'x'.repeat(120);
  list.groups[0].documents = [spec('long', long)];
  mockApi({ documentsByStatus: list });
  render(<Harness />);
  const title = await screen.findByText(long);
  expect(title.className).toContain('[overflow-wrap:anywhere]');
  expect(title.className).not.toContain('truncate');
});

test('when the first group could not be read, it says so with "Try again" and never "Nothing needs your attention."', async () => {
  const user = userEvent.setup();
  let answer: DocumentsByStatusList = { ...EMPTY_DOCUMENTS_BY_STATUS, attention: null, failures: [{ part: 'attention', project: null, reason: 'The approvals could not be read.' }] };
  const api = mockApi({ documentsByStatus: () => answer });
  render(<Harness />);
  expect(await screen.findByText('Could not read what needs your attention.')).toBeInTheDocument();
  expect(screen.queryByText('Nothing needs your attention.')).not.toBeInTheDocument();
  answer = EMPTY_DOCUMENTS_BY_STATUS;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Nothing needs your attention.')).toBeInTheDocument();
  expect(reads(api)).toBe(2);
});

test('each failed project is named, and the rest of the list shows', async () => {
  const list = fullList();
  list.failures = [
    { part: 'specifications', project: 'vertair-management', reason: 'git failed.' },
    { part: 'specifications', project: null, reason: 'A file could not be read.' },
  ];
  mockApi({ documentsByStatus: list });
  render(<Harness />);
  expect(await screen.findByText('Could not read the specifications of vertair-management.')).toBeInTheDocument();
  expect(screen.getByText('Could not read the specifications outside the projects’ repositories.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Draft one' })).toBeInTheDocument();
  expect(screen.queryByText('Could not read what needs your attention.')).not.toBeInTheDocument();
});

test('when the request fails, the list says "Could not read the documents." with "Try again", which reads again', async () => {
  const user = userEvent.setup();
  const api = mockApi({ documentsByStatus: fullList() });
  let fail = true;
  api.on((req) => (req.path === PATH && fail ? { status: 500, body: { error: 'boom' } } : undefined));
  render(<Harness />);
  expect(await screen.findByText('Could not read the documents.')).toBeInTheDocument();
  expect(screen.queryByText('Nothing needs your attention.')).not.toBeInTheDocument();
  expect(screen.queryByText('Reading the documents…')).not.toBeInTheDocument();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Draft one' })).toBeInTheDocument();
  expect(screen.queryByText('Could not read the documents.')).not.toBeInTheDocument();
});

test('when a repeated read fails, the earlier list stays and the sentence shows above it', async () => {
  const api = mockApi({ documentsByStatus: fullList() });
  const { rerender } = render(<Harness on />);
  await screen.findByRole('button', { name: 'Draft one' });
  api.on((req) => (req.path === PATH ? { status: 502, body: {} } : undefined));
  rerender(<Harness on={false} />);
  rerender(<Harness on />);
  const sentence = await screen.findByText('Could not read the documents.');
  expect(screen.getByRole('button', { name: 'Draft one' })).toBeInTheDocument();
  expect(sentence.compareDocumentPosition(screen.getByText('Needs your attention')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});

test('a refused session goes the way of the other readers: the page gets the gate, and the list shows no failure', async () => {
  const api = mockApi();
  api.on((req) => (req.path === PATH ? { status: 401, body: { login: '/accounts/login/' } } : undefined));
  const gates: unknown[] = [];
  const off = onGate((g) => gates.push(g));
  render(<Harness />);
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  off();
  expect(gates[0]).toMatchObject({ kind: 'login' });
  expect(screen.queryByText('Could not read the documents.')).not.toBeInTheDocument();
});

test('the reader reads when `on` becomes true and when reload is called, and never by itself', async () => {
  const user = userEvent.setup();
  const api = mockApi({ documentsByStatus: fullList() });
  const { rerender } = render(<Harness on={false} />);
  await new Promise((r) => setTimeout(r, 20));
  expect(reads(api)).toBe(0);
  expect(screen.getByText('Reading the documents…')).toBeInTheDocument();
  rerender(<Harness on />);
  await screen.findByRole('button', { name: 'Draft one' });
  expect(reads(api)).toBe(1);
  rerender(<Harness on />);
  await new Promise((r) => setTimeout(r, 20));
  expect(reads(api)).toBe(1);
  // A reload: the first group's "Try again" calls the same reader.
  api.on((req) => (req.path === PATH ? { status: 200, body: { ...fullList(), attention: null } } : undefined));
  rerender(<Harness on={false} />);
  rerender(<Harness on />);
  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  await vi.waitFor(() => expect(reads(api)).toBe(3));
});

test('only the latest read changes the list', async () => {
  const api = mockApi();
  const releases: (() => void)[] = [];
  let n = 0;
  api.on((req) => {
    if (req.path !== PATH) return undefined;
    const mine = ++n;
    const body = { ...EMPTY_DOCUMENTS_BY_STATUS, attention: mine === 1 ? null : [] };
    return new Promise((resolve) => releases.push(() => resolve({ status: 200, body })));
  });
  const { rerender } = render(<Harness on />);
  rerender(<Harness on={false} />);
  rerender(<Harness on />);
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  await act(async () => releases[1]());
  expect(await screen.findByText('Nothing needs your attention.')).toBeInTheDocument();
  await act(async () => releases[0]());
  expect(screen.queryByText('Could not read what needs your attention.')).not.toBeInTheDocument();
});

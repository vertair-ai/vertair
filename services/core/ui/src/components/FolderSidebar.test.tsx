import { render, screen, within } from '@testing-library/react';
import { FolderSidebar } from './FolderSidebar';
import type { Listing, TreeEntry } from '../platform/library';

/** The projects in the row of a document (Shared Library REQ-05, REQ-15). The library has a name of its own. */

const file = (name: string, e: Partial<Extract<TreeEntry, { type: 'file' }>> = {}): TreeEntry => ({
  name,
  type: 'file',
  ref: `git/shelf/strategy/${name}`,
  id: name,
  documentType: null,
  status: 'Draft',
  ...e,
});

const entries = (): TreeEntry[] => [
  file('shared.md', { documentType: 'Major-version PRD', projects: ['alpha', 'beta'], projectMissing: false }),
  file('spec.md', { documentType: 'Feature Specification', projects: ['beta'], projectMissing: false }),
  file('lost.md', { documentType: 'Feature Specification', projects: [], projectMissing: true }),
  file('note.md', { documentType: 'Decision' }),
  file('plain.md', { id: null, status: undefined }),
];

const listing = (severalProjects: boolean | undefined, tree: TreeEntry[] = entries()): Listing => ({
  git: [{ repo: 'shelf', tree: [{ name: 'strategy', type: 'directory', children: tree }] }],
  artifacts: [],
  ...(severalProjects === undefined ? {} : { severalProjects }),
});

const row = (name: string) => screen.getByText(name).closest('button')!;
const projectsOf = (name: string) => row(name).querySelector('[data-projects]')?.textContent ?? null;

test('with several projects a PRD row shows its projects, the first first, and a specification its one project', () => {
  render(<FolderSidebar listing={listing(true)} currentRef={null} onOpenFile={() => undefined} />);
  expect(projectsOf('shared.md')).toBe('alpha, beta');
  expect(projectsOf('spec.md')).toBe('beta');
  expect(within(row('spec.md')).getByText('Draft')).toBeInTheDocument();
});

test('with several projects a specification without a project of its PRD shows "project missing"', () => {
  render(<FolderSidebar listing={listing(true)} currentRef={null} onOpenFile={() => undefined} />);
  expect(projectsOf('lost.md')).toBe('project missing');
});

test('a row that is neither a PRD nor a specification shows no project', () => {
  render(<FolderSidebar listing={listing(true)} currentRef={null} onOpenFile={() => undefined} />);
  expect(projectsOf('note.md')).toBeNull();
  expect(projectsOf('plain.md')).toBeNull();
});

test('the names are plain text', () => {
  const name = '<i>odd</i>';
  render(<FolderSidebar listing={listing(true, [file('x.md', { documentType: 'Major-version PRD', projects: [name] })])} currentRef={null} onOpenFile={() => undefined} />);
  expect(projectsOf('x.md')).toBe(name);
  expect(row('x.md').querySelector('i')).toBeNull();
});

test.each([false, undefined])('with one project (severalProjects %s) the rows show exactly what they show without the keys', (several) => {
  const older = entries().map((e) => {
    if (e.type !== 'file') return e;
    const { projects: _p, projectMissing: _m, ...rest } = e;
    return rest;
  });
  const { container: a, unmount } = render(<FolderSidebar listing={listing(undefined, older)} currentRef={null} onOpenFile={() => undefined} />);
  const before = a.innerHTML;
  unmount();
  const { container: b } = render(<FolderSidebar listing={listing(several)} currentRef={null} onOpenFile={() => undefined} />);
  expect(b.innerHTML).toBe(before);
  expect(b.textContent).not.toMatch(/alpha|beta|project missing/);
});

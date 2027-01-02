import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { WorkItem } from '../platform/workItems';
import { parseHash, type Route } from '../route';
import { type as typeText } from '../testing/editor';
import { featureDetail, mockApi, openDocument, renderApp, SEEDED_FEATURES } from '../testing/mockApi';
import { useOpenThing, type OpenThing } from './openThing';
import { makeReference, referenceWords, type Reference } from './reference';

// Chat on every page, REQ-07: the page reference that the browser makes, and the layers that report what is open.

const TASK: OpenThing = { kind: 'work-item', id: '4a92', title: 'Repair the search', type: 'task' };
const DOC: OpenThing = { kind: 'document', id: 'prd-ui', title: 'Work in the UI', unsaved: true };
const FEATURE: OpenThing = { kind: 'feature', id: 'row-3', title: 'Features View' };

const ref = (hash: string, open: OpenThing | null = null) => makeReference(parseHash(hash), open);

describe('the reference of each view (REQ-07)', () => {
  it.each<[string, string, Reference]>([
    ['overview', '#/overview', { page: 'Overview', address: '#/overview' }],
    ['tasks', '#/tasks', { page: 'Tasks', address: '#/tasks' }],
    ['tasks, filtered', '#/tasks?project=shop&status=ready', { page: 'Tasks', address: '#/tasks?project=shop&status=ready' }],
    ['features', '#/features', { page: 'Features', address: '#/features' }],
    ['features, filtered', '#/features?project=shop&prd=prd-ui&replaced=1', { page: 'Features', address: '#/features?project=shop&prd=prd-ui&replaced=1' }],
    ['decisions', '#/decisions', { page: 'Decisions', address: '#/decisions' }],
    ['decisions, filtered', '#/decisions?project=shop&mine=0&closed=1', { page: 'Decisions', address: '#/decisions?project=shop&mine=0&closed=1' }],
    ['documents', '#/documents', { page: 'Documents', address: '#/documents' }],
    ['documents, the folder list', '#/documents?list=folders', { page: 'Documents', address: '#/documents?list=folders' }],
    ['ontology', '#/graph', { page: 'Ontology', address: '#/graph' }],
    ['ontology, a lookup', '#/graph?q=work%20item', { page: 'Ontology', address: '#/graph?q=work+item' }],
    ['ontology, the Lifecycle tab', '#/graph?tab=lifecycle', { page: 'Ontology', address: '#/graph?tab=lifecycle' }],
    // R26: the old addresses of the Workflow page name its new places.
    ['the old workflow address', '#/workflow', { page: 'Tasks', address: '#/tasks' }],
    ['the old statuses tab', '#/workflow?project=shop&tab=statuses', { page: 'Tasks', address: '#/tasks?project=shop' }],
    ['the old lifecycle tab', '#/workflow?project=shop&tab=lifecycle', { page: 'Ontology', address: '#/graph?tab=lifecycle' }],
    ['prototypes', '#/prototypes', { page: 'Prototypes', address: '#/prototypes' }],
    ['prototypes, filtered', '#/prototypes?project=shop', { page: 'Prototypes', address: '#/prototypes?project=shop' }],
    ['new PRD', '#/new-prd?project=shop', { page: 'New PRD', address: '#/new-prd?project=shop' }],
    ['new work item', '#/new-work-item', { page: 'New work item', address: '#/new-work-item' }],
    ['an open search', '#/tasks?project=shop&search=login', { page: 'Tasks', address: '#/tasks?project=shop&search=login' }],
  ])('%s', (_name, hash, expected) => {
    expect(ref(hash)).toEqual(expected);
  });

  it.each<[string, string, OpenThing, Reference]>([
    ['a work item', '#/tasks?project=shop&item=4a92', TASK, { page: 'Tasks', address: '#/tasks?project=shop&item=4a92', open: { kind: 'work-item', id: '4a92', title: 'Repair the search', type: 'task' } }],
    ['a document with unsaved changes', '#/documents?ref=prd-ui', DOC, { page: 'Documents', address: '#/documents?ref=prd-ui', open: { kind: 'document', id: 'prd-ui', title: 'Work in the UI' }, unsaved: true }],
    ['a saved document', '#/features?doc=prd-ui', { ...DOC, unsaved: false } as OpenThing, { page: 'Features', address: '#/features?doc=prd-ui', open: { kind: 'document', id: 'prd-ui', title: 'Work in the UI' }, unsaved: false }],
    ['a feature', '#/features?prd=prd-ui&open=row-3', FEATURE, { page: 'Features', address: '#/features?prd=prd-ui&open=row-3', open: { kind: 'feature', id: 'row-3', title: 'Features View' } }],
  ])('names %s that is open', (_name, hash, open, expected) => {
    expect(ref(hash, open)).toEqual(expected);
  });

  it('puts a title on one line, every line break a space', () => {
    const title = 'One\ntwo\r\nthree\rfour\u2028five\u2029six';
    expect(ref('#/tasks?item=4a92', { ...TASK, title }).open).toEqual({ kind: 'work-item', id: '4a92', title: 'One two three four five six', type: 'task' });
  });

  it('cuts a long title to 500 characters without leaving half of an emoji', () => {
    expect(ref('#/tasks', { ...TASK, title: 'a'.repeat(600) }).open!.title).toBe('a'.repeat(500));
    // The emoji's two halves stand at 500 and 501: the cut leaves both out.
    const title = ref('#/tasks', { ...TASK, title: `${'a'.repeat(499)}😀tail` }).open!.title;
    expect(title).toBe('a'.repeat(499));
  });

  it('writes a long address again without its filters, and keeps the list beside a document', () => {
    const long = 'p'.repeat(2100);
    expect(ref(`#/tasks?project=${long}&status=ready&item=4a92`, TASK)).toEqual({
      page: 'Tasks',
      address: '#/tasks?item=4a92',
      open: { kind: 'work-item', id: '4a92', title: 'Repair the search', type: 'task' },
    });
    expect(ref(`#/features?project=${long}&open=row-3`, FEATURE).address).toBe('#/features?open=row-3');
    expect(ref(`#/decisions?project=${long}&mine=0`).address).toBe('#/decisions');
    expect(ref(`#/documents?ref=prd-ui&list=folders&search=${long}`).address).toBe('#/documents?ref=prd-ui&list=folders');
    expect(ref(`#/graph?q=${long}&tab=lifecycle`).address).toBe('#/graph?tab=lifecycle');
  });

  it('leaves `open` out when the id is longer than 200 characters, and the address still names the thing', () => {
    const id = 'x'.repeat(201);
    const route: Route = { view: 'tasks', mine: false, item: id };
    expect(makeReference(route, { ...TASK, id })).toEqual({ page: 'Tasks', address: `#/tasks?item=${id}` });
    expect(makeReference({ view: 'documents', ref: id }, { ...DOC, id })).toEqual({ page: 'Documents', address: `#/documents?ref=${id}` });
  });
});

describe('the words of the reference (REQ-07)', () => {
  it('names the open thing, the view without one, and unsaved changes', () => {
    expect(referenceWords(ref('#/tasks?item=4a92', TASK))).toBe('task · Repair the search');
    expect(referenceWords(ref('#/tasks'))).toBe('Tasks');
    expect(referenceWords(ref('#/documents?ref=prd-ui', DOC))).toBe('document · Work in the UI · unsaved changes');
    expect(referenceWords(ref('#/features?open=row-3', FEATURE))).toBe('feature · Features View');
    // R26: a message stored before the Workflow page went keeps its page as plain text, and still shows it.
    expect(referenceWords({ page: 'Workflow', address: '#/workflow?project=shop&tab=lifecycle' })).toBe('Workflow');
  });
});

// The layers, through the whole page against the mocked API.

const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'task',
  display_name: `Item ${id}`,
  status: 'ready',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
  ...patch,
});
const ITEMS = [item('a2', { display_name: 'Repair the search' })];
const seeded = (key: string) => SEEDED_FEATURES.features.find((f) => f.key === key)!;
const FILES = { 'prd-ui': '# Work in the UI\n\nThe PRD.\n' };

/** The reference that the page gives now, as the chat makes it. */
function watch() {
  const open = renderHook(() => useOpenThing());
  return () => makeReference(parseHash(window.location.hash), open.result.current);
}

function setup(hash: string, description = 'Short.') {
  mockApi({ workItems: ITEMS, details: { a2: { description } }, files: FILES, feature: (key) => featureDetail(seeded(key)) });
  renderApp(hash);
  return watch();
}

describe('what the layers report (REQ-07)', () => {
  it('follows a move from the Tasks view to an open task, and back', async () => {
    const reference = setup('#/tasks?project=alpha');
    expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks?project=alpha' });
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await screen.findByRole('dialog', { name: 'Repair the search' });
    await waitFor(() => expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks?project=alpha&item=a2', open: { kind: 'work-item', id: 'a2', title: 'Repair the search', type: 'task' } }));
    act(() => {
      window.location.hash = '#/tasks?project=alpha';
    });
    await waitFor(() => expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks?project=alpha' }));
  });

  it('leaves a long description out, so the reference stays the same', async () => {
    const reference = setup('#/tasks?item=a2', 'A long description. '.repeat(500));
    await screen.findByRole('dialog', { name: 'Repair the search' });
    await waitFor(() => expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks?item=a2', open: { kind: 'work-item', id: 'a2', title: 'Repair the search', type: 'task' } }));
  });

  it("gives no `open` for an unknown item's address", async () => {
    const reference = setup('#/tasks?item=zz9');
    await screen.findByRole('heading', { name: 'No such work item' });
    expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks?item=zz9' });
  });

  it('names the feature of the feature modal by its key', async () => {
    const reference = setup('#/features?open=row-3');
    await screen.findByRole('dialog', { name: 'Features View' });
    await waitFor(() => expect(reference()).toEqual({ page: 'Features', address: '#/features?open=row-3', open: { kind: 'feature', id: 'row-3', title: 'Features View' } }));
  });

  it('names the document of the document modal, with no unsaved changes, over the feature modal', async () => {
    const reference = setup('#/features?open=row-3&doc=prd-ui');
    const d = await screen.findByRole('dialog', { name: 'Work in the UI' });
    await within(d).findByText('The PRD.');
    await waitFor(() =>
      expect(reference()).toEqual({ page: 'Features', address: '#/features?open=row-3&doc=prd-ui', open: { kind: 'document', id: 'prd-ui', title: 'Work in the UI' }, unsaved: false }),
    );
  });

  it('with a work item open over a document, names the work item', async () => {
    const reference = setup('#/features?doc=prd-ui&item=a2');
    await screen.findByRole('dialog', { name: 'Repair the search' });
    await waitFor(() =>
      expect(reference()).toEqual({ page: 'Features', address: '#/features?doc=prd-ui&item=a2', open: { kind: 'work-item', id: 'a2', title: 'Repair the search', type: 'task' } }),
    );
  });

  it('with an unknown item open over a document, names nothing below it', async () => {
    const reference = setup('#/features?doc=prd-ui&item=zz9');
    await screen.findByRole('heading', { name: 'No such work item' });
    await screen.findByRole('dialog', { name: 'Work in the UI' });
    expect(reference()).toEqual({ page: 'Features', address: '#/features?doc=prd-ui&item=zz9' });
  });

  it('names the document shown in Documents and its unsaved changes, and nothing once another view shows', async () => {
    const { ref: docRef } = await openDocument('# A\n\nText.\n');
    const reference = watch();
    const address = `#/documents?ref=${encodeURIComponent(docRef)}`;
    await waitFor(() => expect(reference()).toEqual({ page: 'Documents', address, open: { kind: 'document', id: docRef, title: 'a.md' }, unsaved: false }));
    typeText('more ');
    await waitFor(() => expect(reference()).toEqual({ page: 'Documents', address, open: { kind: 'document', id: docRef, title: 'a.md' }, unsaved: true }));
    act(() => {
      window.location.hash = '#/tasks';
    });
    await waitFor(() => expect(reference()).toEqual({ page: 'Tasks', address: '#/tasks' }));
  });
});

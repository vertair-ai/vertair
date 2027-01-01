import { screen, waitFor, within } from '@testing-library/react';
import { CHAT_SPACE } from '../../chat/space';
import { parseHash } from '../../route';
import { mockApi, renderApp } from '../../testing/mockApi';
import { LIFECYCLE_STEPS } from '../workflow/lifecycleFixture';
import { WORK_ITEM_TYPES } from './definitions';
import { mockSemantics, type MockSemanticsOptions } from './mockSemantics';
import { FILES, LOOKUP_PROFILE, semanticsOptions } from './ontologyFixture';
import { AIG } from './queries';

/**
 * The Ontology page's lookup of workflows and definitions (Ontology View REQ-08), through the whole page against the
 * stand-in for Core's semantic routes. `#/graph` without a node opens it.
 */

const GROUPS = ['Work item types', 'Statuses', 'Workflow steps', 'Document types', 'Classes', 'Properties'];

async function setup(hash = '#/graph', patch: Partial<MockSemanticsOptions> = {}) {
  const api = mockApi({ files: FILES });
  const sem = mockSemantics(api, semanticsOptions({ profile: LOOKUP_PROFILE, ...patch }));
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Ontology' });
  return { api, sem, user };
}

const box = () => screen.getByRole('searchbox', { name: 'Look up a word or a workflow' });
const group = (name: string) => screen.queryByRole('list', { name });
const entries = () => screen.queryAllByRole('listitem').filter((li) => GROUPS.some((g) => li.closest(`ul[aria-label="${g}"]`) !== null));
const field = (root: HTMLElement, name: string) => root.querySelector(`[data-field="${name}"]`);

const status = () => screen.getAllByRole('status').find((s) => s.getAttribute('aria-live') === 'polite')!;
/** Waits until both reads are answered or refused. */
async function ready() {
  await waitFor(() => expect(status()).not.toHaveTextContent('loading'));
}

async function lookUp(user: Awaited<ReturnType<typeof setup>>['user'], text: string) {
  await user.clear(box());
  await user.type(box(), text);
}

describe('the lookup page (REQ-08)', () => {
  it('opens at #/graph without a node, and shows the six groups in order with entries before anything is typed', async () => {
    await setup();
    await ready();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(GROUPS);
    for (const g of GROUPS) expect(within(group(g)!).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(within(group('Work item types')!).getAllByRole('listitem')).toHaveLength(8);
    expect(within(group('Statuses')!).getAllByRole('listitem')).toHaveLength(10);
    expect(within(group('Document types')!).getAllByRole('listitem')).toHaveLength(14);
    expect(within(group('Workflow steps')!).getAllByRole('listitem').map((li) => field(li, 'name')?.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
    expect(screen.getByText('The vocabulary ships with Vertair and is not edited here.')).toBeInTheDocument();
    expect(screen.queryByTestId('graph')).toBeNull();
  });

  it('ends with free space under the Chat button, because it scrolls by itself', async () => {
    await setup();
    await ready();
    const area = box().closest('.overflow-y-auto');
    expect(area).toHaveClass('pt-4', CHAT_SPACE);
    expect(area).not.toHaveClass('py-4');
  });

  it('shows every entry with a name, a data type and a definition that is not empty', async () => {
    await setup();
    await ready();
    const all = entries();
    expect(all.length).toBeGreaterThan(40);
    for (const li of all) {
      expect(field(li, 'name')?.textContent).not.toBe('');
      expect(field(li, 'type')?.textContent).not.toBe('');
      expect(field(li, 'definition')?.textContent?.trim()).not.toBe('');
    }
  });

  test.each(['Bug', 'bug'])('"%s" shows exactly the work item type bug, with its definition and its difference from an improvement', async (text) => {
    const { user } = await setup();
    await ready();
    await lookUp(user, text);
    const all = entries();
    expect(all).toHaveLength(1);
    const [bug] = all;
    expect(field(bug, 'name')).toHaveTextContent(/^bug$/);
    expect(field(bug, 'type')).toHaveTextContent('Work item');
    expect(field(bug, 'definition')).toHaveTextContent("Code that doesn't work as intended.");
    expect(field(bug, 'not-same-as')).toHaveTextContent('An improvement: the code does what it should, but it is poorly designed.');
    expect(status()).toHaveTextContent('1 entry shown.');
  });

  it('"improvement" shows one entry', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'improvement');
    expect(entries().map((li) => field(li, 'name')?.textContent)).toEqual(['improvement']);
  });

  it('"chat" shows no entry, and says that the page does not search tasks or documents', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'chat');
    expect(entries()).toHaveLength(0);
    expect(screen.getByText('No workflow or definition is named "chat". This page does not search tasks or documents.')).toBeInTheDocument();
    for (const g of GROUPS) expect(group(g)).toBeNull();
  });

  it('"draft" shows the three drafting steps, each with what it produces and a link to the Lifecycle tab', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'draft');
    const all = entries();
    expect(all.map((li) => field(li, 'name')?.textContent)).toEqual(['Draft the PRD', 'Draft feature docs', 'Draft the build brief']);
    const prd = all[0];
    expect(field(prd, 'type')).toHaveTextContent('Workflow step');
    expect(field(prd, 'produces')).toHaveTextContent('Major-version PRD');
    expect(field(prd, 'sections')).toHaveTextContent('Product Contract');
    expect(field(prd, 'work')).toHaveTextContent('DraftWork');
    expect(field(prd, 'checks')).toHaveTextContent('vendor-terms');
    const link = within(prd).getByRole('link', { name: 'See it in the Lifecycle tab' });
    expect(parseHash(link.getAttribute('href')!)).toEqual({ view: 'graph', node: undefined, q: undefined, tab: 'lifecycle' });
    expect(parseHash(link.getAttribute('href')!).view).not.toBe('tasks');
  });

  it('"workflow" shows every step, by the name of their group', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'workflow');
    expect(within(group('Workflow steps')!).getAllByRole('listitem')).toHaveLength(LIFECYCLE_STEPS.length);
  });

  it("a status links to Ontology's Lifecycle tab, and not to Tasks (R18)", async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'in-review');
    const [entry] = entries();
    expect(field(entry, 'type')).toHaveTextContent('Work item status');
    const link = within(entry).getByRole('link', { name: 'See it in the Lifecycle tab' });
    expect(parseHash(link.getAttribute('href')!)).toEqual({ view: 'graph', node: undefined, q: undefined, tab: 'lifecycle' });
    expect(parseHash(link.getAttribute('href')!).view).not.toBe('tasks');
    expect(within(entry).queryByText('See it in the Statuses tab')).toBeNull();
  });

  it('a step link opens the Lifecycle tab when followed', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'draft');
    await user.click(within(entries()[0]).getByRole('link', { name: 'See it in the Lifecycle tab' }));
    expect(await screen.findByRole('tab', { name: 'Lifecycle', selected: true })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/graph?tab=lifecycle');
  });

  it('finds a class or property by its prefixed name or its last part, and not by its definition', async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'aig:WorkItem');
    const [cls] = entries();
    expect(field(cls, 'name')).toHaveTextContent('work item');
    expect(field(cls, 'identifier')).toHaveTextContent('aig:WorkItem');
    expect(field(cls, 'parents')).toHaveTextContent('entity');
    await lookUp(user, 'inDocument');
    expect(entries().map((li) => field(li, 'identifier')?.textContent)).toEqual(['aig:inDocument']);
    // "bold identifier" is in aig:Item's comment only.
    await lookUp(user, 'bold identifier');
    expect(entries()).toHaveLength(0);
  });

  it("a property shows its kind, parents, domain and range; the profile's comment wins over the file's text", async () => {
    const commented = {
      ...LOOKUP_PROFILE,
      properties: LOOKUP_PROFILE.properties.map((p) => (p.iri === `${AIG}value` ? { ...p, comment: 'The profile says this.' } : p)),
    };
    const { user } = await setup('#/graph', { profile: commented });
    await ready();
    await lookUp(user, 'implements');
    const [impl] = entries();
    expect(field(impl, 'type')).toHaveTextContent('Property, object');
    expect(field(impl, 'domain')).toHaveTextContent('work item');
    expect(field(impl, 'range')).toHaveTextContent('item');
    await lookUp(user, 'aig:value');
    const [value] = entries();
    expect(field(value, 'type')).toHaveTextContent('Property, property');
    expect(field(value, 'definition')).toHaveTextContent(/^The profile says this\.$/);
  });

  it("without the profile's comment, a term shows the file's text", async () => {
    const { user } = await setup();
    await ready();
    await lookUp(user, 'aig:value');
    expect(field(entries()[0], 'definition')).toHaveTextContent('The value that caused the problem.');
  });

  it('typing sends no request, keeps the address up to date in place, and keeps inner spaces as typed', async () => {
    const { api, user } = await setup();
    await ready();
    const before = api.requests.length;
    const length = window.history.length;
    await user.type(box(), 'draft  the');
    expect(api.requests.length).toBe(before);
    expect(window.history.length).toBe(length);
    expect(parseHash(window.location.hash)).toMatchObject({ view: 'graph', q: 'draft  the' });
    expect(box()).toHaveValue('draft  the');
  });

  it('reads its text from the address', async () => {
    await setup('#/graph?q=bug');
    await ready();
    expect(box()).toHaveValue('bug');
    expect(entries()).toHaveLength(1);
  });

  it('the menu link clears a text that was typed', async () => {
    const { user } = await setup();
    await ready();
    const all = entries().length;
    await user.type(box(), 'bug');
    expect(entries()).toHaveLength(1);
    await user.click(screen.getByRole('link', { name: 'Ontology' }));
    await waitFor(() => expect(box()).toHaveValue(''));
    expect(window.location.hash).toBe('#/graph');
    expect(entries()).toHaveLength(all);
  });

  it('a field of only spaces filters nothing', async () => {
    const { user } = await setup();
    await ready();
    const all = entries().length;
    await user.type(box(), '   ');
    expect(entries()).toHaveLength(all);
  });

  it('says that a group is loading while its read runs, and the no-match sentence waits', async () => {
    const api = mockApi({ files: FILES });
    mockSemantics(api, semanticsOptions({ profile: LOOKUP_PROFILE }));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fetch_ = window.fetch;
    const spy = vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).includes('/api/semantics/lifecycle')) await gate;
      return fetch_(input, init);
    });
    const user = renderApp('#/graph?q=zzz');
    await screen.findByRole('heading', { name: 'Ontology' });
    expect(await screen.findByText('Loading workflow steps…')).toBeInTheDocument();
    expect(screen.queryByText(/No workflow or definition is named/)).toBeNull();
    release();
    expect(await screen.findByText('No workflow or definition is named "zzz". This page does not search tasks or documents.')).toBeInTheDocument();
    spy.mockRestore();
    void user;
  });

  const refusal = { status: 503, body: { error: 'memory-unavailable', message: 'Memory did not answer' } };
  const cases: [string, Partial<MockSemanticsOptions>, string[]][] = [
    ['the lifecycle read', { lifecycleRefusal: refusal }, ['Workflow steps']],
    ['the profile read', { profileRefusal: refusal }, ['Classes', 'Properties']],
    ['both reads', { lifecycleRefusal: refusal, profileRefusal: refusal }, ['Workflow steps', 'Classes', 'Properties']],
  ];
  test.each(cases)('with %s refused, the other groups show and each missing group is named with its reason', async (_, patch, missing) => {
    await setup('#/graph', patch);
    await ready();
    for (const g of GROUPS) {
      const section = screen.getByRole('region', { name: g });
      if (missing.includes(g)) {
        expect(field(section, 'refusal')).toHaveTextContent(`${g} could not be read: Memory did not answer (memory-unavailable)`);
        expect(group(g)).toBeNull();
      } else {
        expect(within(group(g)!).getAllByRole('listitem').length).toBeGreaterThan(0);
      }
    }
  });

  it('has a definition in the file for each type it lists', () => {
    expect(WORK_ITEM_TYPES.map((t) => t.name)).toEqual(['story', 'task', 'subtask', 'bug', 'improvement', 'decision', 'approval', 'release']);
  });
});

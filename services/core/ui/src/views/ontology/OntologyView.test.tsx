import { screen, waitFor, within } from '@testing-library/react';
import { parseHash } from '../../route';
import { mockApi, renderApp, type MockApi } from '../../testing/mockApi';
import { mockSemantics, type MockSemanticsOptions } from './mockSemantics';
import { BRIEF_ID, BRIEF_REF, FILES, PROFILE, REQ04, semanticsOptions, SPEC, SPEC_ID, SPEC_REF, statements, WORK_ITEM } from './ontologyFixture';
import { AIG } from './queries';
import { CHAT_SPACE } from '../../chat/space';
import { mockWorkflow } from '../workflow/mockWorkflow';

/**
 * Ontology View REQ-04 … REQ-07, through the whole page against a stand-in for Core's ontology routes (mockSemantics):
 * the view, its queries and its calls run for real. Every query the stand-in answers is checked to be one the view's
 * own builders make, LIMIT included.
 */

async function setup(hash: string, patch: Partial<MockSemanticsOptions> = {}) {
  const api = mockApi({ files: FILES });
  const sem = mockSemantics(api, semanticsOptions(patch));
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Ontology' });
  return { api, sem, user };
}

/** An IRI the graph holds nothing about: no statement of its own and no neighbour. */
const UNKNOWN = 'urn:vertair:artifact:ffffffff-0000-4000-8000-00000000ffff';
const open = (iri: string) => `#/graph?node=${encodeURIComponent(iri)}`;
const graph = () => screen.getByTestId('graph');
const node = (name: string) => within(graph()).findByRole('button', { name: `Node ${name}` });
const edge = (name: string) => within(graph()).findByRole('button', { name: `Edge ${name}` });
const panel = () => screen.getByRole('complementary', { name: 'Panel' });
const field = (root: HTMLElement, name: string) => root.querySelector(`[data-field="${name}"]`);
const drawnNodes = () => within(graph()).queryAllByRole('button', { name: /^Node / });

/** Waits until the start node's first page is drawn: its paging line shows. */
async function drawn() {
  await waitFor(() => expect(field(panel(), 'paging')).not.toBeNull());
}

/** Every request the page sent goes to the library API or one of the assertion relay's three writes. */
function onlyAllowedCalls(api: MockApi) {
  for (const r of api.requests) {
    const relay = /^\/assertions(\/\d+\/(promote|reject))?$/.test(r.path);
    expect(r.path.startsWith('/api/') || (relay && r.method === 'POST')).toBe(true);
    expect(r.path).not.toMatch(/^\/proposals/);
  }
}

describe('the graph view (REQ-04)', () => {
  it('is one click from the shell, and opens on the lookup page until an address names a node (REQ-08)', async () => {
    const api = mockApi({ files: FILES });
    mockSemantics(api, semanticsOptions());
    const user = renderApp('#/overview');
    await user.click(await screen.findByRole('link', { name: 'Ontology' }));
    expect(await screen.findByRole('heading', { name: 'Ontology' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Look up a word or a workflow' })).toBeInTheDocument();
    expect(screen.queryByTestId('graph')).toBeNull();
  });

  it("draws a document's items and the documents that cite it, and a node's next hop when asked", async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    for (const name of ['Ontology View', 'The graph view starts from a node', 'Every node and edge opens its source', 'The vocabulary view lists classes', 'Release brief']) {
      expect(await node(name)).toBeInTheDocument();
    }
    expect(await edge('Release brief cites Ontology View')).toBeInTheDocument();
    expect(await edge('The graph view starts from a node in document Ontology View')).toBeInTheDocument();
    expect(within(graph()).queryByRole('button', { name: `Node ${WORK_ITEM}` })).toBeNull();

    await user.click(await node('The graph view starts from a node'));
    const nodePanel = within(panel()).getByRole('region', { name: 'Node' });
    expect(field(nodePanel, 'iri')).toHaveTextContent(REQ04);
    await user.click(within(nodePanel).getByRole('button', { name: 'Expand one hop' }));
    expect(await node(WORK_ITEM)).toBeInTheDocument();
    expect(await edge(`${WORK_ITEM} implements The graph view starts from a node`)).toBeInTheDocument();
  });

  it('pages a node with more neighbours than one page, saying how many are not drawn', async () => {
    const { user, sem } = await setup(open(SPEC), { statements: statements(30) });
    await drawn();
    // 33 items, the brief that cites it and the two assertions about it: 36 neighbour statements, 25 a page.
    expect(field(panel(), 'paging')).toHaveTextContent('11 of 36 neighbour statements not drawn.');
    expect(drawnNodes()).toHaveLength(26);
    await user.click(within(panel()).getByRole('button', { name: 'Load the next 11' }));
    await waitFor(() => expect(field(panel(), 'paging')).toHaveTextContent('All 36 neighbour statements drawn.'));
    expect(drawnNodes()).toHaveLength(37);
    expect(within(panel()).queryByRole('button', { name: /^Load the next/ })).toBeNull();
    const pages = sem.queries.filter((q) => q.startsWith('# Ontology view: neighbours'));
    expect(pages.map((q) => /OFFSET (\d+)/.exec(q)?.[1])).toEqual(['0', '25']);
  });

  it('draws a derived fact, an open assertion and a promoted fact in three styles, with a legend', async () => {
    await setup(open(SPEC));
    await drawn();
    const style = async (name: string) => {
      const g = await edge(name);
      const line = g.querySelector('[data-line]')!;
      return { category: g.getAttribute('data-category'), stroke: line.getAttribute('stroke'), dash: line.getAttribute('stroke-dasharray'), width: line.getAttribute('stroke-width') };
    };
    const derived = await style('Release brief cites Ontology View');
    const open_ = await style('The view never reads the whole graph. about Ontology View');
    const promoted = await style('The release brief governs this specification. about Ontology View');
    expect([derived.category, open_.category, promoted.category]).toEqual(['derived', 'open', 'promoted']);
    const looks = [derived, open_, promoted].map(({ stroke, dash, width }) => `${stroke}|${dash}|${width}`);
    expect(new Set(looks).size).toBe(3);
    expect((await node('The view never reads the whole graph.')).getAttribute('data-category')).toBe('open');
    expect((await node('The release brief governs this specification.')).getAttribute('data-category')).toBe('promoted');
    const legend = screen.getByRole('list', { name: 'Legend' });
    expect(within(legend).getAllByRole('listitem').map((li) => [li.getAttribute('data-category'), li.textContent])).toEqual([
      ['derived', 'Derived fact'],
      ['open', 'Open assertion'],
      ['promoted', 'Promoted fact'],
    ]);
  });

  it("shows Memory's incomplete signal with its reasons", async () => {
    await setup(open(SPEC), { incomplete: 'library: 3 events not yet derived' });
    expect(await screen.findByRole('status', { name: 'Incomplete' })).toHaveTextContent('The graph is incomplete: library: 3 events not yet derived');
  });

  it('says nothing is incomplete when Memory says so', async () => {
    await setup(open(SPEC));
    await drawn();
    expect(screen.queryByRole('status', { name: 'Incomplete' })).toBeNull();
  });

  it("shows a reached bound's error, and draws nothing from that query", async () => {
    const api = mockApi({ files: FILES });
    const sem = mockSemantics(api, semanticsOptions());
    sem.boundNext = true;
    renderApp(open(SPEC));
    expect(await screen.findByRole('alert')).toHaveTextContent('the result passed the result-size bound of 10000 rows');
    expect(screen.queryByTestId('graph')).toBeNull();
  });

  it('shows a message when the fragment names a malformed node IRI, and sends no query', async () => {
    const { sem } = await setup('#/graph?node=a%20b');
    expect(await screen.findByRole('alert')).toHaveTextContent('Not an IRI: a b');
    expect(sem.queries).toHaveLength(0);
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('has no field that searches for nodes, and no vocabulary panel', async () => {
    await setup(open(SPEC));
    await drawn();
    expect(screen.queryAllByRole('searchbox')).toEqual([]);
    expect(screen.queryByRole('form', { name: 'Search the graph' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Matches' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Vocabulary' })).toBeNull();
    expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Search' })).toBeNull();
  });

  it('links back to the lookup page', async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    const back = screen.getByRole('link', { name: 'Look up a word or a workflow' });
    expect(back).toHaveAttribute('href', '#/graph');
    await user.click(back);
    expect(parseHash(window.location.hash)).toEqual({ view: 'graph', node: undefined });
    expect(await screen.findByRole('searchbox', { name: 'Look up a word or a workflow' })).toBeInTheDocument();
    expect(screen.queryByTestId('graph')).toBeNull();
  });

  it('opens an old address that still carries the key class, and ignores the key', async () => {
    const { sem } = await setup(`${open(SPEC)}&class=${encodeURIComponent(`${AIG}Item`)}`);
    await drawn();
    expect(await node('Ontology View')).toBeInTheDocument();
    expect(sem.queries.some((q) => q.includes(`${AIG}Item>`))).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says the graph holds nothing about a node it does not know, links to the lookup page, and draws no node', async () => {
    const { user } = await setup(open(UNKNOWN));
    const sentence = await screen.findByText(`The graph holds nothing about ${UNKNOWN}.`, { exact: false });
    expect(sentence).toHaveTextContent(`The graph holds nothing about ${UNKNOWN}.`);
    expect(screen.queryByTestId('graph')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Node' })).toBeNull();
    const link = within(sentence).getByRole('link', { name: 'Go to the lookup page' });
    expect(link).toHaveAttribute('href', '#/graph');
    await user.click(link);
    expect(await screen.findByRole('searchbox', { name: 'Look up a word or a workflow' })).toBeInTheDocument();
  });

  it('shows the incomplete notice beside the sentence about an unknown node', async () => {
    await setup(open(UNKNOWN), { incomplete: 'library: 3 events not yet derived' });
    expect(await screen.findByText(`The graph holds nothing about ${UNKNOWN}.`, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Incomplete' })).toHaveTextContent('library: 3 events not yet derived');
  });

  it('does not say the graph holds nothing while the reads run, or when a read fails', async () => {
    const api = mockApi({ files: FILES });
    const sem = mockSemantics(api, semanticsOptions());
    sem.boundNext = true;
    renderApp(open(UNKNOWN));
    expect(screen.queryByText(/The graph holds nothing about/)).toBeNull();
    expect(await screen.findByRole('alert')).toHaveTextContent('the result passed the result-size bound');
    expect(screen.queryByText(/The graph holds nothing about/)).toBeNull();
    expect(screen.queryByTestId('graph')).toBeNull();
  });

  it('gives the canvas the page width and a height of its own below 768 pixels, with the panel below it', async () => {
    await setup(open(SPEC));
    await drawn();
    const canvas = graph().closest('[data-field="canvas"]')!;
    expect(canvas).toHaveClass('w-full', 'h-[60vh]', 'min-h-[280px]');
    const row = canvas.parentElement!.parentElement!;
    expect(row).toHaveClass('flex-col', 'md:flex-row');
    expect(canvas.parentElement).toHaveClass('w-full');
    expect(panel()).toHaveClass('w-full', 'md:w-[340px]');
    expect(canvas.compareDocumentPosition(panel()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('sends only bounded queries, each one the view builds, and nothing outside its routes', async () => {
    const { api, sem, user } = await setup(open(SPEC), { statements: statements(30) });
    await drawn();
    await user.click(within(panel()).getByRole('button', { name: 'Load the next 11' }));
    await user.click(await edge('Release brief cites Ontology View'));
    await screen.findByRole('region', { name: 'Edge' });
    await within(screen.getByRole('region', { name: 'Edge' })).findByRole('list', { name: 'Source references' });
    // The start node, its two pages, the node's sources and the edge's sources.
    expect(sem.queries.length).toBeGreaterThanOrEqual(5);
    for (const q of sem.queries) expect(q).toMatch(/\nLIMIT \d+\n$/);
    // The stand-in refuses any query it does not rebuild exactly; no refusal was shown.
    expect(screen.queryByRole('alert')).toBeNull();
    onlyAllowedCalls(api);
  });
});

describe('the node and edge panels (REQ-05)', () => {
  it("opens an edge's panel: its property, its ends, its category and the document and lines it came from", async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    await user.click(await edge('Release brief cites Ontology View'));
    const edgePanel = await screen.findByRole('region', { name: 'Edge' });
    expect(field(edgePanel, 'iri')).toHaveTextContent(`${AIG}cites`);
    expect(field(edgePanel, 'label')).toHaveTextContent('cites');
    expect(field(edgePanel, 'category')).toHaveTextContent('Derived fact');
    const refs = await within(edgePanel).findByRole('list', { name: 'Source references' });
    const link = within(refs).getByRole('link', { name: BRIEF_REF.replace(/^git\//, '') });
    expect(link).toHaveAttribute('href', `#/documents?ref=${encodeURIComponent(BRIEF_REF)}`);
    expect(link.parentElement).toHaveTextContent(', line 12');
    await user.click(within(edgePanel).getByRole('button', { name: 'Release brief' }));
    expect(field(within(panel()).getByRole('region', { name: 'Node' }), 'iri')).toHaveTextContent(`urn:vertair:artifact:${BRIEF_ID}`);
  });

  it("opens a node's panel: its IRI, class, label, category and source references; the link opens the document", async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    const nodePanel = within(panel()).getByRole('region', { name: 'Node' });
    expect(field(nodePanel, 'iri')).toHaveTextContent(SPEC);
    expect(field(nodePanel, 'class')).toHaveTextContent('document (aig:Document), specification document (aig:SpecificationDocument)');
    expect(field(nodePanel, 'label')).toHaveTextContent('Ontology View');
    await waitFor(() => expect(field(nodePanel, 'category')).toHaveTextContent('Derived fact'));
    const refs = within(nodePanel).getByRole('list', { name: 'Source references' });
    const link = within(refs).getByRole('link', { name: SPEC_REF.replace(/^git\//, '') });
    expect(link.parentElement).toHaveTextContent(', lines 1–3');
    await user.click(link);
    expect(parseHash(window.location.hash)).toEqual({ view: 'documents', ref: SPEC_REF });
    expect(await screen.findByTestId('editor')).toBeInTheDocument();
  });

  it("links a node's class names to their entries on the lookup page, by the text that finds them", async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    const nodePanel = within(panel()).getByRole('region', { name: 'Node' });
    const links = within(field(nodePanel, 'class') as HTMLElement).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['document (aig:Document)', '#/graph?q=aig%3ADocument'],
      ['specification document (aig:SpecificationDocument)', '#/graph?q=aig%3ASpecificationDocument'],
    ]);
    await user.click(links[1]);
    expect(parseHash(window.location.hash)).toEqual({ view: 'graph', node: undefined, q: 'aig:SpecificationDocument' });
    const box = await screen.findByRole('searchbox', { name: 'Look up a word or a workflow' });
    expect(box).toHaveValue('aig:SpecificationDocument');
    await waitFor(() => expect(document.querySelectorAll('[data-field="identifier"]')).not.toHaveLength(0));
    expect([...document.querySelectorAll('[data-field="identifier"]')].map((e) => e.textContent)).toContain('aig:SpecificationDocument');
  });

  it("links an edge's property name to its entry on the lookup page, by the text that finds it", async () => {
    const { user } = await setup(open(SPEC));
    await drawn();
    await user.click(await edge('Release brief cites Ontology View'));
    const edgePanel = await screen.findByRole('region', { name: 'Edge' });
    const link = within(field(edgePanel, 'label') as HTMLElement).getByRole('link', { name: 'cites' });
    expect(link).toHaveAttribute('href', '#/graph?q=aig%3Acites');
    await user.click(link);
    expect(await screen.findByRole('searchbox', { name: 'Look up a word or a workflow' })).toHaveValue('aig:cites');
    await waitFor(() => expect([...document.querySelectorAll('[data-field="identifier"]')].map((e) => e.textContent)).toContain('aig:cites'));
  });

  it("links a work item's node to the item's modal", async () => {
    await setup(open(WORK_ITEM));
    await drawn();
    const nodePanel = within(panel()).getByRole('region', { name: 'Node' });
    const link = await within(nodePanel).findByRole('link', { name: 'Work item w-7' });
    expect(link).toHaveAttribute('href', `${window.location.hash}&item=w-7`);
    expect(field(nodePanel, 'class')).toHaveTextContent('work item (aig:WorkItem)');
  });
});

describe('the assertion panel and editor (REQ-07)', () => {
  const assertion = (id: number) => within(screen.getByRole('region', { name: 'Assertions' })).findByRole('listitem', { name: `Assertion ${id}` });
  const form = () => within(screen.getByRole('form', { name: 'Enter an assertion' }));

  it("lists a node's assertions with their state, text, evidence and history", async () => {
    await setup(open(SPEC));
    const one = await assertion(1);
    expect(field(one, 'state')).toHaveTextContent('Open');
    expect(field(one, 'text')).toHaveTextContent('The view never reads the whole graph.');
    expect(within(one).getByRole('link', { name: SPEC_REF.replace(/^git\//, '') }).parentElement).toHaveTextContent(', lines 40–41');
    expect(within(one).getByRole('list', { name: 'History' })).toHaveTextContent('Entered by bob, 2026-12-22T09:00:00+00:00');
    const two = await assertion(2);
    expect(field(two, 'state')).toHaveTextContent('Promoted');
    expect(within(two).getByRole('list', { name: 'History' })).toHaveTextContent('open → promoted by carol, 2026-12-22T09:30:00+00:00');
    expect(within(two).queryByRole('button', { name: 'Promote' })).toBeNull();
  });

  it('enters an assertion about an item, shown open in the panel and the graph; promoting it draws it promoted', async () => {
    const { api, sem, user } = await setup(open(REQ04));
    await drawn();
    await screen.findByText('No assertions about this node.');
    // The node's own source reference fills the first evidence row.
    await waitFor(() => expect(form().getByRole('combobox', { name: 'Document' })).toHaveValue(SPEC_ID));
    expect(form().getByRole('spinbutton', { name: 'First line' })).toHaveValue(40);
    expect(form().getByRole('spinbutton', { name: 'Last line' })).toHaveValue(52);
    await user.type(form().getByRole('textbox', { name: 'Text' }), 'The specification is ready to build.');
    await user.click(form().getByRole('button', { name: 'Enter assertion' }));

    const three = await assertion(3);
    expect(field(three, 'state')).toHaveTextContent('Open');
    expect(within(three).getByRole('list', { name: 'History' })).toHaveTextContent('Entered by alice');
    expect(sem.assertions[2]).toMatchObject({ about: [REQ04], evidence: [{ artifactId: SPEC_ID, lineStart: 40, lineEnd: 52 }] });
    expect((await node('The specification is ready to build.')).getAttribute('data-category')).toBe('open');
    expect((await edge('The specification is ready to build. about The graph view starts from a node')).getAttribute('data-category')).toBe('open');

    await user.click(within(three).getByRole('button', { name: 'Promote' }));
    await waitFor(async () => expect(field(await assertion(3), 'state')).toHaveTextContent('Promoted'));
    expect(within(await assertion(3)).getByRole('list', { name: 'History' })).toHaveTextContent('open → promoted by alice');
    await waitFor(async () => expect((await node('The specification is ready to build.')).getAttribute('data-category')).toBe('promoted'));
    expect((await edge('The specification is ready to build. about The graph view starts from a node')).getAttribute('data-category')).toBe('promoted');
    expect(sem.relayCalls).toEqual(['POST /assertions', 'POST /assertions/3/promote']);
    for (const r of api.requests.filter((x) => x.path.startsWith('/assertions'))) expect(r.headers.get('X-CSRFToken')).toBe('tok');
    onlyAllowedCalls(api);
  });

  it('enters an assertion about further nodes too', async () => {
    const { sem, user } = await setup(open(SPEC));
    await waitFor(() => expect(form().getByRole('combobox', { name: 'Document' })).toHaveValue(SPEC_ID));
    await user.type(form().getByRole('textbox', { name: 'Text' }), 'Both documents agree.');
    await user.type(form().getByRole('textbox', { name: 'Further nodes it is about, one IRI per line' }), `urn:vertair:artifact:${BRIEF_ID}`);
    await user.click(form().getByRole('button', { name: 'Enter assertion' }));
    await assertion(3);
    expect(sem.assertions[2].about).toEqual([SPEC, `urn:vertair:artifact:${BRIEF_ID}`]);
  });

  it('rejects an assertion with a reason; the reason and the person show, and the graph no longer draws it', async () => {
    const { sem, user } = await setup(open(SPEC));
    await drawn();
    expect(await node('The view never reads the whole graph.')).toBeInTheDocument();
    const one = await assertion(1);
    await user.type(within(one).getByRole('textbox', { name: 'Reason for rejecting assertion 1' }), 'The text says otherwise.');
    await user.click(within(one).getByRole('button', { name: 'Reject' }));
    await waitFor(async () => expect(field(await assertion(1), 'state')).toHaveTextContent('Rejected'));
    const history = within(await assertion(1)).getByRole('list', { name: 'History' });
    expect(history).toHaveTextContent('open → rejected by alice');
    expect(history).toHaveTextContent('Reason: The text says otherwise.');
    expect(within(await assertion(1)).queryByRole('button', { name: 'Promote' })).toBeNull();
    await waitFor(() => expect(within(graph()).queryByRole('button', { name: 'Node The view never reads the whole graph.' })).toBeNull());
    expect(sem.relayCalls).toEqual(['POST /assertions/1/reject']);
  });

  it("shows Memory's error for an IRI the semantic layer does not hold", async () => {
    const { sem, user } = await setup(open(SPEC));
    await waitFor(() => expect(form().getByRole('combobox', { name: 'Document' })).toHaveValue(SPEC_ID));
    await user.type(form().getByRole('textbox', { name: 'Text' }), 'About nothing.');
    await user.type(form().getByRole('textbox', { name: 'Further nodes it is about, one IRI per line' }), 'urn:vertair:nothing');
    await user.click(form().getByRole('button', { name: 'Enter assertion' }));
    expect(await form().findByRole('alert')).toHaveTextContent('the semantic layer holds no entity urn:vertair:nothing (unknown-entity)');
    expect(sem.assertions).toHaveLength(2);
  });

  it("shows Memory's error for an assertion with no evidence, and for lines its document does not have", async () => {
    const { sem, user } = await setup(open(SPEC));
    await waitFor(() => expect(form().getByRole('combobox', { name: 'Document' })).toHaveValue(SPEC_ID));
    await user.type(form().getByRole('textbox', { name: 'Text' }), 'Unsupported.');
    await user.click(form().getByRole('button', { name: 'Remove evidence 1' }));
    await user.click(form().getByRole('button', { name: 'Enter assertion' }));
    expect(await form().findByRole('alert')).toHaveTextContent('evidence: one or more evidence references (invalid-request)');

    await user.click(form().getByRole('button', { name: 'Add evidence' }));
    await user.selectOptions(form().getByRole('combobox', { name: 'Document' }), BRIEF_ID);
    const last = form().getByRole('spinbutton', { name: 'Last line' });
    await user.clear(last);
    await user.type(last, '999');
    await user.click(form().getByRole('button', { name: 'Enter assertion' }));
    await waitFor(() => expect(form().getByRole('alert')).toHaveTextContent('evidence[0]: the location does not exist (evidence-unresolved)'));
    expect(sem.assertions).toHaveLength(2);
    expect(sem.relayCalls).toEqual(['POST /assertions', 'POST /assertions']);
  });

  it('never calls the proposals path', async () => {
    const { api, sem, user } = await setup(open(SPEC));
    await drawn();
    await user.click(within(await assertion(1)).getByRole('button', { name: 'Promote' }));
    await waitFor(async () => expect(field(await assertion(1), 'state')).toHaveTextContent('Promoted'));
    expect(sem.relayCalls.some((c) => c.includes('/proposals'))).toBe(false);
    expect(api.requests.some((r) => r.path.includes('proposals'))).toBe(false);
  });
});

describe('the tabs Look up and Lifecycle (R16)', () => {
  /** The page with both stand-ins: mockSemantics for the lookup and the graph, mockWorkflow for the lifecycle and its moves. */
  async function tabs(hash: string) {
    const api = mockApi({ files: FILES });
    mockSemantics(api, semanticsOptions());
    mockWorkflow(api);
    const user = renderApp(hash);
    await screen.findByRole('heading', { name: 'Ontology' });
    return { user };
  }
  const tablist = () => screen.getByRole('tablist', { name: 'Ontology tabs' });
  const tab = (name: string) => within(tablist()).getByRole('tab', { name });
  const lookupShown = () => screen.queryByRole('searchbox', { name: 'Look up a word or a workflow' }) !== null;
  async function lifecycleShown() {
    expect(await screen.findByRole('heading', { name: 'Define' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Build and release' })).toBeInTheDocument();
    expect(lookupShown()).toBe(false);
  }

  it('shows "Look up" first and selected at #/graph, below the one heading "Ontology"', async () => {
    await tabs('#/graph');
    expect(within(tablist()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Look up', 'Lifecycle']);
    expect(tab('Look up')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Lifecycle')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getAllByRole('heading', { name: 'Ontology' })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Ontology' }).compareDocumentPosition(tablist()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lookupShown()).toBe(true);
    expect(screen.queryByRole('heading', { name: 'Define' })).toBeNull();
  });

  it('keeps the text of #/graph?q=draft in the lookup', async () => {
    await tabs('#/graph?q=draft');
    expect(tab('Look up')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('searchbox', { name: 'Look up a word or a workflow' })).toHaveValue('draft');
  });

  it('opens the Lifecycle tab by its address, with "Define" and "Build and release", scrolling with the space under the Chat button', async () => {
    await tabs('#/graph?tab=lifecycle');
    expect(tab('Lifecycle')).toHaveAttribute('aria-selected', 'true');
    await lifecycleShown();
    expect(screen.getAllByRole('heading', { name: 'Ontology' })).toHaveLength(1);
    const area = screen.getByRole('heading', { name: 'Define' }).closest('.overflow-y-auto');
    expect(area).toHaveClass('h-full', 'min-w-0', 'pt-4', CHAT_SPACE);
    expect(area?.parentElement).toHaveClass('min-h-0', 'flex-1');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', tab('Lifecycle').id);
  });

  it('opens the Lifecycle tab by a click, and Look up again, keeping the typed text', async () => {
    const { user } = await tabs('#/graph');
    await user.type(screen.getByRole('searchbox', { name: 'Look up a word or a workflow' }), 'draft');
    await user.click(tab('Lifecycle'));
    await lifecycleShown();
    expect(parseHash(window.location.hash)).toMatchObject({ view: 'graph', tab: 'lifecycle' });
    await user.click(tab('Look up'));
    expect(screen.getByRole('searchbox', { name: 'Look up a word or a workflow' })).toHaveValue('draft');
    expect(parseHash(window.location.hash)).not.toHaveProperty('tab');
  });

  it('opens the tabs by keyboard: the arrow keys move the selection and the focus', async () => {
    const { user } = await tabs('#/graph');
    tab('Look up').focus();
    await user.keyboard('{ArrowRight}');
    await lifecycleShown();
    expect(tab('Lifecycle')).toHaveFocus();
    expect(tab('Lifecycle')).toHaveAttribute('tabindex', '0');
    expect(tab('Look up')).toHaveAttribute('tabindex', '-1');
    await user.keyboard('{ArrowLeft}');
    expect(tab('Look up')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Look up')).toHaveFocus();
    expect(lookupShown()).toBe(true);
  });

  it('reaches the selected tab with Tab, moves with End and Home, and opens a tab with Enter', async () => {
    const { user } = await tabs('#/graph');
    for (let i = 0; i < 50 && document.activeElement !== tab('Look up'); i++) await user.tab();
    expect(tab('Look up')).toHaveFocus();
    await user.keyboard('{End}');
    expect(tab('Lifecycle')).toHaveFocus();
    await lifecycleShown();
    await user.keyboard('{Home}');
    expect(tab('Look up')).toHaveFocus();
    expect(lookupShown()).toBe(true);
    tab('Lifecycle').focus();
    await user.keyboard('{Enter}');
    await lifecycleShown();
  });

  it("opens a node's graph at #/graph?node=…, whatever tab says, without the tabs", async () => {
    await tabs(`${open(SPEC)}&tab=lifecycle`);
    await drawn();
    expect(screen.queryByRole('tablist', { name: 'Ontology tabs' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Define' })).toBeNull();
    expect(await node('Ontology View')).toBeInTheDocument();
  });
});

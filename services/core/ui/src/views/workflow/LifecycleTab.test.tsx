import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi, type MockApi } from '../../testing/mockApi';
import { LifecycleTab } from './LifecycleTab';
import { LIFECYCLE_STEPS } from './lifecycleFixture';
import { mockWorkflow, type MockWorkflowOptions } from './mockWorkflow';

/**
 * The Lifecycle tab (Workflow View REQ-06, work-item paths REQ-13 and REQ-17), drawn alone against the stand-in for
 * Core's workflow routes (mockWorkflow). The lifecycle answers come from the fixture in lifecycleFixture.ts.
 */

function setup(options: MockWorkflowOptions = {}) {
  const api = mockApi({ workItems: [] });
  const core = mockWorkflow(api, options);
  const user = userEvent.setup();
  render(<LifecycleTab />);
  return { api, core, user };
}

/** The tab drawn against a lifecycle answer of the test's own, given before the stand-in's, which it then overrides. */
function setupWith(steps: unknown[]) {
  const api = mockApi({ workItems: [] });
  api.on((req) => (req.path === '/api/semantics/lifecycle' && req.method === 'GET' ? { status: 200, body: { steps } } : undefined));
  const core = mockWorkflow(api);
  const user = userEvent.setup();
  render(<LifecycleTab />);
  return { api, core, user };
}

/** The buttons of the steps in the list, without those of the gates. */
const stepButtons = (list: HTMLElement) => within(list).getAllByRole('button').filter((b) => b.closest('[data-gate]') === null);

/** The list's buttons as they stand: a step by its label, a gate by its step and its text. */
const listed = (list: HTMLElement) =>
  within(list)
    .getAllByRole('button')
    .map((b) => (b.closest('[data-gate]') === null ? b.textContent : `gate of ${b.closest('[data-step]')!.getAttribute('data-step')}: ${b.textContent}`));

/** Each step's label, then each of its gates, in the fixture's order. */
const LISTED = LIFECYCLE_STEPS.flatMap((s) => [s.label, ...(s.gates ?? []).map((g) => `gate of ${s.order}: Human Approval${g.name}`)]);

/** Every request the tab sent goes to the library API. */
function onlyApiCalls(api: MockApi) {
  for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
}

describe('the lifecycle tab (REQ-06)', () => {
  test('draws one node per step in order, each joined to the next, and says the lifecycle ships with Vertair', async () => {
    const { api, core } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const orders = [...list.querySelectorAll('[data-step]')].map((s) => Number(s.getAttribute('data-step')));
    expect(orders).toEqual(LIFECYCLE_STEPS.map((s) => s.order));
    expect(orders).toEqual([1, 2, 4, 6, 7]);
    expect(stepButtons(list).map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
    expect(listed(list)).toEqual(LISTED);
    expect([...list.querySelectorAll('[data-edge]')].map((e) => e.getAttribute('data-edge'))).toEqual(['1->2', '2->4', '4->6', '6->7']);
    expect(screen.getByText(/ships with Vertair/)).toBeInTheDocument();
    expect(core.lifecycleReads).toEqual(['/api/semantics/lifecycle']);
    onlyApiCalls(api);
  });

  test('selecting a step shows what it produces, its sections, work, checks and model', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Draft the PRD' }));
    const panel = screen.getByRole('complementary', { name: 'Step' });
    expect(within(panel).getByText('Major-version PRD')).toBeInTheDocument();
    const sections = within(within(panel).getByText('Required sections').parentElement!).getAllByRole('listitem').map((l) => l.textContent);
    expect(sections).toEqual(['Product Contract', 'Problem', 'Intended Users', 'Goals', 'Success Measures', 'Non-Goals', 'Compatibility and Product Boundaries', 'Release-Wide Acceptance Criteria', 'Risks']);
    expect(within(panel).getByText('AdjudicateWork')).toBeInTheDocument();
    expect(within(panel).getByText('vendor-terms')).toBeInTheDocument();
    expect(within(panel).getByText(/A new or edited PRD, release brief or feature specification/)).toBeInTheDocument();
    // A step with no model shows none; one with a model shows it.
    expect(panel.querySelector('[data-field="model"]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run the Shovel Ready audit until it passes' }));
    expect(screen.getByRole('complementary', { name: 'Step' }).querySelector('[data-field="model"]')).toHaveTextContent('model-a');
  });

  test('has no control that writes the lifecycle and sends only reads', async () => {
    const { api, user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Draft feature docs' }));
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    expect(section.querySelectorAll('input, select, textarea, form')).toHaveLength(0);
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  // Work-item paths REQ-13: the two parts of the tab. The paths themselves are in WorkItemPaths.test.tsx.
  test('the five steps stand under the heading Define, and a hidden line joins the last to the part Build and release', async () => {
    const { api, core } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    const headings = within(section).getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(['Define', 'Build and release']);
    const define = within(section).getByRole('heading', { name: 'Define' });
    expect(define.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stepButtons(list).map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
    expect(listed(list)).toEqual(LISTED);
    expect(LIFECYCLE_STEPS[LIFECYCLE_STEPS.length - 1].label).toBe('Draft the build brief');
    const line = section.querySelector('[data-edge="7->paths"]')!;
    expect(line).toHaveAttribute('aria-hidden', 'true');
    const paths = await screen.findByTestId('work-item-paths');
    expect(list.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(paths) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await screen.findByTestId('path-list');
    expect(core.lifecycleReads).toEqual(['/api/semantics/lifecycle']);
    expect(core.movesReads).toEqual(['/api/work-item-moves']);
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    onlyApiCalls(api);
  });

  test('with the lifecycle read refused, Define shows the error and Try again, and the paths show in full', async () => {
    const { core, user } = setup({ refuseLifecycle: 'Memory is not answering.' });
    const paths = await screen.findByTestId('path-list');
    expect(paths.querySelectorAll(':scope > li')).toHaveLength(6);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Memory is not answering.');
    expect(within(screen.getByTestId('work-item-paths')).queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('lifecycle-graph')).toBeNull();
    core.state.refuseLifecycle = undefined;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    const list = await screen.findByTestId('lifecycle-graph');
    expect([...list.querySelectorAll('[data-step]')].map((s) => Number(s.getAttribute('data-step')))).toEqual([1, 2, 4, 6, 7]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(core.lifecycleReads).toHaveLength(2);
    expect(core.movesReads).toHaveLength(1);
  });

  test('with the read of the paths refused, the five steps show in full', async () => {
    setup({ refuseMoves: 'Core could not build the drawing.' });
    const list = await screen.findByTestId('lifecycle-graph');
    expect(stepButtons(list)).toHaveLength(5);
    expect(listed(list)).toEqual(LISTED);
    expect(await within(screen.getByTestId('work-item-paths')).findByRole('alert')).toHaveTextContent('Core could not build the drawing.');
    expect(screen.getByText(/ships with Vertair/)).toBeInTheDocument();
  });
});

// Work-item paths REQ-17: the text of a definition step stands below its button under 768 pixels and beside the
// list from 768 pixels, and it is rendered in one place only.
describe('the lifecycle tab by the width of the window (REQ-17)', () => {
  let wide = true;
  let listeners: Array<() => void> = [];

  beforeEach(() => {
    wide = true;
    listeners = [];
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (media: string) => ({
        get matches() {
          return media === '(min-width: 768px)' ? wide : false;
        },
        media,
        addEventListener: (_: string, l: () => void) => listeners.push(l),
        removeEventListener: (_: string, l: () => void) => (listeners = listeners.filter((x) => x !== l)),
      }),
    });
  });

  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  function setWide(next: boolean) {
    wide = next;
    act(() => listeners.forEach((l) => l()));
  }

  test('below 768 pixels the text of a selected step stands directly below its button, once', async () => {
    wide = false;
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const button = within(list).getByRole('button', { name: 'Draft the PRD' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveFocus();
    const panels = screen.getAllByRole('complementary', { name: 'Step' });
    expect(panels).toHaveLength(1);
    expect(button.closest('li')!.contains(panels[0])).toBe(true);
    expect(button.compareDocumentPosition(panels[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button.getAttribute('aria-controls')).toBe(panels[0].id);
    expect(within(panels[0]).getByText('Major-version PRD')).toBeInTheDocument();
    // Selecting another step replaces the text, and it moves below that step's button.
    const next = within(list).getByRole('button', { name: 'Run the Shovel Ready audit until it passes' });
    await user.click(next);
    expect(screen.getAllByRole('complementary', { name: 'Step' })).toHaveLength(1);
    expect(next.closest('li')!.contains(screen.getByRole('complementary', { name: 'Step' }))).toBe(true);
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  test('from 768 pixels the text stands beside the list, once, and follows a change of the width', async () => {
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    await user.click(within(list).getByRole('button', { name: 'Draft the PRD' }));
    expect(screen.getAllByRole('complementary', { name: 'Step' })).toHaveLength(1);
    expect(list.contains(screen.getByRole('complementary', { name: 'Step' }))).toBe(false);
    setWide(false);
    expect(screen.getAllByRole('complementary', { name: 'Step' })).toHaveLength(1);
    expect(list.contains(screen.getByRole('complementary', { name: 'Step' }))).toBe(true);
    setWide(true);
    expect(screen.getAllByRole('complementary', { name: 'Step' })).toHaveLength(1);
    expect(list.contains(screen.getByRole('complementary', { name: 'Step' }))).toBe(false);
  });

  test('the tab key goes through the five steps, each gate after its step, and then the paths, in the order they are read', async () => {
    wide = false;
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    await screen.findByTestId('path-list');
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    const first = within(list).getAllByRole('button')[0];
    await user.click(first);
    const all = [...section.querySelectorAll('button')];
    expect(stepButtons(list)).toHaveLength(5);
    expect(listed(list)).toEqual(LISTED);
    const inList = within(list).getAllByRole('button');
    expect(all.slice(0, inList.length)).toEqual(inList);
    const order: Element[] = [document.activeElement!];
    for (let i = 1; i < all.length; i++) {
      await user.tab();
      order.push(document.activeElement!);
    }
    expect(order).toEqual(all);
  });

  test('R23: below 768 pixels the text of a gate stands below it, once; the gate opens and closes by keyboard', async () => {
    wide = false;
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const gate = within(list).getByRole('button', { name: /PRD approval/ });
    while (document.activeElement !== gate) await user.tab();
    expect(gate).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Enter}');
    expect(gate).toHaveAttribute('aria-expanded', 'true');
    const panels = screen.getAllByRole('complementary', { name: 'Gate' });
    expect(panels).toHaveLength(1);
    const item = list.querySelector('[data-step="2"]')!;
    expect(item.contains(panels[0])).toBe(true);
    expect(gate.compareDocumentPosition(panels[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It stands before the line to the next step.
    const next = list.querySelector('[data-edge="2->4"]')!;
    expect(panels[0].compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gate.getAttribute('aria-controls')).toBe(panels[0].querySelector('[data-gate-text]')!.id);
    expect(within(panels[0]).getByText('The person explicitly approves the document.')).toBeInTheDocument();
    // The loop is read in words: the gate's leads are not hidden, its lines are.
    const leads = gate.closest('[data-gate]')!.querySelector('[data-part="leads"]')!;
    expect(leads).toHaveTextContent('Returns to Draft the PRD.');
    expect(leads.closest('[aria-hidden="true"]')).toBeNull();
    for (const loop of list.querySelectorAll('[data-loop]')) expect(loop.closest('[aria-hidden="true"]')).not.toBeNull();
    await user.keyboard(' ');
    expect(gate).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('complementary', { name: 'Gate' })).toBeNull();
  });

  test("from 768 pixels the text of a gate stands beside the list, where a step's stands, and follows a change of the width", async () => {
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    await user.click(within(list).getByRole('button', { name: /Approval of the build brief/ }));
    expect(screen.getAllByRole('complementary', { name: 'Gate' })).toHaveLength(1);
    expect(list.contains(screen.getByRole('complementary', { name: 'Gate' }))).toBe(false);
    setWide(false);
    expect(screen.getAllByRole('complementary', { name: 'Gate' })).toHaveLength(1);
    expect(list.querySelector('[data-step="7"]')!.contains(screen.getByRole('complementary', { name: 'Gate' }))).toBe(true);
    setWide(true);
    expect(list.contains(screen.getByRole('complementary', { name: 'Gate' }))).toBe(false);
  });
});

// R19 to R23: the three gates of "Define", each drawn after its step from Memory's answer, with a line for each of its
// failures back to the step where the work goes on.
describe('the gates of Define', () => {
  // T3's declarations of the three gates, as Memory reads them. The interface holds none of these texts.
  const GATES = [
    {
      step: '2',
      name: 'PRD approval',
      passed: 'The person explicitly approves the document.',
      failures: [['The document is revised until approval-blocking questions are resolved.', 'Returns to Draft the PRD.']],
    },
    {
      step: '4',
      name: 'Approval of the feature documents',
      passed: 'Every feature included in the build is approved.',
      failures: [
        ['Blocking questions stay open, or the features do not fit together.', 'Returns to Draft feature docs.'],
        ['The PRD has a gap.', 'Returns to Draft the PRD.'],
      ],
    },
    {
      step: '7',
      name: 'Approval of the build brief',
      passed: 'The human approves the build brief before any build agents launch.',
      failures: [
        ['The person does not approve it.', 'Returns to Draft the build brief.'],
        ['The PRD proves wrong. The audit runs again after its correction.', 'Returns to Draft the PRD.'],
        ['A feature document proves wrong. The audit runs again after its correction.', 'Returns to Draft feature docs.'],
      ],
    },
  ];

  test('A7: three gates, each with its name, who decides, how it is passed, and each failure with where it leads; no fourth', async () => {
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const gates = [...list.querySelectorAll<HTMLElement>('[data-gate]')];
    expect(gates.map((g) => g.closest('[data-step]')!.getAttribute('data-step'))).toEqual(GATES.map((g) => g.step));
    for (const [i, want] of GATES.entries()) {
      const gate = gates[i];
      expect(within(gate).getByText('Human Approval')).toHaveAttribute('data-mark', 'human-approval');
      expect(within(gate).getByText(want.name)).toBeInTheDocument();
      // The words of each failure stand below the gate while it is closed.
      expect([...gate.querySelectorAll('[data-part="leads"] li')].map((l) => l.textContent)).toEqual(want.failures.map((f) => f[1]));
      // The gate stands after its step's button.
      const item = gate.closest('[data-step]')!;
      const own = within(item as HTMLElement).getAllByRole('button')[0];
      expect(own.compareDocumentPosition(gate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const button = within(gate).getByRole('button');
      await user.click(button);
      expect(button).toHaveAttribute('aria-expanded', 'true');
      const panel = screen.getByRole('complementary', { name: 'Gate' });
      expect(button.getAttribute('aria-controls')).toBe(panel.querySelector('[data-gate-text]')!.id);
      expect(panel.querySelector('[data-part="decides"]')).toHaveTextContent('A person');
      expect(panel.querySelector('[data-part="passed"]')).toHaveTextContent(want.passed);
      const failures = [...panel.querySelectorAll('[data-failure]')].map((f) => [
        f.querySelector('[data-part="failed"]')!.textContent,
        f.querySelector('[data-part="leads"]')!.textContent,
      ]);
      expect(failures).toEqual(want.failures);
      for (const label of ['Who decides', 'How it is passed']) expect(within(panel).getByText(label)).toBeInTheDocument();
      expect(within(panel).getAllByText('How it is failed')).toHaveLength(want.failures.length);
      expect(within(panel).getAllByText('Where a failure leads')).toHaveLength(want.failures.length);
    }
    expect(within(list).getAllByText('Human Approval')).toHaveLength(3);
    for (const order of ['1', '6']) expect(list.querySelector(`[data-step="${order}"] [data-gate]`)).toBeNull();
  });

  test('opening a gate closes an open step, and opening a step closes an open gate', async () => {
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const step = within(list).getByRole('button', { name: 'Draft feature docs' });
    const gate = within(list).getByRole('button', { name: /Approval of the feature documents/ });
    await user.click(step);
    await user.click(gate);
    expect(step).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('complementary', { name: 'Step' })).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Gate' })).toBeInTheDocument();
    await user.click(step);
    expect(gate).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('complementary', { name: 'Gate' })).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Step' })).toBeInTheDocument();
  });

  test('R21: six lines, each from its gate up to the step it returns to, in lanes apart where they pass the same step', async () => {
    setup();
    const list = await screen.findByTestId('lifecycle-graph');
    const parts = [...list.querySelectorAll<HTMLElement>('[data-loop]')];
    const ids = [...new Set(parts.map((p) => p.getAttribute('data-loop')))];
    expect(ids.sort()).toEqual(['2->2', '4->2', '4->4', '7->2', '7->4', '7->7']);
    const stepButton = (order: string) => within(list.querySelector<HTMLElement>(`[data-step="${order}"]`)!).getAllByRole('button')[0];
    const gateOf = (order: string) => list.querySelector(`[data-step="${order}"] [data-gate]`)!;
    for (const id of ids) {
      const [from, to] = id!.split('->');
      const own = parts.filter((p) => p.getAttribute('data-loop') === id);
      // The part's row: the element beside which its gutter stands.
      const row = (p: HTMLElement) => p.parentElement!.parentElement!;
      if (from === to) {
        expect(own.map((p) => p.getAttribute('data-loop-part'))).toEqual(['whole']);
        expect(row(own[0]).contains(stepButton(to))).toBe(true);
        expect(row(own[0]).contains(gateOf(from))).toBe(true);
        expect(own[0].closest('[data-step]')!.getAttribute('data-step')).toBe(from);
        continue;
      }
      const kinds = own.map((p) => p.getAttribute('data-loop-part'));
      expect(kinds[0]).toBe('end');
      expect(kinds[kinds.length - 1]).toBe('start');
      expect(kinds.slice(1, -1).every((k) => k === 'middle')).toBe(true);
      expect(kinds.length).toBeGreaterThan(2);
      expect(row(own[0]).contains(stepButton(to))).toBe(true);
      expect(row(own[own.length - 1]).contains(gateOf(from))).toBe(true);
      // One lane for the whole line.
      expect(new Set(own.map((p) => p.style.left)).size).toBe(1);
    }
    // Lines that pass the same step stand in different lanes.
    for (const item of list.querySelectorAll('[data-step]')) {
      const lanes = new Map<string, string>();
      for (const p of item.querySelectorAll<HTMLElement>('[data-loop]')) lanes.set(p.getAttribute('data-loop')!, p.style.left);
      expect(new Set(lanes.values()).size).toBe(lanes.size);
    }
  });

  test('A8: a changed text or return step in the answer changes the gate, with no change of the interface', async () => {
    const steps = structuredClone(LIFECYCLE_STEPS);
    const four = steps.find((s) => s.order === 4)!;
    four.gates![0].failures[1] = {
      text: 'The PRD misses a user.',
      returnsTo: { iri: 'urn:vertair:ontology:lifecycleStep1', order: 1, label: 'Start from a prompt or roadmap item' },
      words: 'Returns to Start from a prompt or roadmap item.',
    };
    four.gates![0].passed = 'Each feature in the build is approved.';
    const { user } = setupWith(steps);
    const list = await screen.findByTestId('lifecycle-graph');
    const gate = list.querySelector<HTMLElement>('[data-step="4"] [data-gate]')!;
    expect([...gate.querySelectorAll('[data-part="leads"] li')].map((l) => l.textContent)).toEqual([
      'Returns to Draft feature docs.',
      'Returns to Start from a prompt or roadmap item.',
    ]);
    const loops = new Set([...list.querySelectorAll('[data-loop]')].map((p) => p.getAttribute('data-loop')));
    expect(loops.has('4->1')).toBe(true);
    expect(loops.has('4->2')).toBe(false);
    const first = [...list.querySelectorAll<HTMLElement>('[data-loop="4->1"]')][0];
    expect(first.getAttribute('data-loop-part')).toBe('end');
    expect(first.closest('[data-step]')!.getAttribute('data-step')).toBe('1');
    await user.click(within(gate).getByRole('button'));
    const panel = screen.getByRole('complementary', { name: 'Gate' });
    expect(panel.querySelector('[data-part="passed"]')).toHaveTextContent('Each feature in the build is approved.');
    expect(within(panel).getByText('The PRD misses a user.')).toBeInTheDocument();
    expect(within(panel).queryByText('The PRD has a gap.')).toBeNull();
  });

  test('A8: an answer without gates still shows the five steps, with no gate and no line', async () => {
    const steps = LIFECYCLE_STEPS.map(({ gates: _gates, ...rest }) => rest);
    setupWith(steps);
    const list = await screen.findByTestId('lifecycle-graph');
    expect(stepButtons(list).map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
    expect(within(list).getAllByRole('button')).toHaveLength(5);
    expect(list.querySelector('[data-gate]')).toBeNull();
    expect(list.querySelector('[data-loop]')).toBeNull();
    expect([...list.querySelectorAll('[data-edge]')].map((e) => e.getAttribute('data-edge'))).toEqual(['1->2', '2->4', '4->6', '6->7']);
  });

  test('A10: after every step and gate was opened, only GET requests were sent', async () => {
    const { api, core, user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    await screen.findByTestId('path-list');
    const buttons = within(list).getAllByRole('button');
    expect(buttons).toHaveLength(8);
    for (const b of buttons) {
      await user.click(b);
      expect(b).toHaveAttribute('aria-expanded', 'true');
    }
    expect(api.requests.length).toBeGreaterThan(0);
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    expect(core.lifecycleReads).toEqual(['/api/semantics/lifecycle']);
    onlyApiCalls(api);
  });
});

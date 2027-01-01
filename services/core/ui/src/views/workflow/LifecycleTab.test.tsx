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
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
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
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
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
    expect(within(list).getAllByRole('button')).toHaveLength(5);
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

  test('the tab key goes through the five steps and then the paths, in the order they are read', async () => {
    wide = false;
    const { user } = setup();
    const list = await screen.findByTestId('lifecycle-graph');
    await screen.findByTestId('path-list');
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    const first = within(list).getAllByRole('button')[0];
    await user.click(first);
    const all = [...section.querySelectorAll('button')];
    expect(all.slice(0, 5)).toEqual(within(list).getAllByRole('button'));
    const order: Element[] = [document.activeElement!];
    for (let i = 1; i < all.length; i++) {
      await user.tab();
      order.push(document.activeElement!);
    }
    expect(order).toEqual(all);
  });
});

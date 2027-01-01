import { cleanup, screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../../testing/mockApi';
import type { PathStep, WorkItemPath } from '../../platform/moves';
import { mockWorkflow, type MockWorkflowOptions } from './mockWorkflow';
import { MOVES } from './movesFixture';

/**
 * Work-item paths REQ-13 and REQ-14, through the whole Workflow page against the stand-in for Core (mockWorkflow),
 * which answers `GET /api/work-item-moves` with the full answer in movesFixture.ts.
 */

async function setup(hash = '#/workflow?tab=lifecycle', options: MockWorkflowOptions = {}) {
  const api = mockApi({ workItems: [] });
  const core = mockWorkflow(api, options);
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Workflow' });
  return { api, core, user };
}

const part = () => screen.findByTestId('work-item-paths');
const pathList = () => screen.findByTestId('path-list');
const pathOf = (id: string) => MOVES.paths.find((p) => p.id === id)!;
const rowOf = (id: string) => MOVES.moves.find((m) => m.id === id)!;
const toggle = async (name: string) => within(await pathList()).getByRole('button', { name });

/** The steps of a path as tokens, from the answer. */
function expected(steps: PathStep[]): string[] {
  return steps.map((s) =>
    s.type === 'status' ? `status:${s.statuses.join('|')}` : s.type === 'event' ? `event:${s.name}` : `moves:${s.moves.map((m) => m.id).join('|')}`,
  );
}

/** The steps of an open path as tokens, from the page. */
function rendered(path: WorkItemPath): string[] {
  const list = screen.getByTestId(`path-steps-${path.id}`);
  return [...list.children].map((li) => {
    const type = li.getAttribute('data-step-type');
    if (type === 'status') return `status:${[...li.querySelectorAll('code')].map((c) => c.textContent).join('|')}`;
    if (type === 'event') return `event:${li.querySelector('[data-event]')!.getAttribute('data-event')}`;
    return `moves:${[...li.querySelectorAll('[data-move]')].map((m) => m.getAttribute('data-move')).join('|')}`;
  });
}

describe('the part "Build and release" (REQ-13)', () => {
  test('has its heading and the two sentences, and one read', async () => {
    const { core } = await setup();
    const p = await part();
    expect(within(p).getByRole('heading', { name: 'Build and release' })).toBeInTheDocument();
    expect(p).toHaveTextContent('Vertair allows exactly the moves on this page. You can read them here, but not change them.');
    expect(p).toHaveTextContent('The drawing describes projects in which Vertair records the status.');
    await pathList();
    expect(core.movesReads).toEqual(['/api/work-item-moves']);
  });

  test('with its read refused, shows the error and Try again, and the part "Define" still shows', async () => {
    const { core, user } = await setup('#/workflow?tab=lifecycle', { refuseMoves: 'Core could not build the drawing.' });
    const p = await part();
    const alert = await within(p).findByRole('alert');
    expect(alert).toHaveTextContent('Core could not build the drawing.');
    expect(screen.queryByTestId('path-list')).toBeNull();
    expect(await screen.findByTestId('lifecycle-graph')).toBeInTheDocument();
    core.state.refuseMoves = undefined;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await pathList()).toBeInTheDocument();
    expect(within(p).queryByRole('alert')).toBeNull();
    expect(core.movesReads).toHaveLength(2);
    expect(core.lifecycleReads).toHaveLength(1);
  });

  test('is the same whichever project is chosen, and the address stays', async () => {
    await setup('#/workflow?project=alpha&tab=lifecycle');
    await pathList();
    const first = (await part()).innerHTML;
    expect(window.location.hash).toBe('#/workflow?project=alpha&tab=lifecycle');
    cleanup();
    const { core } = await setup('#/workflow?project=beta&tab=lifecycle');
    await pathList();
    expect((await part()).innerHTML).toBe(first);
    expect(core.movesReads).toEqual(['/api/work-item-moves']);
    expect(window.location.hash).toBe('#/workflow?project=beta&tab=lifecycle');
  });

  test('sends only reads, none to the administration pages, and has no control that writes', async () => {
    const { api, user } = await setup();
    for (const p of MOVES.paths) await user.click(await toggle(p.name));
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    expect(section.querySelectorAll('input, select, textarea, form')).toHaveLength(0);
    expect(api.requests.length).toBeGreaterThan(0);
    for (const r of api.requests) {
      expect(r.method).toBe('GET');
      expect(r.path.startsWith('/api/')).toBe(true);
      expect(r.path).not.toMatch(/admin/);
    }
  });
});

describe('the paths (REQ-14)', () => {
  test('are one list of the six paths in order, each with its name, items and end, all closed', async () => {
    await setup();
    const list = await pathList();
    const items = [...list.querySelectorAll(':scope > li')];
    expect(items.map((li) => li.getAttribute('data-path'))).toEqual(['story', 'part', 'task', 'release', 'decision', 'approval']);
    items.forEach((li, i) => {
      const p = MOVES.paths[i];
      expect(within(li as HTMLElement).getByRole('button', { name: p.name })).toHaveAttribute('aria-expanded', 'false');
      expect(li.querySelector('[data-field="items"]')).toHaveTextContent(p.items);
      expect(li.querySelector('[data-field="ends"]')).toHaveTextContent(p.ends);
    });
    expect(list.querySelectorAll('[data-path-detail]')).toHaveLength(0);
  });

  test('opening one path closes the other', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    expect(await toggle('Story')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('path-steps-story')).toBeInTheDocument();
    await user.click(await toggle('Release'));
    expect(await toggle('Release')).toHaveAttribute('aria-expanded', 'true');
    expect(await toggle('Story')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('path-steps-story')).toBeNull();
    expect(document.querySelectorAll('[data-path-detail]')).toHaveLength(1);
    await user.click(await toggle('Release'));
    expect(document.querySelectorAll('[data-path-detail]')).toHaveLength(0);
  });

  test('each open path shows its steps in the order of the answer', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      expect(rendered(p)).toEqual(expected(p.steps));
    }
  });

  test('the story runs from proposed to done, and a person ends it by accepting it', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    expect(rendered(pathOf('story'))).toEqual([
      'status:proposed',
      'moves:hand-story',
      'status:ready',
      'moves:work-started',
      'status:in-progress',
      'event:The split into parts',
      'event:The work on the parts',
      'event:Beta',
      'event:The story check',
      'moves:story-check-passed|story-parts-finished|work-on-beta',
      'status:in-review',
      'moves:story-accepted',
      'status:done',
    ]);
    const li = document.querySelector('[data-path="story"]')!;
    expect(li).toHaveTextContent('A person accepts it');
    expect(li.querySelector('[data-move="story-accepted"]')).toHaveTextContent('From in-review to done');
    expect(li.querySelector('[data-move="story-accepted"]')).toHaveTextContent(rowOf('story-accepted').sentence);
  });

  test('a merged task waits at in-review until a person closes it', async () => {
    const { user } = await setup();
    await user.click(await toggle('Task or bug'));
    const steps = screen.getByTestId('path-steps-task');
    const review = steps.querySelector('[data-status="in-review"]')!;
    expect(within(review as HTMLElement).getByText('Waits for a person')).toBeInTheDocument();
    expect(steps.querySelector('[data-move="work-on-beta"]')).toHaveTextContent('From in-progress to in-review');
    expect(document.querySelector('[data-path="task"]')).toHaveTextContent(pathOf('task').ends);
    expect(document.querySelector('[data-path="task"]')).toHaveTextContent('Every type without a path of its own moves this way too.');
  });

  test('marks the statuses that wait for a person, and each event with the word Event', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const items = [...screen.getByTestId(`path-steps-${p.id}`).children];
      p.steps.forEach((s, i) => {
        const waits = items[i].querySelector('[data-mark="waits-for-person"]');
        const event = items[i].querySelector('[data-mark="event"]');
        if (s.type === 'status') {
          expect(waits !== null).toBe(s.waits_for_person);
          expect(event).toBeNull();
        } else if (s.type === 'event') {
          expect(event).toHaveTextContent('Event');
          expect(items[i]).toHaveTextContent(s.text);
        } else {
          expect(waits).toBeNull();
          expect(event).toBeNull();
        }
      });
    }
    expect(document.body).toHaveTextContent('Waits for a person');
  });

  test('production, the merge and the checks carry the mark Event', async () => {
    const { user } = await setup();
    await user.click(await toggle('Release'));
    expect(document.querySelector('[data-event="Production"] [data-mark="event"]')).toHaveTextContent('Event');
    await user.click(await toggle('Part of a story'));
    for (const name of ['The merge', 'The checks', 'Development', 'Beta']) {
      expect(document.querySelector(`[data-event="${name}"] [data-mark="event"]`)).toHaveTextContent('Event');
    }
  });

  test('below the steps stand the note and the exceptions, each with the sentence of its row', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const detail = document.querySelector(`[data-path-detail="${p.id}"]`)!;
      if (p.note !== null) expect(detail).toHaveTextContent(p.note);
      if (p.exceptions.length === 0) {
        expect(screen.queryByTestId(`path-exceptions-${p.id}`)).toBeNull();
        continue;
      }
      const list = screen.getByTestId(`path-exceptions-${p.id}`);
      expect([...list.children].map((li) => li.getAttribute('data-exception'))).toEqual(p.exceptions.map((e) => (e.type === 'move' ? e.id : e.name)));
      for (const e of p.exceptions) {
        const li = list.querySelector(`[data-exception="${e.type === 'move' ? e.id : e.name}"]`)!;
        if (e.type === 'move') {
          expect(li).toHaveTextContent(`From ${e.from} to ${e.to}`);
          expect(li).toHaveTextContent(rowOf(e.id).sentence);
        } else {
          expect(li.querySelector('[data-mark="event"]')).toHaveTextContent('Event');
          expect(li).toHaveTextContent(e.text);
        }
      }
    }
  });
});

describe('the fixture', () => {
  test('is a full answer: six paths, a row of each maker, five groups, and every row a path or a group names', () => {
    expect(MOVES.paths.map((p) => p.id)).toEqual(['story', 'part', 'task', 'release', 'decision', 'approval']);
    expect(MOVES.on_the_way.groups).toHaveLength(5);
    expect(new Set(MOVES.moves.map((m) => m.maker)).size).toBeGreaterThanOrEqual(3);
    const ids = new Set(MOVES.moves.map((m) => m.id));
    for (const id of ['story-accepted', 'story-rejected', 'hand-story', 'work-started', 'work-on-beta']) expect(ids.has(id)).toBe(true);
    const named = [
      ...MOVES.paths.flatMap((p) => [
        ...p.steps.flatMap((s) => (s.type === 'moves' ? s.moves.map((m) => m.id) : s.type === 'event' ? s.moves : [])),
        ...p.exceptions.flatMap((e) => (e.type === 'move' ? [e.id] : e.moves)),
      ]),
      ...MOVES.on_the_way.groups.flatMap((g) => [...g.moves, ...g.way_back]),
    ];
    for (const id of named) expect(ids.has(id)).toBe(true);
  });
});

import { cleanup, screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../../testing/mockApi';
import type { PathException, PathStep, StatusGate, WorkItemPath } from '../../platform/moves';
import { mockWorkflow, type MockWorkflowOptions } from './mockWorkflow';
import { MOVES } from './movesFixture';

/**
 * Work-item paths REQ-13 and REQ-14, through Ontology's Lifecycle tab against the stand-in for Core (mockWorkflow),
 * which answers `GET /api/work-item-moves` with the full answer in movesFixture.ts.
 */

async function setup(hash = '#/graph?tab=lifecycle', options: MockWorkflowOptions = {}) {
  const api = mockApi({ workItems: [] });
  const core = mockWorkflow(api, options);
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Ontology' });
  return { api, core, user };
}

const part = () => screen.findByTestId('work-item-paths');
const pathList = () => screen.findByTestId('path-list');
const pathOf = (id: string) => MOVES.paths.find((p) => p.id === id)!;
const rowOf = (id: string) => MOVES.moves.find((m) => m.id === id)!;
const toggle = async (name: string) => within(await pathList()).getByRole('button', { name });

/** The gates of a path, with the index of their step, from the answer. */
const gatesOf = (p: WorkItemPath): { at: number; gate: StatusGate }[] =>
  p.steps.flatMap((s, at) => (s.type === 'status' && s.gate !== undefined && s.gate !== null ? [{ at, gate: s.gate }] : []));

/** The exceptions a path shows below its steps: every one but the fail move of one of its gates, which its gate shows. */
const shownExceptions = (p: WorkItemPath): PathException[] => {
  const fails = new Set(gatesOf(p).map((g) => g.gate.fail.id));
  return p.exceptions.filter((e) => e.type !== 'move' || !fails.has(e.id));
};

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
    if (type === 'status') return `status:${[...li.querySelectorAll('[data-status] code')].map((c) => c.textContent).join('|')}`;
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
    const { core, user } = await setup('#/graph?tab=lifecycle', { refuseMoves: 'Core could not build the drawing.' });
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

  test("is the same at an old Workflow address whatever project it names, and the address stays as it was opened", async () => {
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
    cleanup();
    await setup();
    await pathList();
    expect((await part()).innerHTML).toBe(first);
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
    // The gate stands directly below in-review, in the same step, and the status itself stays plain text.
    const review = screen.getByTestId('path-steps-story').children[10];
    expect(review.querySelector('[data-status]')).toHaveAttribute('data-status', 'in-review');
    expect(review.querySelector('[data-status]')!.compareDocumentPosition(review.querySelector('[data-gate]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('a merged task waits at in-review until a person closes it', async () => {
    const { user } = await setup();
    await user.click(await toggle('Task or bug'));
    const steps = screen.getByTestId('path-steps-task');
    const review = steps.querySelector('[data-status="in-review"]')!;
    expect(within(review as HTMLElement).getByText('Waits for a person')).toBeInTheDocument();
    expect(review.closest('li')!.querySelector('[data-gate]')).toHaveTextContent('Human Approval');
    expect(steps.querySelector('[data-move="work-on-beta"]')).toHaveTextContent('From in-progress to in-review');
    expect(document.querySelector('[data-path="task"]')).toHaveTextContent(pathOf('task').ends);
    expect(document.querySelector('[data-path="task"]')).toHaveTextContent('Every type without a path of its own moves this way too.');
  });

  test('marks the statuses that wait for a person, and each event with the word Event', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const items = [...screen.getByTestId(`path-steps-${p.id}`).children];
      for (const [i, s] of p.steps.entries()) {
        const waits = items[i].querySelector('[data-mark="waits-for-person"]');
        const event = items[i].querySelector('[data-mark="event"]');
        if (s.type === 'status') {
          expect(waits !== null).toBe(s.waits_for_person);
          expect(event).toBeNull();
        } else if (s.type === 'event') {
          expect(event).toHaveTextContent('Event');
          await user.click(within(items[i] as HTMLElement).getByRole('button'));
          expect(items[i]).toHaveTextContent(s.text);
        } else {
          expect(waits).toBeNull();
          expect(event).toBeNull();
        }
      }
    }
    expect(document.body).toHaveTextContent('Waits for a person');
    // It opens the text of every event of the six paths, so it takes longer than the default bound.
  }, 30_000);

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
      const shown = shownExceptions(p);
      if (shown.length === 0) {
        expect(screen.queryByTestId(`path-exceptions-${p.id}`)).toBeNull();
        continue;
      }
      const list = screen.getByTestId(`path-exceptions-${p.id}`);
      expect([...list.children].map((li) => li.getAttribute('data-exception'))).toEqual(shown.map((e) => (e.type === 'move' ? e.id : e.name)));
      for (const e of shown) {
        const li = list.querySelector(`[data-exception="${e.type === 'move' ? e.id : e.name}"]`)!;
        if (e.type === 'move') {
          expect(li).toHaveTextContent(`From ${e.from} to ${e.to}`);
          expect(li).toHaveTextContent(rowOf(e.id).sentence);
        } else {
          expect(li.querySelector('[data-mark="event"]')).toHaveTextContent('Event');
          await user.click(within(li as HTMLElement).getByRole('button'));
          expect(li).toHaveTextContent(e.text);
        }
      }
    }
  });

  test('Core still sends the rejection and the cancellation as exceptions; their gates show them, and "All moves" lists them', async () => {
    const { user } = await setup();
    for (const [path, id] of [['story', 'story-rejected'], ['release', 'release-cancelled']] as const) {
      expect(pathOf(path).exceptions.some((e) => e.type === 'move' && e.id === id)).toBe(true);
      await user.click(await toggle(pathOf(path).name));
      expect(screen.getByTestId(`path-exceptions-${path}`).querySelector(`[data-exception="${id}"]`)).toBeNull();
      expect(gatesOf(pathOf(path)).map((g) => g.gate.fail.id)).toEqual([id]);
    }
    const all = await screen.findByTestId('all-moves');
    await user.click(within(all).getByRole('button', { name: 'All moves' }));
    expect(all).toHaveTextContent(rowOf('story-rejected').full_sentence);
    expect(all).toHaveTextContent(rowOf('release-cancelled').full_sentence);
  });
});

describe('a selected move or event (REQ-15, REQ-17)', () => {
  const moveName = (from: string, to: string, id: string) => `From ${from} to ${to}. ${rowOf(id).sentence}`;
  const selected = () => [...document.querySelectorAll('[data-selected]')];
  const eventButton = (name: string) => within(document.querySelector(`[data-event="${name}"]`) as HTMLElement).getByRole('button');
  const eventOf = (path: string, name: string) => {
    const step = [...pathOf(path).steps, ...pathOf(path).exceptions].find((s) => s.type === 'event' && s.name === name);
    if (step === undefined || step.type !== 'event') throw new Error(`the fixture lacks the event ${name}`);
    return step;
  };

  test('in-review to done in the path Story shows who, why and what can stop it, below its button', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    const row = rowOf('story-accepted');
    const button = screen.getByRole('button', { name: 'From in-review to done. A person accepts every criterion of the story.' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveFocus();
    const text = document.getElementById(button.getAttribute('aria-controls')!)!;
    expect(button.nextElementSibling).toBe(text);
    expect(within(text).getByRole('heading', { name: 'Who' })).toBeInTheDocument();
    expect(within(text).getByRole('heading', { name: 'Why' })).toBeInTheDocument();
    expect(within(text).getByRole('heading', { name: 'What can stop it' })).toBeInTheDocument();
    expect(text.querySelector('[data-part="who"]')).toHaveTextContent('A person');
    expect(text.querySelector('[data-part="why"]')).toHaveTextContent(row.sentence);
    expect(row.conditions.story.length).toBeGreaterThan(0);
    expect([...text.querySelectorAll('[data-part="stops"] li')].map((li) => li.textContent)).toEqual(row.conditions.story);
    expect(text).toHaveTextContent('a criterion has no decision');
    expect(text).not.toHaveTextContent('Nothing else is checked.');
  });

  test('a row without conditions says Nothing else is checked', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    expect(rowOf('work-started').conditions.story).toEqual([]);
    await user.click(screen.getByRole('button', { name: moveName('ready', 'in-progress', 'work-started') }));
    const [text] = selected();
    expect(text.querySelector('[data-part="who"]')).toHaveTextContent(rowOf('work-started').maker);
    expect(text.querySelector('[data-part="stops"]')).toHaveTextContent('Nothing else is checked.');
  });

  test('the conditions are those of the kind of the open path', async () => {
    const { user } = await setup();
    await user.click(await toggle('Task or bug'));
    const row = rowOf('hand-task');
    await user.click(within(screen.getByTestId('path-steps-task').querySelector('[data-move="hand-task"]') as HTMLElement).getByRole('button'));
    const [text] = selected();
    expect(row.conditions.task.length).toBeGreaterThan(0);
    expect([...text.querySelectorAll('[data-part="stops"] li')].map((li) => li.textContent)).toEqual(row.conditions.task);
  });

  test('a move of an item of another kind shows the conditions of that kind', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    const row = rowOf('correction-prepared');
    expect(row.conditions.story).toBeUndefined();
    expect(row.conditions.part.length).toBeGreaterThan(0);
    await user.click(within(document.querySelector('[data-exception="correction-prepared"]') as HTMLElement).getByRole('button'));
    const [text] = selected();
    expect([...text.querySelectorAll('[data-part="stops"] li')].map((li) => li.textContent)).toEqual(row.conditions.part);
  });

  test('an event shows its text; the merge its text alone, a check its text and the full sentences of its rows', async () => {
    const { user } = await setup();
    await user.click(await toggle('Part of a story'));
    const merge = eventButton('The merge');
    expect(document.querySelector('[data-event="The merge"]')).not.toHaveTextContent(eventOf('part', 'The merge').text);
    await user.click(merge);
    expect(merge).toHaveAttribute('aria-expanded', 'true');
    expect(merge).toHaveFocus();
    const [mergeText] = selected();
    expect(merge.nextElementSibling).toBe(mergeText);
    expect(mergeText).toHaveTextContent('The change is merged. This changes no status.');
    expect(mergeText.querySelector('[data-part="rows"]')).toBeNull();

    await user.click(eventButton('The checks'));
    const step = eventOf('part', 'The checks');
    expect(step.moves).toEqual(['check-prepared', 'check-finished', 'check-not-needed', 'check-tried-again', 'check-too-late']);
    const [text] = selected();
    expect(text.querySelector('[data-part="text"]')).toHaveTextContent(step.text);
    expect([...text.querySelectorAll('[data-part="rows"] li')].map((li) => li.textContent)).toEqual(step.moves.map((id) => rowOf(id).full_sentence));
  });

  test('an audit, an exception of the task, lists the sentences of its rows', async () => {
    const { user } = await setup();
    await user.click(await toggle('Task or bug'));
    const audit = eventOf('task', 'An audit');
    expect(audit.moves).toEqual(['pass-recorded', 'pass-refused', 'audit-passed']);
    await user.click(eventButton('An audit'));
    const [text] = selected();
    expect(text).toHaveTextContent(audit.text);
    expect([...text.querySelectorAll('[data-part="rows"] li')].map((li) => li.textContent)).toEqual(audit.moves.map((id) => rowOf(id).full_sentence));
  });

  test('selecting another replaces the text, and selecting the same again closes it', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    const accepted = screen.getByRole('button', { name: moveName('in-review', 'done', 'story-accepted') });
    const started = screen.getByRole('button', { name: moveName('ready', 'in-progress', 'work-started') });
    await user.click(accepted);
    await user.click(started);
    expect(selected()).toHaveLength(1);
    expect(accepted).toHaveAttribute('aria-expanded', 'false');
    expect(started).toHaveAttribute('aria-expanded', 'true');
    expect(started.nextElementSibling).toBe(selected()[0]);
    expect(started).toHaveFocus();
    const split = eventButton('The split into parts');
    await user.click(split);
    expect(selected()).toHaveLength(1);
    expect(selected()[0]).toHaveAttribute('data-selected', 'event');
    expect(started).toHaveAttribute('aria-expanded', 'false');
    await user.click(split);
    expect(selected()).toHaveLength(0);
    expect(split).toHaveAttribute('aria-expanded', 'false');
  });

  test('every move button is named with its sentence, every button says whether it is open, lines are hidden', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const detail = document.querySelector(`[data-path-detail="${p.id}"]`) as HTMLElement;
      const moves = [...p.steps.flatMap((s) => (s.type === 'moves' ? s.moves : [])), ...shownExceptions(p).flatMap((e) => (e.type === 'move' ? [e] : []))];
      const named = [...detail.querySelectorAll('[data-move] > button')].map((b) => b.getAttribute('aria-label'));
      expect(named).toEqual(moves.map((m) => moveName(m.from, m.to, m.id)));
      const events = [...p.steps, ...shownExceptions(p)].filter((s) => s.type === 'event');
      expect(detail.querySelectorAll('[data-event] > button')).toHaveLength(events.length);
      for (const b of within(detail).getAllByRole('button')) expect(b).toHaveAttribute('aria-expanded', 'false');
      expect(detail.querySelectorAll('[data-status] button')).toHaveLength(0);
      for (const line of detail.querySelectorAll('[data-line]')) expect(line).toHaveAttribute('aria-hidden', 'true');
      expect(within(detail).queryAllByRole('button', { name: 'Human Approval' })).toHaveLength(gatesOf(p).length);
      for (const loop of detail.querySelectorAll('[data-loop]')) expect(loop.closest('[aria-hidden="true"]')).not.toBeNull();
    }
  });

  test('the tab key reaches the paths, moves and events in the order they are read, and the focus stays', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    const all = [...(await part()).querySelectorAll('button')];
    const story = await toggle('Story');
    expect(story).toHaveFocus();
    const order: Element[] = [story];
    for (let i = 1; i < all.length; i++) {
      await user.tab();
      order.push(document.activeElement!);
    }
    expect(order).toEqual(all);
    expect(all.map((b) => b.closest('[data-path]')!.getAttribute('data-path'))).toContain('approval');
    // The gate of in-review is reached after the moves into in-review and before the move out of it.
    const gate = within(screen.getByTestId('path-steps-story')).getByRole('button', { name: 'Human Approval' });
    expect(all.indexOf(gate as HTMLButtonElement) + 1).toBe(all.indexOf(screen.getByRole('button', { name: moveName('in-review', 'done', 'story-accepted') }) as HTMLButtonElement));
    // Opening a text with the keyboard keeps the focus on its button, and the next tab goes on to the next step.
    const accepted = screen.getByRole('button', { name: moveName('in-review', 'done', 'story-accepted') });
    accepted.focus();
    await user.keyboard('{Enter}');
    expect(accepted).toHaveAttribute('aria-expanded', 'true');
    expect(accepted).toHaveFocus();
    await user.tab();
    expect(document.activeElement).toBe(all[all.indexOf(accepted as HTMLButtonElement) + 1]);
  });

  test('the page shows no row id, whatever is open', async () => {
    const { user } = await setup();
    const ids = MOVES.moves.map((m) => m.id);
    const texts: string[] = [];
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const detail = document.querySelector(`[data-path-detail="${p.id}"]`) as HTMLElement;
      for (const b of within(detail).getAllByRole('button')) {
        await user.click(b);
        texts.push(document.body.textContent ?? '', b.getAttribute('aria-label') ?? '');
      }
    }
    for (const t of texts) for (const id of ids) expect(t).not.toContain(id);
    // It clicks every button of the six paths, so it takes longer than the default bound.
  }, 30_000);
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

  test('has the four gates of "Build and release", and each names moves and statuses that exist (R22)', () => {
    expect(MOVES.paths.filter((p) => gatesOf(p).length > 0).map((p) => [p.id, gatesOf(p).length])).toEqual([
      ['story', 1],
      ['task', 1],
      ['release', 1],
      ['approval', 1],
    ]);
    const ids = new Set(MOVES.moves.map((m) => m.id));
    for (const p of MOVES.paths) {
      const statuses = new Set(p.steps.flatMap((s) => (s.type === 'status' ? s.statuses : [])));
      for (const { at, gate } of gatesOf(p)) {
        const step = p.steps[at];
        if (step.type !== 'status') throw new Error('a gate stands on a status');
        expect(ids.has(gate.pass.id)).toBe(true);
        expect(ids.has(gate.fail.id)).toBe(true);
        expect(step.statuses).toContain(gate.pass.from);
        expect(step.statuses).toContain(gate.fail.from);
        expect(statuses.has(gate.returns_to)).toBe(true);
        expect(gate.decides).not.toBe('');
        expect(gate.words).not.toBe('');
        if (gate.ends_at !== null) expect(gate.fail.to).toBe(gate.ends_at);
        else expect(gate.fail.to).toBe(gate.returns_to);
      }
    }
  });
});

describe('what can happen on the way, and all moves (REQ-16)', () => {
  const onTheWay = () => screen.findByTestId('on-the-way');
  const groupOf = (name: string) => document.querySelector(`[data-group="${name}"]`) as HTMLElement;
  const idsIn = (el: Element | null) => (el === null ? [] : [...el.querySelectorAll('[data-move]')].map((m) => m.getAttribute('data-move')));
  /** Every sentence "All moves" must list: for each kind, its starts and then its rows, a row once for each of its kinds. */
  const allSentences = (answer = MOVES) =>
    answer.kinds.flatMap((k) => [
      ...answer.starts.filter((s) => s.kinds.includes(k.id)).map((s) => s.sentence),
      ...answer.moves.filter((r) => r.kinds.includes(k.id)).map((r) => r.full_sentence),
    ]);
  const openAllMoves = async (user: Awaited<ReturnType<typeof setup>>['user']) => {
    const part = await screen.findByTestId('all-moves');
    await user.click(within(part).getByRole('button', { name: 'All moves' }));
    return part;
  };

  test('stands below the paths with its sentence and the five groups once, in order', async () => {
    await setup();
    const p = await onTheWay();
    const list = await pathList();
    expect(list.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(p).getByRole('heading', { name: 'What can happen on the way' })).toBeInTheDocument();
    expect(p).toHaveTextContent(MOVES.on_the_way.sentence);
    expect([...document.querySelectorAll('[data-group]')].map((g) => g.getAttribute('data-group'))).toEqual(MOVES.on_the_way.groups.map((g) => g.name));
    expect(MOVES.on_the_way.groups).toHaveLength(5);
  });

  test('is not repeated inside a path', async () => {
    const { user } = await setup();
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const detail = document.querySelector(`[data-path-detail="${p.id}"]`)!;
      expect(detail.querySelector('[data-group]')).toBeNull();
      expect(detail).not.toHaveTextContent(MOVES.on_the_way.sentence);
    }
    expect(document.querySelectorAll('[data-group]')).toHaveLength(5);
  });

  test('each group shows its starts, its moves and the way back, as buttons with the texts of their rows', async () => {
    await setup();
    await onTheWay();
    for (const g of MOVES.on_the_way.groups) {
      const el = groupOf(g.name);
      expect(idsIn(el.querySelector('[data-field="moves"]'))).toEqual(g.moves);
      expect(idsIn(el.querySelector('[data-field="way-back"]'))).toEqual(g.way_back);
      for (const id of [...g.moves, ...g.way_back]) {
        const row = rowOf(id);
        expect(within(el).getAllByRole('button', { name: `From ${row.from} to ${row.to}. ${row.sentence}` }).length).toBeGreaterThan(0);
      }
      for (const s of g.starts) expect(el).toHaveTextContent(s);
      if (g.way_back_text !== null) expect(el.querySelector('[data-field="way-back"]')).toHaveTextContent(g.way_back_text);
    }
    // The ways back of the table: the usage limit comes back by itself, a failure and a cancellation by a person.
    expect(idsIn(groupOf('Waiting for another item').querySelector('[data-field="way-back"]'))).toEqual(['blockers-finished']);
    expect(idsIn(groupOf('A usage limit').querySelector('[data-field="way-back"]'))).toEqual(['work-started']);
    expect(groupOf('A usage limit')).toHaveTextContent('Vertair starts the work again by itself.');
    expect(groupOf('A failure')).toHaveTextContent('A person sets "ready", and the work starts again.');
    expect(groupOf('A cancellation')).toHaveTextContent('A person can set "ready" again.');
  });

  test('a group that waits for a person carries the words, and only such a group', async () => {
    await setup();
    await onTheWay();
    for (const g of MOVES.on_the_way.groups) {
      expect(groupOf(g.name).querySelector('[data-mark="waits-for-person"]') !== null).toBe(g.waits_for_person);
    }
    expect(within(groupOf('A question to a person')).getByText('Waits for a person')).toBeInTheDocument();
  });

  test('a button in a group shows who, why and the conditions of all kinds of the row, each sentence once', async () => {
    const { user } = await setup();
    await onTheWay();
    const row = rowOf('work-stuck');
    const button = within(groupOf('A question to a person')).getByRole('button', { name: `From ${row.from} to ${row.to}. ${row.sentence}` });
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const detail = document.getElementById(button.getAttribute('aria-controls')!)!;
    expect(within(detail).getByText(row.maker)).toBeInTheDocument();
    const stops = [...new Set(Object.values(row.conditions).flat())];
    const shown = detail.querySelector('[data-part="stops"]')!;
    if (stops.length === 0) expect(shown).toHaveTextContent('Nothing else is checked.');
    else expect([...shown.querySelectorAll('li')].map((li) => li.textContent)).toEqual(stops);
    // A row of several kinds whose conditions repeat shows each sentence once.
    const shared = MOVES.moves.find((r) => r.kinds.length > 1 && Object.values(r.conditions).flat().length > new Set(Object.values(r.conditions).flat()).size)!;
    const group = MOVES.on_the_way.groups.find((g) => [...g.moves, ...g.way_back].includes(shared.id))!;
    const b = within(groupOf(group.name)).getAllByRole('button', { name: `From ${shared.from} to ${shared.to}. ${shared.sentence}` })[0];
    await user.click(b);
    const items = [...document.getElementById(b.getAttribute('aria-controls')!)!.querySelectorAll('[data-part="stops"] li')].map((li) => li.textContent);
    expect(items).toEqual([...new Set(Object.values(shared.conditions).flat())]);
    expect(new Set(items).size).toBe(items.length);
  });

  test('"All moves" is closed at first and, opened, lists each kind with its starts first and then its rows', async () => {
    const { user } = await setup();
    const part = await screen.findByTestId('all-moves');
    const button = within(part).getByRole('button', { name: 'All moves' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(part.querySelector('li')).toBeNull();
    expect((await onTheWay()).compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await openAllMoves(user);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect([...part.querySelectorAll('[data-kind]')].map((k) => k.getAttribute('data-kind'))).toEqual(MOVES.kinds.map((k) => k.id));
    for (const k of MOVES.kinds) {
      const el = part.querySelector(`[data-kind="${k.id}"]`)!;
      expect(within(el as HTMLElement).getByRole('heading', { name: k.name })).toBeInTheDocument();
      const items = [...el.querySelectorAll('li')];
      const starts = MOVES.starts.filter((s) => s.kinds.includes(k.id)).map((s) => s.sentence);
      const rows = MOVES.moves.filter((r) => r.kinds.includes(k.id)).map((r) => r.full_sentence);
      expect(items.map((li) => li.textContent)).toEqual([...starts, ...rows]);
      expect(items.slice(0, starts.length).every((li) => li.hasAttribute('data-start'))).toBe(true);
    }
    // A row with several kinds stands under each of them.
    const shared = MOVES.moves.find((r) => r.kinds.length > 1)!;
    for (const kind of shared.kinds) expect(part.querySelector(`[data-kind="${kind}"]`)).toHaveTextContent(shared.full_sentence);
  });

  test('the number of sentences is the number of rows, once for each of their kinds, and the starts', async () => {
    const { user } = await setup();
    const part = await openAllMoves(user);
    const count = MOVES.moves.reduce((n, r) => n + r.kinds.length, 0) + MOVES.starts.reduce((n, s) => n + s.kinds.length, 0);
    expect(part.querySelectorAll('li')).toHaveLength(count);
    expect([...part.querySelectorAll('li')].map((li) => li.textContent)).toEqual(allSentences());
    // Every row of the answer is there.
    for (const r of MOVES.moves) expect(part).toHaveTextContent(r.full_sentence);
  });

  test('one more row that no path names shows its sentence; the same answer without it does not', async () => {
    const extra = {
      id: 'extra-row',
      kinds: ['task', 'release'],
      from: '"ready"',
      to: '"cancelled"',
      maker: 'A person',
      sentence: 'A test row that no path names.',
      conditions: { task: [], release: [] },
      full_sentence: 'A person moves a task or a bug or a release from "ready" to "cancelled". A test row that no path names.',
    };
    MOVES.moves.push(extra);
    try {
      const { user } = await setup();
      const part = await openAllMoves(user);
      expect(within(part).getAllByText(extra.full_sentence)).toHaveLength(2);
      expect(part.querySelectorAll('li')).toHaveLength(allSentences().length);
    } finally {
      MOVES.moves.pop();
      cleanup();
    }
    expect(MOVES.moves.some((r) => r.id === extra.id)).toBe(false);
    const { user } = await setup();
    const part = await openAllMoves(user);
    expect(part).not.toHaveTextContent(extra.full_sentence);
    expect(part.querySelectorAll('li')).toHaveLength(allSentences().length);
  });

  test('shows no row id, with every button of the groups pressed and all moves open', async () => {
    const { user } = await setup();
    const p = await onTheWay();
    await openAllMoves(user);
    const ids = MOVES.moves.map((m) => m.id);
    const texts: string[] = [];
    for (const b of within(p).getAllByRole('button')) {
      await user.click(b);
      texts.push(document.body.textContent ?? '', b.getAttribute('aria-label') ?? '');
    }
    for (const t of texts) for (const id of ids) expect(t).not.toContain(id);
  }, 30_000);
});

describe('the gates of "Build and release" (R19 to R23)', () => {
  const sentence = (m: { id: string; from: string; to: string }) => `From ${m.from} to ${m.to}. ${rowOf(m.id).sentence}`;
  const gateButtons = (p: WorkItemPath) => within(screen.getByTestId(`path-steps-${p.id}`)).queryAllByRole('button', { name: 'Human Approval' });

  /** Every part of every line of an open path, as `<step>:<row>:<id>:<part>`, in the order they stand. */
  function loopParts(p: WorkItemPath): string[] {
    const items = [...screen.getByTestId(`path-steps-${p.id}`).children];
    return items.flatMap((li, i) =>
      [...li.querySelectorAll('[data-gutter]')].flatMap((g) =>
        [...g.querySelectorAll('[data-loop]')].map((l) => `${i}:${g.getAttribute('data-gutter')}:${l.getAttribute('data-loop')}:${l.getAttribute('data-loop-part')}`),
      ),
    );
  }

  /** Replaces a path of the answer for one test, and puts it back. */
  async function withPath(id: string, change: (p: WorkItemPath) => void, run: () => Promise<void>) {
    const at = MOVES.paths.findIndex((p) => p.id === id);
    const saved = MOVES.paths[at];
    const copy = structuredClone(saved);
    change(copy);
    MOVES.paths[at] = copy;
    try {
      await run();
    } finally {
      MOVES.paths[at] = saved;
      cleanup();
    }
  }

  test('A7: four gates, on story, task or bug, release and approval, each saying who decides, how it is passed and failed, and where a failure leads', async () => {
    const { user } = await setup();
    const found: string[] = [];
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const buttons = gateButtons(p);
      expect(buttons).toHaveLength(gatesOf(p).length);
      for (const [n, { at, gate }] of gatesOf(p).entries()) {
        found.push(p.id);
        const li = screen.getByTestId(`path-steps-${p.id}`).children[at];
        const button = buttons[n];
        expect(li.contains(button)).toBe(true);
        // The words of the loop stand below the gate while it is closed.
        expect(button.closest('[data-gate]')).toHaveTextContent(gate.words);
        await user.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'true');
        const text = document.getElementById(button.getAttribute('aria-controls')!)!;
        expect(text.querySelector('[data-part="decides"]')).toHaveTextContent(gate.decides);
        expect(text.querySelector('[data-part="passed"]')!.textContent).toBe(sentence(gate.pass));
        expect([...text.querySelectorAll('[data-part="failed"]')].map((f) => f.textContent)).toEqual([sentence(gate.fail)]);
        expect([...text.querySelectorAll('dd[data-part="leads"]')].map((f) => f.textContent)).toEqual([gate.words]);
        for (const label of ['Who decides', 'How it is passed', 'How it is failed', 'Where a failure leads']) expect(text).toHaveTextContent(label);
      }
    }
    expect(found).toEqual(['story', 'task', 'release', 'approval']);
    // Core's words and sentences, as the brief names them.
    const story = gatesOf(pathOf('story'))[0].gate;
    expect([story.decides, story.pass.id, story.fail.id, story.words]).toEqual(['A person', 'story-accepted', 'story-rejected', 'Returns to in-progress.']);
    const task = gatesOf(pathOf('task'))[0].gate;
    expect([task.pass, task.fail]).toEqual([
      { id: 'hand-task', from: 'in-review', to: 'done' },
      { id: 'hand-task', from: 'in-review', to: 'in-progress' },
    ]);
  });

  test('a status without a gate shows none, and only the four gates stand on the page', async () => {
    const { user } = await setup();
    let total = 0;
    for (const p of MOVES.paths) {
      await user.click(await toggle(p.name));
      const items = [...screen.getByTestId(`path-steps-${p.id}`).children];
      p.steps.forEach((s, i) => expect(items[i].querySelector('[data-gate]') !== null).toBe(s.type === 'status' && s.gate !== null && s.gate !== undefined));
      total += document.querySelectorAll('[data-path-detail] [data-gate]').length;
    }
    expect(total).toBe(4);
  });

  test('R21: each loop runs from its gate back to the first step with the status where the work goes on', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    // proposed, hand-story, ready, work-started, in-progress (4), four events, the moves into in-review, in-review (10).
    expect(loopParts(pathOf('story'))).toEqual([
      '4:step:in-review->in-progress:end',
      ...[5, 6, 7, 8, 9].map((i) => `${i}:step:in-review->in-progress:middle`),
      '10:step:in-review->in-progress:middle',
      '10:gate:in-review->in-progress:start',
    ]);
    await user.click(await toggle('Task or bug'));
    const task = pathOf('task');
    const taskTarget = task.steps.findIndex((s) => s.type === 'status' && s.statuses.includes('in-progress'));
    const taskGate = gatesOf(task)[0].at;
    const parts = loopParts(task);
    expect(parts[0]).toBe(`${taskTarget}:step:in-review->in-progress:end`);
    expect(parts.at(-1)).toBe(`${taskGate}:gate:in-review->in-progress:start`);
    expect(parts).toHaveLength(taskGate - taskTarget + 2);
    expect(document.querySelector('[data-path-detail="task"] [data-field="ends-at"]')).toBeNull();
  });

  test('R21: the release and the approval say that the item ends, and the line goes to the start of the new item', async () => {
    const { user } = await setup();
    await user.click(await toggle('Release'));
    const release = pathOf('release');
    const { at, gate } = gatesOf(release)[0];
    expect(gate.words).toBe('Ends at cancelled. A new item starts at proposed.');
    expect(release.steps[0]).toMatchObject({ type: 'status', statuses: ['proposed'] });
    const parts = loopParts(release);
    expect(parts[0]).toBe('0:step:in-review->proposed:end');
    expect(parts.at(-1)).toBe(`${at}:gate:in-review->proposed:start`);
    expect(parts.filter((x) => x.endsWith(':middle'))).toHaveLength(at);
    const detail = document.querySelector('[data-path-detail="release"]') as HTMLElement;
    expect(detail.querySelector('[data-field="ends-at"]')).toHaveTextContent('cancelled');
    expect(detail.querySelector('[data-gate]')).toHaveTextContent(gate.words);

    await user.click(await toggle('Approval'));
    const approval = pathOf('approval');
    const a = gatesOf(approval)[0];
    expect(a.gate.words).toBe('Ends at cancelled. A new item starts at ready.');
    // The new item starts at the gate's own status: the line runs from the gate to the row of that status.
    expect(a.at).toBe(0);
    expect(loopParts(approval)).toEqual(['0:step:ready->ready:end', '0:gate:ready->ready:start']);
    expect(document.querySelector('[data-path-detail="approval"] [data-field="ends-at"]')).toHaveTextContent('cancelled');
  });

  test('A8: a changed sentence, a changed next status and changed words in the answer change the gate', async () => {
    const saved = rowOf('story-rejected').sentence;
    rowOf('story-rejected').sentence = 'A test sentence of the rejection.';
    try {
      await withPath(
        'story',
        (p) => {
          const step = p.steps[10];
          if (step.type !== 'status' || !step.gate) throw new Error('the story has its gate at in-review');
          step.gate = { ...step.gate, fail: { ...step.gate.fail, to: 'ready' }, returns_to: 'ready', words: 'Test words: back to ready.' };
        },
        async () => {
          const { user } = await setup();
          await user.click(await toggle('Story'));
          const button = gateButtons(pathOf('story'))[0];
          expect(button.closest('[data-gate]')).toHaveTextContent('Test words: back to ready.');
          await user.click(button);
          const text = document.getElementById(button.getAttribute('aria-controls')!)!;
          expect(text.querySelector('[data-part="failed"]')!.textContent).toBe('From in-review to ready. A test sentence of the rejection.');
          expect(text.querySelector('dd[data-part="leads"]')).toHaveTextContent('Test words: back to ready.');
          const parts = loopParts(pathOf('story'));
          expect(parts[0]).toBe('2:step:in-review->ready:end');
          expect(parts.at(-1)).toBe('10:gate:in-review->ready:start');
        },
      );
    } finally {
      rowOf('story-rejected').sentence = saved;
    }
  });

  test('A8: gate null, or no key, shows no gate and no line, and the rejection stands again among the exceptions', async () => {
    for (const drop of [(s: { gate?: unknown }) => (s.gate = null), (s: { gate?: unknown }) => delete s.gate]) {
      await withPath(
        'story',
        (p) => drop(p.steps[10] as { gate?: unknown }),
        async () => {
          const { user } = await setup();
          await user.click(await toggle('Story'));
          const detail = document.querySelector('[data-path-detail="story"]') as HTMLElement;
          expect(detail.querySelector('[data-gate]')).toBeNull();
          expect(detail.querySelector('[data-loop]')).toBeNull();
          expect(detail.querySelector('[data-status="in-review"]')).toHaveTextContent('Waits for a person');
          expect(screen.getByTestId('path-exceptions-story').querySelector('[data-exception="story-rejected"]')).not.toBeNull();
        },
      );
    }
  });

  test('a gate whose status no step before it holds draws no line, and still says where a failure leads', async () => {
    await withPath(
      'story',
      (p) => {
        const step = p.steps[10];
        if (step.type !== 'status' || !step.gate) throw new Error('the story has its gate at in-review');
        step.gate = { ...step.gate, returns_to: 'no-such-status', words: 'Test words.' };
      },
      async () => {
        const { user } = await setup();
        await user.click(await toggle('Story'));
        const detail = document.querySelector('[data-path-detail="story"]') as HTMLElement;
        expect(detail.querySelector('[data-loop]')).toBeNull();
        expect(detail.querySelector('[data-gate]')).toHaveTextContent('Test words.');
      },
    );
  });

  test('R23: the gate opens by keyboard, its text follows it in the reading order, and one text is open at a time', async () => {
    const { user } = await setup();
    await user.click(await toggle('Story'));
    const gate = gateButtons(pathOf('story'))[0];
    const moveIn = screen.getByRole('button', { name: sentence({ id: 'work-on-beta', from: 'in-progress', to: 'in-review' }) });
    moveIn.focus();
    await user.tab();
    expect(gate).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(gate).toHaveAttribute('aria-expanded', 'true');
    expect(gate).toHaveFocus();
    const text = document.getElementById(gate.getAttribute('aria-controls')!)!;
    expect(text).toHaveAttribute('data-gate-text');
    const accepted = screen.getByRole('button', { name: sentence({ id: 'story-accepted', from: 'in-review', to: 'done' }) });
    expect(gate.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text.compareDocumentPosition(accepted) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.tab();
    expect(accepted).toHaveFocus();
    // Opening a move closes the gate's text, and opening the gate closes the move's.
    await user.keyboard('{Enter}');
    expect(accepted).toHaveAttribute('aria-expanded', 'true');
    expect(gate).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-gate-text]')).toBeNull();
    await user.click(gate);
    expect(accepted).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelectorAll('[data-selected], [data-gate-text]')).toHaveLength(1);
    await user.keyboard(' ');
    expect(gate).toHaveAttribute('aria-expanded', 'false');
    // A screen reader reads the loop in words: every part of the line is hidden, the words stand in the gate.
    for (const loop of document.querySelectorAll('[data-loop]')) expect(loop.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(gate.closest('[data-gate]')).toHaveTextContent('Returns to in-progress.');
  });
});

import { act, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { FeatureDetail, FeatureStart } from '../platform/features';
import { announceWorkItem, type WorkItem } from '../platform/workItems';
import { featureDetail, mockApi, renderApp, SEEDED_FEATURES, SEEDED_PRD, type MockOptions } from '../testing/mockApi';
import { NOT_LISTED_TEXT } from './FeatureModal';
import { REQUESTED_TEXT, START_LABEL, TASK_LINK_TEXT, TOKENS_TEXT } from './StartFeature';

// Features View REQ-12 (the feature modal) and REQ-13 (its tokens), through the whole page against the mocked API.

const seeded = (key: string) => SEEDED_FEATURES.features.find((f) => f.key === key)!;
const story = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'vertair-source',
  type: 'story',
  display_name: `Item ${id}`,
  status: 'ready',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
  ...patch,
});

/** Row 3, "Features View", with every part of the modal. */
const FULL: FeatureDetail = featureDetail(seeded('row-3'), {
  stateReason: 'Some stories have started, and not all are done.',
  shippedIn: { version: 'v10.10.0', releaseId: 'rel-1', runsHere: true },
  causes: [
    { kind: 'open-decision', item: { id: 'd1', name: 'Which colour?' } },
    { kind: 'blocked', item: { id: 's2', name: 'Second story' } },
    { kind: 'failed-check', item: { id: 'c2', name: 'Check of the second story' } },
  ],
  storyList: [
    {
      id: 's1',
      name: 'First story',
      status: 'done',
      subtasks: [
        { id: 't1', name: 'First subtask', status: 'done' },
        { id: 't2', name: 'Cancelled subtask', status: 'cancelled' },
      ],
      decisions: [],
      pullRequests: [{ url: 'https://github.com/o/r/pull/1' }],
      check: { id: 'c1', verdict: 'pass' },
    },
    { id: 's2', name: 'Second story', status: 'blocked', subtasks: [], decisions: [{ id: 'd1', name: 'Which colour?' }], pullRequests: [], check: { id: 'c2', verdict: 'fail' } },
  ],
  tokens: { input: 1234, output: 567, cacheWrite: 89, cacheRead: 1011, unknownSteps: 2 },
  replaces: [{ key: 'replaced-1', name: 'Replaced Plan' }],
  replacedBy: [{ key: 'row-4', name: 'One Story Started' }],
});

const ITEMS = [story('s1', { display_name: 'First story', status: 'done' }), story('s2', { display_name: 'Second story', status: 'blocked' }), story('t1', { display_name: 'First subtask', type: 'subtask' })];

const singleReads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.startsWith('/api/features/')).map((r) => r.path);
const card = (key: string) => document.querySelector<HTMLElement>(`[data-feature="${key}"]`)!;
const featureDialog = (name: string) => screen.findByRole('dialog', { name });

function setup(hash: string, options: MockOptions = {}) {
  const api = mockApi({ workItems: ITEMS, feature: (key) => (key === 'row-3' ? FULL : key === 'missing' ? undefined : featureDetail(seeded(key))), ...options });
  const user = renderApp(hash);
  return { api, user };
}

/** Opens row 3 from its card, as a person does. */
async function openFromCard(options: MockOptions = {}) {
  const got = setup('#/features?prd=prd-ui', options);
  const name = await screen.findByRole('link', { name: 'Features View' });
  expect(card('row-3').contains(name)).toBe(true);
  name.focus();
  await got.user.click(name);
  const d = await featureDialog('Features View');
  await within(d).findByText('First story');
  return { ...got, d, name };
}

describe('opening and the parts (REQ-12)', () => {
  it('opens over the view from a card, reads the feature by its key, and keeps the view behind out of reach', async () => {
    const { api, d } = await openFromCard();
    expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-3');
    expect(singleReads(api)).toEqual(['/api/features/row-3']);
    expect(d).toHaveAttribute('aria-modal', 'true');
    expect(d).toHaveFocus();
    expect(screen.getByRole('heading', { level: 1, name: 'Features' }).closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
  });

  it('shows the parts in the order of REQ-12: name, state, marks, causes, documents, Replaces, Replaced by, stories, tokens', async () => {
    const { d } = await openFromCard();
    const order = ['state', 'marks', 'causes', 'documents', 'replaces', 'replaced-by', 'tokens'].map((f) => d.querySelector(`[data-field="${f}"]`)!);
    const stories = within(d).getByRole('region', { name: 'Stories' });
    const parts = [within(d).getByRole('heading', { level: 2 }), ...order.slice(0, 6), stories, order[6]];
    for (let i = 1; i < parts.length; i++) expect(parts[i - 1].compareDocumentPosition(parts[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(d.querySelector('[data-field="state"]')).toHaveTextContent('In progress. Some stories have started, and not all are done.');
    expect(d.querySelector('[data-mark="attention"]')).toHaveTextContent('Needs attention');
    expect(d.querySelector('[data-mark="shipped"]')).toHaveTextContent('Shipped in v10.10.0, running here');
  });

  it('lets the heading become narrower than its longest word, so Close stays inside a phone window', async () => {
    const { d } = await openFromCard();
    const heading = d.querySelector('#feature-title')!;
    expect(heading).toHaveClass('min-w-0', 'break-words');
    expect(within(d).getByRole('button', { name: 'Close' })).toHaveClass('shrink-0');
  });

  it('names the item of each cause, and each opens in the work item modal', async () => {
    const { d } = await openFromCard();
    const causes = [...d.querySelectorAll('[data-cause]')].map((c) => c.textContent);
    expect(causes).toEqual(['Open decision: Which colour?', 'Blocked: Second story', 'Failed check: Check of the second story']);
    expect(within(d.querySelector<HTMLElement>('[data-field="causes"]')!).getByRole('link', { name: 'Check of the second story' })).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&item=c2');
  });

  it('shows the task report: each story with its status and subtasks, its open decisions, its pull requests and its last verdict', async () => {
    const { d } = await openFromCard();
    const first = d.querySelector<HTMLElement>('[data-story="s1"]')!;
    expect(within(first).getByRole('link', { name: 'First story' })).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&item=s1');
    expect(first.querySelector('[data-field="status"]')).toHaveTextContent('done');
    expect([...first.querySelectorAll('[data-subtask]')].map((s) => s.textContent)).toEqual(['First subtaskdone', 'Cancelled subtaskcancelled']);
    expect(within(first).getByRole('link', { name: 'First subtask' })).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&item=t1');
    const pr = within(first).getByRole('link', { name: 'https://github.com/o/r/pull/1' });
    expect(pr).toHaveAttribute('href', 'https://github.com/o/r/pull/1');
    expect(pr).toHaveAttribute('target', '_blank');
    expect(pr).toHaveAttribute('rel', 'noreferrer');
    // A check opens by its own id.
    expect(first.querySelector('[data-field="check"]')).toHaveTextContent('Last check: pass');
    expect(within(first.querySelector<HTMLElement>('[data-field="check"]')!).getByRole('link')).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&item=c1');
    const second = d.querySelector<HTMLElement>('[data-story="s2"]')!;
    expect(second.querySelector('[data-decision="d1"]')).toHaveTextContent('Open decision: Which colour?');
    expect(within(second.querySelector<HTMLElement>('[data-decision="d1"]')!).getByRole('link')).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&item=d1');
  });

  it('writes doc into the address from "Specification" and "PRD", and keeps the other parameters; the document modal opens above it', async () => {
    const { d, user } = await openFromCard();
    const spec = within(d).getByRole('link', { name: 'Specification' });
    expect(spec).toHaveAttribute('href', '#/features?prd=prd-ui&open=row-3&doc=doc-row-3');
    expect(within(d).getByRole('link', { name: 'PRD' })).toHaveAttribute('href', `#/features?prd=prd-ui&open=row-3&doc=${SEEDED_PRD.ui}`);
    await user.click(spec);
    await waitFor(() => expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-3&doc=doc-row-3'));
    // The document modal (REQ-12) opens above the feature modal, which turns inert.
    const dialogs = await waitFor(() => {
      const all = screen.getAllByRole('dialog');
      expect(all).toHaveLength(2);
      return all;
    });
    expect(dialogs).toContain(d);
    expect(d.closest('[inert]')).not.toBeNull();
  });

  it('names the features of "Replaces" and "Replaced by", and each name opens that feature in the modal', async () => {
    const { d, user } = await openFromCard();
    expect(d.querySelector('[data-field="replaces"]')).toHaveTextContent('Replaces: Replaced Plan');
    expect(d.querySelector('[data-field="replaced-by"]')).toHaveTextContent('Replaced by: One Story Started');
    await user.click(within(d).getByRole('link', { name: 'One Story Started' }));
    expect(await featureDialog('One Story Started')).toBe(d);
    expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-4');
    expect(within(d).queryByText('First story')).toBeNull();
  });

  it('shows "No specification yet" and "No stories" for a planned row, and no part without content', async () => {
    setup('#/features?open=row-10');
    const d = await featureDialog('Planned Row');
    expect(within(d).getByText('No specification yet')).toBeInTheDocument();
    expect(within(d).queryByRole('link', { name: 'Specification' })).toBeNull();
    expect(within(d).getByRole('link', { name: 'PRD' })).toBeInTheDocument();
    expect(within(d).getByRole('region', { name: 'Stories' })).toHaveTextContent('No stories');
    for (const f of ['marks', 'causes', 'replaces', 'replaced-by', 'tokens']) expect(d.querySelector(`[data-field="${f}"]`)).toBeNull();
  });

  it('shows no PRD link for a feature without a PRD', async () => {
    setup('#/features?open=no-prd');
    const d = await featureDialog('Without A PRD');
    expect(within(d).getByRole('link', { name: 'Specification' })).toBeInTheDocument();
    expect(within(d).queryByRole('link', { name: 'PRD' })).toBeNull();
  });

  it('shows "This feature is not in the list now." and "Close" for a key that Core does not know', async () => {
    const { user } = setup('#/features?open=missing');
    const d = await featureDialog(NOT_LISTED_TEXT);
    expect(within(d).getAllByRole('button').map((b) => b.textContent)).toEqual(['Close']);
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features');
  });

  it("shows Core's message when the read fails, and reads again on request", async () => {
    const { api, user } = setup('#/features?open=row-3');
    let fail = true;
    api.on((req) => (req.path === '/api/features/row-3' && fail ? { status: 500, body: { error: 'Core is down.' } } : undefined));
    const d = await featureDialog('Feature');
    expect(await within(d).findByRole('alert')).toHaveTextContent('Core is down.');
    fail = false;
    await user.click(within(d).getByRole('button', { name: 'Read again' }));
    expect(await featureDialog('Features View')).toBe(d);
    expect(within(d).queryByRole('alert')).toBeNull();
  });
});

describe('the tokens (REQ-13)', () => {
  it('shows the total in the form of the work item modal', async () => {
    const { d } = await openFromCard();
    expect(d.querySelector('[data-field="tokens"]')).toHaveTextContent('Tokens: 1,234 input, 567 output, 89 cache write, 1,011 cache read. 2 steps did not report their counts.');
  });

  it('shows "No tokens are recorded." when all five numbers are zero', async () => {
    setup('#/features?open=row-4');
    const d = await featureDialog('One Story Started');
    expect(d.querySelector('[data-field="tokens"]')).toHaveTextContent(/^No tokens are recorded\.$/);
  });
});

describe('closing, focus and Back (REQ-12)', () => {
  it.each(['button', 'escape'])('closes by %s, removes only open from the address, and gives the focus back to the card', async (how) => {
    const { d, user, name } = await openFromCard();
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?prd=prd-ui');
    await waitFor(() => expect(name).toHaveFocus());
  });

  it('keeps Tab inside the dialog', async () => {
    const { d, user } = await openFromCard();
    within(d).getByRole('button', { name: 'Close' }).focus();
    await user.tab({ shift: true });
    expect(d.contains(document.activeElement)).toBe(true);
    const links = within(d).getAllByRole('link');
    links[links.length - 1].focus();
    await user.tab();
    expect(within(d).getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('closes by Back when it was opened from the page', async () => {
    const { name } = await openFromCard();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?prd=prd-ui');
    await waitFor(() => expect(name).toHaveFocus());
  });

  it('an address opened directly closes in place, and the focus goes to the heading of the view', async () => {
    const { user } = setup('#/features?open=row-3&group=delivered');
    const d = await featureDialog('Features View');
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features?group=delivered');
    expect(screen.getByRole('heading', { level: 1, name: 'Features' })).toHaveFocus();
  });

  it('opens a story above it and, on its close, gives the focus back to the story link; then its own close gives it to the card', async () => {
    const { d, user, name } = await openFromCard();
    const storyLink = within(d).getByRole('link', { name: 'First story' });
    await user.click(storyLink);
    const item = await screen.findByRole('dialog', { name: 'First story' });
    expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-3&item=s1');
    expect(item).toHaveFocus();
    expect(d.closest('[inert]')).not.toBeNull();
    // Escape closes the top modal only.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'First story' })).toBeNull());
    expect(window.location.hash).toBe('#/features?prd=prd-ui&open=row-3');
    expect(screen.getByRole('dialog', { name: 'Features View' })).toBe(d);
    expect(d.closest('[inert]')).toBeNull();
    await waitFor(() => expect(storyLink).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(name).toHaveFocus());
  });

  it('gives the focus back in a browser that refuses focus inside an inert tree', async () => {
    // jsdom lets an element inside an inert tree take focus; a browser does not.
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) focus.call(this, options);
    });
    try {
      const { d, user, name } = await openFromCard();
      const storyLink = within(d).getByRole('link', { name: 'First story' });
      await user.click(storyLink);
      await screen.findByRole('dialog', { name: 'First story' });
      await user.keyboard('{Escape}');
      await waitFor(() => expect(storyLink).toHaveFocus());
      await user.keyboard('{Escape}');
      await waitFor(() => expect(name).toHaveFocus());
    } finally {
      spy.mockRestore();
    }
  });

  it('an address with open and item closes in order: the item, with the focus on the feature modal, then the feature, with the focus on the heading', async () => {
    const { user } = setup('#/features?open=row-3&item=s1');
    const item = await screen.findByRole('dialog', { name: 'First story' });
    const d = await featureDialog('Features View');
    expect(item).toHaveFocus();
    expect(d.closest('[inert]')).not.toBeNull();
    await user.click(within(item).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'First story' })).toBeNull());
    expect(window.location.hash).toBe('#/features?open=row-3');
    await waitFor(() => expect(d).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features');
    expect(screen.getByRole('heading', { level: 1, name: 'Features' })).toHaveFocus();
  });

  it('lies below the search panel that an address names with it: the modal is inert and Escape closes the panel only', async () => {
    const { user } = setup('#/features?open=row-3&search=story');
    const d = await featureDialog('Features View');
    const panel = await screen.findByRole('dialog', { name: /search/i });
    expect(d.closest('[inert]')).not.toBeNull();
    expect(panel.closest('[inert]')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /search/i })).toBeNull());
    expect(window.location.hash).toBe('#/features?open=row-3');
    expect(screen.getByRole('dialog', { name: 'Features View' })).toBe(d);
    await waitFor(() => expect(d).toHaveFocus());
  });
});

describe('reading again and late answers (REQ-12)', () => {
  it('reads the feature again on a change in the work item modal, and keeps its content on the screen meanwhile', async () => {
    const { api, d } = await openFromCard();
    let release: () => void = () => {};
    const held = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
    api.on((req) => (req.path === '/api/features/row-3' ? held : undefined));
    act(() => announceWorkItem(ITEMS[0]));
    await waitFor(() => expect(singleReads(api)).toEqual(['/api/features/row-3', '/api/features/row-3']));
    expect(within(d).getByText('First story')).toBeInTheDocument();
    expect(within(d).queryByText('Loading…')).toBeNull();
    await act(async () => release());
    expect(within(d).getByText('First story')).toBeInTheDocument();
  });

  it('never shows the answer for an earlier feature that arrives after a later one opened', async () => {
    const { api, user } = setup('#/features?open=row-3');
    let release: () => void = () => {};
    const held = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
    api.on((req) => (req.path === '/api/features/row-3' ? held : undefined));
    const d = await featureDialog('Feature');
    expect(within(d).getByText('Loading…')).toBeInTheDocument();
    window.location.hash = '#/features?open=row-4';
    expect(await featureDialog('One Story Started')).toBe(d);
    await act(async () => release());
    await act(async () => {});
    expect(screen.getByRole('dialog', { name: 'One Story Started' })).toBe(d);
    expect(within(d).queryByText('First story')).toBeNull();
    void user;
  });
});

describe('the link "Feature" in the work item modal (REQ-12)', () => {
  it("goes to the Features view with the feature open, the story's project as project, and the work item modal closed", async () => {
    const feature = { id: 'doc-row-3', name: 'vertair-source/prds/work-in-the-ui/features/row-3.md' };
    const { user } = setup('#/tasks?project=alpha&item=s9', {
      workItems: [story('s9', { project: 'alpha', display_name: 'Story with a feature', feature })],
      features: () => SEEDED_FEATURES,
      feature: undefined,
    });
    const item = await screen.findByRole('dialog', { name: 'Story with a feature' });
    await user.click(await within(item).findByRole('link', { name: feature.name }));
    const d = await featureDialog('Features View');
    expect(window.location.hash).toBe('#/features?project=alpha&open=doc-row-3');
    expect(screen.queryByRole('dialog', { name: 'Story with a feature' })).toBeNull();
    await waitFor(() => expect(d).toHaveFocus());
  });
});

// Reshape Features REQ-16 without the split: the product owner removed it, so the modal offers no split.
describe('no split of a feature (Reshape Features REQ-16)', () => {
  it('the modal of a planned feature shows no button whose name contains "Split", to a person who may request', async () => {
    const MAY = [{ project: 'vertair-source', folder: 'vertair-source/prds', repository: 'vertair-source', reason: null }];
    const { api } = setup('#/features?open=row-5', { prdRequestProjects: MAY });
    const d = await featureDialog('Nothing Started');
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/prd-requests/projects')).toBe(true));
    await screen.findByRole('link', { name: 'Features View' });
    expect(within(d).queryAllByRole('button', { name: /split/i })).toEqual([]);
    expect(within(d).queryByRole('form')).toBeNull();
  });
});

// Reshape Features REQ-16, the start, inside the feature modal.
describe('the start of a feature (Reshape Features REQ-16)', () => {
  const BRIEF = { id: '11111111-2222-5333-8444-555555555555', name: 'build-brief-reshape.md' };
  const OFFERED: FeatureStart = {
    offered: true,
    missing: null,
    links: [],
    brief: BRIEF,
    approval: 'Approved by Vertair Manager.',
    covers: [{ key: 'row-10', name: 'Planned Row' }],
    task: null,
  };
  const TASK = story(`task-${BRIEF.id}`, { type: 'task', display_name: 'Write the stories' });

  /** Opens row 10, a planned feature; `start` is what its reads give now, and a test may change it between reads. */
  async function openPlanned(first: FeatureStart = OFFERED, options: MockOptions = {}) {
    const now = { start: first };
    const got = setup('#/features?open=row-10', {
      workItems: [...ITEMS, TASK],
      feature: (key) => (key === 'row-10' ? featureDetail(seeded('row-10'), { start: now.start, replaces: [{ key: 'row-3', name: 'Features View' }] }) : featureDetail(seeded(key))),
      ...options,
    });
    const d = await featureDialog('Planned Row');
    await within(d).findByRole('button', { name: START_LABEL });
    return { ...got, d, now };
  }
  /** The reads of row 10 alone, without the start's POST. */
  const reads = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/features/row-10');
  const confirmation = (d: HTMLElement) => d.querySelector<HTMLElement>('[data-field="start-confirmation"]');

  it('shows the start after the links to the documents and to other features, and before the stories', async () => {
    const { d } = await openPlanned();
    const order = [...d.querySelectorAll('[data-field], section')].map((e) => e.getAttribute('data-field') ?? e.getAttribute('aria-label'));
    const at = (name: string) => order.indexOf(name);
    expect(at('documents')).toBeLessThan(at('replaces'));
    expect(at('replaces')).toBeLessThan(at('start'));
    expect(at('start')).toBeLessThan(at('Stories'));
  });

  it('opens the confirmation inside the feature modal, not as another dialog', async () => {
    const { d, user } = await openPlanned();
    await user.click(within(d).getByRole('button', { name: START_LABEL }));
    expect(within(d).getByText(TOKENS_TEXT)).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toEqual([d]);
  });

  it('after a success the feature modal reads its feature again, and the sentence, its link and the focus stay inside it', async () => {
    const { d, user, api, now } = await openPlanned();
    await user.click(within(d).getByRole('button', { name: START_LABEL }));
    now.start = { ...OFFERED, offered: false, missing: 'The stories are requested.', brief: null, approval: null, covers: [], task: TASK.id };
    const before = reads(api).length;
    await user.click(within(confirmation(d)!).getByRole('button', { name: 'Start' }));
    const done = await within(d).findByRole('status');
    expect(done).toHaveTextContent(REQUESTED_TEXT);
    await waitFor(() => expect(reads(api).length).toBeGreaterThan(before));
    await act(async () => {});
    expect(within(d).getByRole('status')).toHaveTextContent(REQUESTED_TEXT);
    expect(within(within(d).getByRole('status')).getByRole('link', { name: TASK_LINK_TEXT })).toHaveAttribute('href', `#/features?open=row-10&item=${TASK.id}`);
    expect(d.contains(document.activeElement)).toBe(true);
  });

  it('when the read of the task fails, the feature modal still reads its feature again', async () => {
    const { d, user, api } = await openPlanned(OFFERED, { workItems: ITEMS });
    await user.click(within(d).getByRole('button', { name: START_LABEL }));
    const before = reads(api).length;
    await user.click(within(confirmation(d)!).getByRole('button', { name: 'Start' }));
    await within(d).findByText(REQUESTED_TEXT);
    await waitFor(() => expect(reads(api).length).toBe(before + 1));
    expect(within(d).getByText(REQUESTED_TEXT)).toBeInTheDocument();
  });

  it('a read again while the confirmation is open keeps what it showed, and it sends that brief', async () => {
    const { d, user, api, now } = await openPlanned();
    await user.click(within(d).getByRole('button', { name: START_LABEL }));
    now.start = { ...OFFERED, brief: { id: '99999999-2222-5333-8444-555555555555', name: 'newer-brief.md' }, approval: 'Newer words.', covers: [{ key: 'row-5', name: 'Nothing Started' }] };
    const before = reads(api).length;
    act(() => announceWorkItem(ITEMS[0]));
    await waitFor(() => expect(reads(api).length).toBe(before + 1));
    await act(async () => {});
    const c = confirmation(d)!;
    expect(within(c).getByRole('link', { name: BRIEF.name })).toBeInTheDocument();
    expect(within(c).queryByText('newer-brief.md')).toBeNull();
    expect(within(c).queryByText('Newer words.')).toBeNull();
    await user.click(within(c).getByRole('button', { name: 'Start' }));
    await within(d).findByText(REQUESTED_TEXT);
    expect(api.startRequests).toEqual([{ key: 'row-10', body: { brief: BRIEF.id } }]);
  });

  it('a new feature key closes the confirmation, and it never shows in, or starts, the other feature', async () => {
    const { d, user, api } = await openPlanned(OFFERED, {
      feature: (key) => featureDetail(seeded(key), { start: key === 'row-10' || key === 'row-5' ? OFFERED : undefined }),
    });
    await user.click(within(d).getByRole('button', { name: START_LABEL }));
    expect(confirmation(d)).not.toBeNull();
    window.location.hash = '#/features?open=row-5';
    expect(await featureDialog('Nothing Started')).toBe(d);
    await within(d).findByRole('button', { name: START_LABEL });
    expect(confirmation(d)).toBeNull();
    expect(within(d).queryByText(TOKENS_TEXT)).toBeNull();
    expect(api.startRequests).toEqual([]);
  });

  it('the whole start goes with the keyboard alone', async () => {
    const { d, user, api } = await openPlanned();
    const open = within(d).getByRole('button', { name: START_LABEL });
    open.focus();
    await user.keyboard('{Enter}');
    const c = confirmation(d)!;
    expect(c).toHaveFocus();
    await user.tab();
    expect(within(c).getByRole('link', { name: BRIEF.name })).toHaveFocus();
    await user.tab();
    expect(within(c).getByRole('button', { name: 'Start' })).toHaveFocus();
    await user.tab();
    expect(within(c).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(within(d).getByRole('button', { name: START_LABEL })).toHaveFocus();
    expect(api.startRequests).toEqual([]);
    await user.keyboard('{Enter}');
    await user.tab();
    await user.tab();
    expect(within(confirmation(d)!).getByRole('button', { name: 'Start' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const done = await within(d).findByRole('status');
    await waitFor(() => expect(done).toHaveFocus());
    await user.tab();
    expect(within(done).getByRole('link', { name: TASK_LINK_TEXT })).toHaveFocus();
    expect(api.startRequests).toHaveLength(1);
  });
});

import { act, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { FeatureDetail } from '../platform/features';
import { announceWorkItem, type WorkItem } from '../platform/workItems';
import { featureDetail, mockApi, renderApp, SEEDED_FEATURES, SEEDED_PRD, type MockOptions } from '../testing/mockApi';
import { NOT_LISTED_TEXT } from './FeatureModal';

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

// Reshape Features REQ-16: "Split feature" and its form inside the modal.
describe('splitting a feature (Reshape Features REQ-16)', () => {
  const MAY = [{ project: 'vertair-source', folder: 'vertair-source/prds', repository: 'vertair-source', reason: null }];
  const splitButton = (d: HTMLElement) => within(d).queryByRole('button', { name: 'Split feature' });

  it('shows "Split feature" for a Planned feature that is not replaced, to a person who may request', async () => {
    setup('#/features?open=row-5', { prdRequestProjects: MAY });
    const d = await featureDialog('Nothing Started');
    expect(await within(d).findByRole('button', { name: 'Split feature' })).toBeInTheDocument();
  });

  it('shows no "Split feature" for a feature in progress, a delivered or a replaced one, or to a person without the right', async () => {
    const replacedPlanned = { ...seeded('row-5'), key: 'row-5', replaced: true };
    for (const [hash, options, name] of [
      ['#/features?open=row-3', { prdRequestProjects: MAY }, 'Features View'],
      ['#/features?open=row-1', { prdRequestProjects: MAY }, 'All Stories Done'],
      ['#/features?open=row-5', { prdRequestProjects: MAY, feature: () => featureDetail(replacedPlanned) }, 'Nothing Started'],
      ['#/features?open=row-5', {}, 'Nothing Started'],
      ['#/features?open=row-5', { prdRequestProjects: [{ ...MAY[0], reason: { error: 'AGENT_NOT_ENABLED', message: 'No.' } }] }, 'Nothing Started'],
    ] as const) {
      const { api } = setup(hash, options as MockOptions);
      const d = await featureDialog(name);
      await waitFor(() => expect(api.requests.some((r) => r.path === '/api/prd-requests/projects')).toBe(true));
      await screen.findByRole('link', { name: 'Features View' });
      expect(splitButton(d)).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('opens the form inside the modal, sends a split of the one feature, and links the drafting task over the same view', async () => {
    const { api, user } = setup('#/features?open=row-5', { prdRequestProjects: MAY });
    const d = await featureDialog('Nothing Started');
    await user.click(await within(d).findByRole('button', { name: 'Split feature' }));
    const form = within(d).getByRole('form', { name: 'Split feature' });
    expect(within(form).getByRole('listitem')).toHaveTextContent('Nothing Started');
    const text = within(form).getByRole('textbox', { name: 'How should it be divided?' });
    expect(text).toHaveFocus();
    expect(within(form).getByRole('button', { name: 'Request the split' })).toBeDisabled();
    await user.type(text, 'By screen.');
    await user.click(within(form).getByRole('button', { name: 'Request the split' }));
    expect(await within(form).findByRole('status')).toHaveTextContent('The agent is drafting. You get a review task when it stops.');
    const body = api.reshapeRequests[0];
    expect(body).toEqual({ id: body.id, project: 'vertair-source', action: 'split', features: ['row-5'], text: 'By screen.' });
    expect(within(form).getByRole('link', { name: 'Open the drafting task' })).toHaveAttribute('href', `#/features?open=row-5&item=${body.id}`);
    // The form is not in the address.
    expect(window.location.hash).toBe('#/features?open=row-5');
  });

  it('a refusal keeps the text; Cancel gives the focus back to "Split feature"', async () => {
    const { user } = setup('#/features?open=row-5', {
      prdRequestProjects: MAY,
      reshape: () => ({ status: 409, body: { error: 'FEATURE_IN_REQUEST', message: 'Nothing Started is in another open request.', draftingTask: 'task-9' } }),
    });
    const d = await featureDialog('Nothing Started');
    await user.click(await within(d).findByRole('button', { name: 'Split feature' }));
    const form = within(d).getByRole('form', { name: 'Split feature' });
    await user.type(within(form).getByRole('textbox'), 'In two.');
    await user.click(within(form).getByRole('button', { name: 'Request the split' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Nothing Started is in another open request.');
    expect(within(alert).getByRole('link', { name: 'Open the drafting task' })).toHaveAttribute('href', '#/features?open=row-5&item=task-9');
    expect(within(form).getByRole('textbox')).toHaveValue('In two.');
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(within(d).queryByRole('form')).toBeNull();
    expect(within(d).getByRole('button', { name: 'Split feature' })).toHaveFocus();
  });

  it('with the form open, Tab stays inside the modal and Escape closes the modal as before', async () => {
    const { user } = setup('#/features?open=row-5', { prdRequestProjects: MAY });
    const d = await featureDialog('Nothing Started');
    const split = await within(d).findByRole('button', { name: 'Split feature' });
    split.focus();
    await user.keyboard('{Enter}');
    const form = within(d).getByRole('form', { name: 'Split feature' });
    expect(within(form).getByRole('textbox')).toHaveFocus();
    for (let i = 0; i < 12; i++) {
      await user.tab();
      expect(d.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/features');
  });
});

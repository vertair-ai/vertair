import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import type { ReshapeAction, ReshapeRequest } from '../platform/features';
import { mockApi, type MockOptions } from '../testing/mockApi';
import { DRAFTING_TEXT, RESHAPE_LOST, ReshapeForm, TEXT_LABELS } from './ReshapeForm';

// Reshape Features REQ-16, the forms: the merge form and the split form, against the mocked Core.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TWO = [
  { key: 'row-5', name: 'Nothing Started' },
  { key: 'row-10', name: 'Planned Row' },
];

function setup(action: ReshapeAction, options: MockOptions = {}, features = action === 'merge' ? TWO : TWO.slice(0, 1)) {
  const api = mockApi(options);
  const onCancel = vi.fn();
  const onDone = vi.fn();
  const user = userEvent.setup();
  render(<ReshapeForm action={action} project="vertair-source" features={features} taskLink={(id) => `#/features?item=${id}`} onCancel={onCancel} onDone={onDone} />);
  const form = screen.getByRole('form', { name: action === 'merge' ? 'Merge features' : 'Split feature' });
  const text = () => within(form).getByRole('textbox', { name: new RegExp(TEXT_LABELS[action].replace('?', '\\?')) });
  const send = () => within(form).getByRole('button', { name: action === 'merge' ? 'Request the merge' : 'Request the split' });
  return { api, user, form, text, send, onCancel, onDone };
}

describe('the merge form', () => {
  test('it names the chosen features and has the optional field "What should the merged feature achieve?"', () => {
    const { form, text, send } = setup('merge');
    expect(within(within(form).getByRole('list', { name: 'Chosen features' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Nothing Started', 'Planned Row']);
    expect(text()).not.toBeRequired();
    expect(within(form).getByText('What should the merged feature achieve?')).toBeInTheDocument();
    expect(send()).toBeEnabled();
  });

  test('an empty text is sent as it is, with the form\'s id, the project, the action and the keys', async () => {
    const { api, user, send } = setup('merge');
    await user.click(send());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    expect(api.reshapeRequests).toHaveLength(1);
    const body: ReshapeRequest = api.reshapeRequests[0];
    expect(Object.keys(body).sort()).toEqual(['action', 'features', 'id', 'project', 'text']);
    expect(body).toEqual({ id: body.id, project: 'vertair-source', action: 'merge', features: ['row-5', 'row-10'], text: '' });
    expect(body.id).toMatch(UUID);
  });

  test('after success it shows the sentence of REQ-16 with a link to the drafting task, and Close leaves the form', async () => {
    const { api, user, text, send, form, onDone } = setup('merge');
    await user.type(text(), 'One view of the work.');
    await user.click(send());
    const done = await within(form).findByRole('status');
    expect(done).toHaveTextContent(DRAFTING_TEXT);
    const id = api.reshapeRequests[0].id;
    expect(within(done).getByRole('link', { name: 'Open the drafting task' })).toHaveAttribute('href', `#/features?item=${id}`);
    expect(api.reshapeRequests[0].text).toBe('One view of the work.');
    expect(within(form).queryByRole('textbox')).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Close' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  test('two forms opened one after the other make two ids', async () => {
    const first = setup('merge');
    await first.user.click(first.send());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    const firstId = first.api.reshapeRequests[0].id;
    document.body.innerHTML = '';
    const second = setup('merge');
    await second.user.click(second.send());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    expect(second.api.reshapeRequests[0].id).not.toBe(firstId);
  });
});

describe('the split form', () => {
  test('its field "How should it be divided?" is required, so the request waits for a text that is not blank', async () => {
    const { api, user, text, send } = setup('split');
    expect(text()).toBeRequired();
    expect(send()).toBeDisabled();
    await user.type(text(), '   ');
    expect(send()).toBeDisabled();
    await user.type(text(), 'By the two screens.');
    expect(send()).toBeEnabled();
    await user.click(send());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    expect(api.reshapeRequests[0]).toMatchObject({ action: 'split', features: ['row-5'], text: '   By the two screens.' });
  });

  test('Cancel leaves the form and sends nothing', async () => {
    const { api, user, form, onCancel } = setup('split');
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(api.reshapeRequests).toHaveLength(0);
  });
});

describe('once for each request', () => {
  test('a second press while the request runs sends one request', async () => {
    const { api, user, send } = setup('merge');
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path !== '/api/feature-requests') return undefined;
      await held;
      return undefined;
    });
    const button = send();
    await user.click(button);
    expect(button).toBeDisabled();
    // A press that the disabled state does not stop: a submit by Enter or a second click in the same frame.
    act(() => button.closest('form')!.requestSubmit());
    await act(async () => release());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    expect(api.reshapeRequests).toHaveLength(1);
  });

  test('a repeat after a lost answer sends the same id and the same values, so Core keeps one request', async () => {
    const { api, user, text, send } = setup('split');
    let calls = 0;
    api.on((req) => {
      if (req.path !== '/api/feature-requests') return undefined;
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return undefined;
    });
    await user.type(text(), 'In two.');
    await user.click(send());
    expect(await screen.findByRole('alert')).toHaveTextContent(RESHAPE_LOST);
    expect(text()).toHaveValue('In two.');
    await user.click(send());
    await screen.findByText(DRAFTING_TEXT, { exact: false });
    // The first call never reached the default route, so it is not recorded there; the second is the same body.
    expect(api.reshapeRequests).toHaveLength(1);
    const sent = api.requests.filter((r) => r.path === '/api/feature-requests').map((r) => JSON.parse(r.body as string));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });
});

describe('a refusal', () => {
  test("it shows Core's sentence and keeps the choice and the text", async () => {
    const { user, text, send, form } = setup('merge', {
      reshape: () => ({ status: 409, body: { error: 'FEATURES_OF_TWO_PRDS', message: 'Nothing Started and Planned Row belong to two PRDs.' } }),
    });
    await user.type(text(), 'Keep this.');
    await user.click(send());
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Nothing Started and Planned Row belong to two PRDs.');
    expect(within(alert).queryByRole('link')).toBeNull();
    expect(text()).toHaveValue('Keep this.');
    expect(within(within(form).getByRole('list', { name: 'Chosen features' })).getAllByRole('listitem')).toHaveLength(2);
    expect(send()).toBeEnabled();
  });

  test('a feature that is already in a request shows a link to that drafting task beside the sentence', async () => {
    const { user, send, form } = setup('merge', {
      reshape: () => ({ status: 409, body: { error: 'FEATURE_IN_REQUEST', message: 'Planned Row is in another open request.', draftingTask: 'task-other' } }),
    });
    await user.click(send());
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Planned Row is in another open request.');
    expect(within(alert).getByRole('link', { name: 'Open the drafting task' })).toHaveAttribute('href', '#/features?item=task-other');
  });
});

describe('the keyboard and the width', () => {
  test('the field takes the focus when the form opens, and the request goes with the keyboard alone', async () => {
    const { api, user, text, form } = setup('split');
    expect(text()).toHaveFocus();
    await user.keyboard('In two parts.');
    await user.tab();
    expect(within(form).getByRole('button', { name: 'Request the split' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const done = await within(form).findByRole('status');
    await waitFor(() => expect(done).toHaveFocus());
    expect(api.reshapeRequests[0].text).toBe('In two parts.');
    await user.tab();
    expect(within(done).getByRole('link', { name: 'Open the drafting task' })).toHaveFocus();
    await user.tab();
    expect(within(form).getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  test.each([
    ['a refusal', () => ({ status: 409, body: { error: 'FEATURES_OF_TWO_PRDS', message: 'They belong to two PRDs.' } })],
    ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('after %s the focus is on the button again, although a browser takes it from a disabled button', async (_, answer) => {
    const { user, form, send } = setup('merge', {
      reshape: () => {
        // jsdom leaves the focus on a disabled button; a browser does not.
        (document.activeElement as HTMLElement).blur();
        return answer();
      },
    });
    await user.click(send());
    await within(form).findByRole('alert');
    await waitFor(() => expect(send()).toHaveFocus());
  });

  test('a person who moved to another control while the request ran keeps the focus there', async () => {
    const { user, form, text, send } = setup('merge', {
      reshape: () => {
        text().focus();
        return { status: 409, body: { error: 'FEATURES_OF_TWO_PRDS', message: 'They belong to two PRDs.' } };
      },
    });
    await user.click(send());
    await within(form).findByRole('alert');
    await waitFor(() => expect(send()).toBeEnabled());
    expect(text()).toHaveFocus();
  });

  test('a long name wraps inside the form at 360 pixels', () => {
    const long = 'A'.repeat(200);
    const { form } = setup('split', {}, [{ key: 'row-5', name: long }]);
    expect(form).toHaveClass('min-w-0');
    expect(within(form).getByText(long)).toHaveClass('break-words', 'min-w-0');
    expect(within(form).getByRole('textbox')).toHaveClass('w-full', 'min-w-0');
  });
});

import { configure, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { openDocument, type MockApi } from '../testing/mockApi';
import { docText, caretAt, type as typeText } from '../testing/editor';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const NO_ANSWER = 'Vertair did not answer, so it is not known whether this save arrived. Your text is still on this page. Press Save again.';
const BROWSER_TEXT = 'NetworkError when attempting to fetch resource.';

const saveButton = () => screen.getByRole('button', { name: 'Save document' });

/** The first save gets no answer: its `fetch` rejects as a browser's does. Later saves are answered as usual. */
function noAnswerToFirstSave(api: MockApi) {
  let first = true;
  api.on((req) => {
    if (req.method !== 'PUT' || !first) return undefined;
    first = false;
    throw new TypeError(BROWSER_TEXT);
  });
}

describe('a save without an answer', () => {
  test('shows that it is not known whether the save arrived; the text stays, unsaved, and a second Save saves and removes the message', async () => {
    const { user, api } = await openDocument('Mine\n');
    noAnswerToFirstSave(api);
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(NO_ANSWER);
    expect(screen.queryByText(BROWSER_TEXT, { exact: false })).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(saveButton()).toHaveTextContent(/^Save$/);
    expect(saveButton()).toBeEnabled();
    expect(api.saves).toHaveLength(0);

    await user.click(saveButton());
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0].text).toBe('Mine!\n');
    await vi.waitFor(() => expect(screen.queryByText(NO_ANSWER)).toBeNull());
    await vi.waitFor(() => expect(screen.queryByLabelText('unsaved changes')).toBeNull());
    await vi.waitFor(() => expect(saveButton()).toHaveTextContent(/^Saved$/));
  });

  test("a save that Core refuses shows Core's own text, as before", async () => {
    const { user, api } = await openDocument('Mine\n');
    api.on((req) => (req.method === 'PUT' ? { status: 500, body: { error: 'no room' } } : undefined));
    caretAt('Mine');
    typeText('!');
    await user.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('no room');
    expect(screen.queryByText(NO_ANSWER)).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });
});

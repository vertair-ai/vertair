import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { openDocument } from '../testing/mockApi';
import { docText } from '../testing/editor';
import { editThreadMessage, parseCommentThreads } from '../comment-threads';

vi.setConfig({ testTimeout: 30000 });

// Any message can be edited, with a warning for someone else's words (REQ-17).

const A = 'c20260910143022a3f9c1';
const REF = 'git/library/docs/a.md';
const AGENT = 'architect-agent:75a079f6';
const DOC =
  `Para one [💬](#md-thread-${A}) here.\n\n<!--\n@thread ${A}\n@status open\n\n` +
  `[User | 2026-09-10T14:30:22+02:00]\nFirst?\n\n` +
  `[User | 2026-09-10T14:31:00+02:00]\nMy reply.\n\n` +
  `[${AGENT} | 2026-09-10T14:32:00+02:00]\nAgent answer.\n-->\n`;

type U = ReturnType<typeof userEvent.setup>;
const side = () => within(screen.getByRole('complementary', { name: 'Comments' }));
const pencil = (n: number) => side().getByRole('button', { name: `Edit message ${n}` });
const box = () => side().queryByRole('textbox', { name: 'Edit comment' }) as HTMLTextAreaElement | null;
const reloadButton = () => screen.getByRole('button', { name: /^(Reload|Reloading…)$/ });

async function setup(text = DOC) {
  const env = await openDocument(text, { username: 'User' });
  await env.user.click(screen.getByRole('button', { name: 'Comments' }));
  await env.user.click(await screen.findByRole('button', { name: /First\?/ }));
  return env;
}

async function retype(user: U, text: string) {
  const b = box()!;
  await user.clear(b);
  if (text !== '') await user.type(b, text);
}

describe('editing any message', () => {
  test('each message has its own pencil, named by its place', async () => {
    await setup();
    expect(pencil(1)).toBeEnabled();
    expect(pencil(2)).toBeEnabled();
    expect(pencil(3)).toBeEnabled();
    expect(side().queryByRole('button', { name: 'Edit thread' })).toBeNull();
  });

  test('17.1: editing the second of three messages changes only its text in the source', async () => {
    const { user, save } = await setup();
    await user.click(pencil(2));
    expect(box()!.value).toBe('My reply.');
    await retype(user, 'My better reply.');
    await user.click(side().getByRole('button', { name: 'Save' }));
    expect(box()).toBeNull();
    const text = await save();
    expect(text).toBe(DOC.replace('My reply.', 'My better reply.'));
    const [m1, m2, m3] = parseCommentThreads(text)[0].messages;
    expect(m1.body).toBe('First?');
    expect(m2).toMatchObject({ author: 'User', timestamp: '2026-09-10T14:31:00+02:00', body: 'My better reply.' });
    expect(m3.body).toBe('Agent answer.');
  });

  test('17.2: an agent\u2019s pencil asks a question that names the agent, with the focus on Cancel', async () => {
    const { user } = await setup();
    await user.click(pencil(3));
    const dialog = await screen.findByRole('dialog', { name: `Edit ${AGENT}'s message?` });
    expect(dialog).toHaveTextContent(
      `This message was written by ${AGENT}, not by you. Change it only if you mean to change someone else's text.`,
    );
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Edit message' })).toBeInTheDocument();
    expect(box()).toBeNull();
  });

  test('17.3: a cancelled question opens no edit box, with the button or with Escape', async () => {
    const { user, api } = await setup();
    await user.click(pencil(3));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(box()).toBeNull();
    await user.click(pencil(3));
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(box()).toBeNull();
    expect(screen.queryByLabelText('unsaved changes')).toBeNull();
    expect(api.saves).toHaveLength(0);
  });

  test('the question comes each time; after "Edit message" the agent\u2019s text is changed and its author kept', async () => {
    const { user, save } = await setup();
    await user.click(pencil(3));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Edit message' }));
    expect(box()!.value).toBe('Agent answer.');
    await user.click(side().getByRole('button', { name: 'Cancel' }));
    await user.click(pencil(3));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Edit message' }));
    await retype(user, 'Agent answer, corrected.');
    await user.click(side().getByRole('button', { name: 'Save' }));
    expect(await save()).toBe(DOC.replace('Agent answer.', 'Agent answer, corrected.'));
  });

  test('17.4: the person\u2019s own message opens the edit box at once', async () => {
    const { user } = await setup();
    await user.click(pencil(2));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(box()).toHaveFocus();
    expect(box()!.value).toBe('My reply.');
  });

  test('the author is compared exactly with the account name', async () => {
    const { user } = await setup(DOC.replace('[User | 2026-09-10T14:31:00', '[user | 2026-09-10T14:31:00'));
    await user.click(pencil(2));
    expect(await screen.findByRole('dialog', { name: "Edit user's message?" })).toBeInTheDocument();
  });

  test('17.5: with only spaces in the box, Save is disabled', async () => {
    const { user } = await setup();
    await user.click(pencil(1));
    await retype(user, '   ');
    expect(side().getByRole('button', { name: 'Save' })).toBeDisabled();
    await retype(user, 'x');
    expect(side().getByRole('button', { name: 'Save' })).toBeEnabled();
    await retype(user, '');
    expect(side().getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  test('while one box is open the other pencils are disabled', async () => {
    const { user } = await setup();
    await user.click(pencil(2));
    expect(pencil(1)).toBeDisabled();
    expect(pencil(2)).toBeDisabled();
    expect(pencil(3)).toBeDisabled();
    await user.click(side().getByRole('button', { name: 'Cancel' }));
    expect(pencil(1)).toBeEnabled();
    expect(pencil(3)).toBeEnabled();
  });

  test('one undo takes the edit back, byte for byte', async () => {
    const { user, save } = await setup();
    await user.click(pencil(2));
    await retype(user, 'Changed');
    await user.click(side().getByRole('button', { name: 'Save' }));
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await save()).toBe(DOC);
  });

  test('a message changed by a reload while its box is open is not written, and the box stays with an alert', async () => {
    const { user, api } = await setup();
    await user.click(pencil(2));
    await retype(user, 'Mine');
    const changed = editThreadMessage(DOC, { id: A, ordinal: 0 }, 'Theirs', 1);
    api.changeBehind(REF, changed);
    await user.click(reloadButton());
    const dialog = screen.queryByRole('dialog');
    // The box holds no change of the document, so the reload may ask nothing; answer it when it does.
    if (dialog !== null) await user.click(within(dialog).getByRole('button', { name: 'Discard and reload' }));
    await vi.waitFor(() => expect(docText()).toBe(changed));
    expect(box()!.value).toBe('Mine');
    await user.click(side().getByRole('button', { name: 'Save' }));
    expect(side().getByRole('alert')).toHaveTextContent('This message changed while you were writing. Copy your text and start again.');
    expect(box()).not.toBeNull();
    expect(docText()).toBe(changed);
    expect(screen.queryByLabelText('unsaved changes')).toBeNull();
  });
});

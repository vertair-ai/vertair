import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useQuestionOpen } from '../../chat/openQuestion';
import { Modal } from './Modal';

/** What the Chat dock reads: whether any blocking question is open. */
function QuestionProbe() {
  return <output data-testid="question">{String(useQuestionOpen())}</output>;
}

/** A page with a button that opens the modal, a control behind it, and the question signal. */
function Page() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Edit statuses
      </button>
      <button type="button">Behind</button>
      <QuestionProbe />
      <Modal title="Statuses of alpha" open={open} onOpenChange={setOpen}>
        <label>
          Name
          <input />
        </label>
        <button type="button">Save</button>
      </Modal>
    </>
  );
}

const question = () => screen.getByTestId('question').textContent;

async function openByKeyboard() {
  const user = userEvent.setup();
  render(<Page />);
  const opener = screen.getByRole('button', { name: 'Edit statuses' });
  await user.tab();
  expect(opener).toHaveFocus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: 'Statuses of alpha' });
  return { user, opener, dialog };
}

test('the content is a dialog named by its title, and no alert dialog', async () => {
  const { dialog } = await openByKeyboard();
  expect(dialog).toHaveAttribute('role', 'dialog');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(within(dialog).getByText('Statuses of alpha')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();
});

test('opens and closes by the keyboard alone, with the focus on "Close" and back on the opener', async () => {
  const { user, opener, dialog } = await openByKeyboard();
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus());
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(opener).toHaveFocus());
});

test('Tab and Shift+Tab stay inside while it is open', async () => {
  const { user, dialog } = await openByKeyboard();
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus());
  for (let i = 0; i < 6; i++) {
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  for (let i = 0; i < 6; i++) {
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  expect(screen.getByRole('button', { name: 'Behind', hidden: true })).not.toHaveFocus();
});

test('Escape closes it and the focus returns to the opener', async () => {
  const { user, opener, dialog } = await openByKeyboard();
  await user.click(within(dialog).getByRole('textbox', { name: 'Name' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(opener).toHaveFocus());
});

test('a click on "Close" closes it and the focus returns to the opener', async () => {
  const { user, opener, dialog } = await openByKeyboard();
  await user.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(opener).toHaveFocus());
});

test('the question signal is true while it is open and false after it closes', async () => {
  const user = userEvent.setup();
  render(<Page />);
  expect(question()).toBe('false');
  await user.click(screen.getByRole('button', { name: 'Edit statuses' }));
  await screen.findByRole('dialog');
  expect(question()).toBe('true');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(question()).toBe('false');
});

test('an opener gone from the page while it was open takes no focus back, and nothing throws', async () => {
  function Gone() {
    const [open, setOpen] = useState(false);
    const [shown, setShown] = useState(true);
    return (
      <>
        {shown && (
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
        )}
        <Modal
          title="T"
          open={open}
          onOpenChange={(o) => {
            setOpen(o);
          }}
        >
          <button type="button" onClick={() => setShown(false)}>
            Drop the opener
          </button>
        </Modal>
      </>
    );
  }
  const user = userEvent.setup();
  render(<Gone />);
  await user.click(screen.getByRole('button', { name: 'Open' }));
  await user.click(await screen.findByRole('button', { name: 'Drop the opener' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
});

test('below 768 pixels the modal uses the full width, scrolls a tall content inside and never sideways', async () => {
  const { dialog } = await openByKeyboard();
  // jsdom lays nothing out, so the classes that Tailwind turns into these rules are what can be checked here.
  const own = dialog.className.split(/\s+/);
  expect(own).toEqual(expect.arrayContaining(['w-full', 'inset-x-0', 'overflow-hidden']));
  // Every width rule besides the full one applies from md (768 pixels) up.
  expect(own.filter((c) => /^(max-)?w-/.test(c))).toEqual(['w-full']);
  const body = screen.getByTestId('modal-body');
  expect(body.className.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-y-auto', 'overflow-x-hidden']));
});

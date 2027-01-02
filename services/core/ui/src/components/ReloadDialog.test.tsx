import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { ChangedNotice } from './ChangedNotice';
import { ReloadDialog } from './ReloadDialog';

/** The question before a reload and the notice of a changed document (REQ-08). */

function ask() {
  const onCancel = vi.fn();
  const onReload = vi.fn();
  const opener = document.body.appendChild(document.createElement('button'));
  opener.textContent = 'Reload';
  opener.focus();
  const r = render(<ReloadDialog name="plan.md" onCancel={onCancel} onReload={onReload} />);
  return { onCancel, onReload, opener, ...r };
}

afterEach(() => document.body.replaceChildren());

describe('ReloadDialog', () => {
  test('the texts and the two buttons', () => {
    ask();
    const dialog = screen.getByRole('dialog', { name: 'Reload plan.md?' });
    expect(dialog).toHaveAccessibleDescription('Your unsaved changes will be discarded and the file read again from its source.');
    expect(screen.getAllByRole('button', { hidden: false }).map((b) => b.textContent)).toEqual(['Reload', 'Cancel', 'Discard and reload']);
  });

  test('Cancel has the focus, and Enter on it changes nothing', () => {
    const { onCancel, onReload } = ask();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    // A button's Enter is its click.
    fireEvent.keyDown(cancel, { key: 'Enter' });
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onReload).not.toHaveBeenCalled();
  });

  test('Discard and reload answers onReload', () => {
    const { onCancel, onReload } = ask();
    fireEvent.click(screen.getByRole('button', { name: 'Discard and reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('Escape answers Cancel and goes no further', () => {
    const { onCancel, onReload } = ask();
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    document.removeEventListener('keydown', outside);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onReload).not.toHaveBeenCalled();
    expect(outside).not.toHaveBeenCalled();
  });

  test('Tab and Shift+Tab stay inside the question', () => {
    ask();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const reload = screen.getByRole('button', { name: 'Discard and reload' });
    reload.focus();
    expect(fireEvent.keyDown(reload, { key: 'Tab' })).toBe(false);
    expect(cancel).toHaveFocus();
    expect(fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(reload).toHaveFocus();
    // Between the two, the browser moves the focus itself.
    cancel.focus();
    expect(fireEvent.keyDown(cancel, { key: 'Tab' })).toBe(true);
  });

  test('the focus goes back where it was when the question closes', () => {
    const { opener, unmount } = ask();
    unmount();
    expect(opener).toHaveFocus();
  });

  test('the question is at most 380 pixels wide, with 16 pixels of space at each side', () => {
    ask();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('w-full', 'max-w-[380px]');
    expect(dialog.parentElement).toHaveClass('px-4');
  });
});

describe('ChangedNotice', () => {
  test('a status bar with its text and a Reload button', () => {
    const onReload = vi.fn();
    render(<ChangedNotice busy={false} onReload={onReload} />);
    const bar = screen.getByRole('status');
    expect(bar).toHaveTextContent('This document has changed');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  test('while busy the button says Reloading… and is disabled', () => {
    const onReload = vi.fn();
    render(<ChangedNotice busy onReload={onReload} />);
    const button = screen.getByRole('button', { name: 'Reloading…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onReload).not.toHaveBeenCalled();
  });
});

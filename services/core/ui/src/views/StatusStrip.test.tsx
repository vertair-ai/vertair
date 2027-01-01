import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { PARKED_TEXT, StatusStrip, type StripStatus } from './StatusStrip';

const STATUSES: StripStatus[] = [
  { name: 'ready', count: 3, shown: true },
  { name: 'in-progress', count: 0, shown: false },
  { name: 'done', count: 12, shown: true },
  { name: 'blocked', count: 0, shown: true, refines: 'in-progress' },
];

const strip = () => screen.getByRole('group', { name: 'Status' });
const buttons = () => within(strip()).getAllByRole('button');
const button = (name: string) => buttons().find((b) => b.dataset.status === name)!;

test('the strip is a group named "Status" and draws the statuses in the order given', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  expect(buttons().map((b) => b.dataset.status)).toEqual(['ready', 'in-progress', 'done', 'blocked']);
  const reversed = [...STATUSES].reverse();
  render(<StatusStrip statuses={reversed} onToggle={() => {}} />);
  const second = screen.getAllByRole('group', { name: 'Status' })[1];
  expect(within(second).getAllByRole('button').map((b) => b.dataset.status)).toEqual(['blocked', 'done', 'in-progress', 'ready']);
});

test('each status shows its number, a zero too', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  const count = (name: string) => button(name).querySelector('[data-field="count"]')!.textContent;
  expect(count('ready')).toBe('3');
  expect(count('in-progress')).toBe('0');
  expect(count('done')).toBe('12');
  expect(count('blocked')).toBe('0');
  expect(screen.getByRole('button', { name: /^ready 3$/ })).toBeInTheDocument();
});

test('an own status says "refines", then the built-in status, and a built-in status does not', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  expect(button('blocked')).toHaveTextContent('refines in-progress');
  expect(screen.getByRole('button', { name: 'blocked 0 refines in-progress' })).toBeInTheDocument();
  for (const name of ['ready', 'in-progress', 'done']) expect(button(name)).not.toHaveTextContent('refines');
});

test('aria-pressed says whether each column shows', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  expect(button('ready')).toHaveAttribute('aria-pressed', 'true');
  expect(button('in-progress')).toHaveAttribute('aria-pressed', 'false');
  expect(button('done')).toHaveAttribute('aria-pressed', 'true');
});

test('the state has a sign that is not a colour: a mark and a struck-out name', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  const mark = (name: string) => button(name).querySelector('[data-field="mark"]')!;
  expect(mark('ready')).toHaveTextContent('✓');
  expect(mark('in-progress')).toHaveTextContent('○');
  expect(mark('ready').textContent).not.toBe(mark('in-progress').textContent);
  expect(within(button('in-progress')).getByText('in-progress')).toHaveClass('line-through');
  expect(within(button('ready')).getByText('ready')).not.toHaveClass('line-through');
});

test('a press by mouse calls onToggle with the name, and the strip keeps no state of its own', async () => {
  const onToggle = vi.fn();
  const user = userEvent.setup();
  render(<StatusStrip statuses={STATUSES} onToggle={onToggle} />);
  await user.click(button('ready'));
  expect(onToggle).toHaveBeenCalledTimes(1);
  expect(onToggle).toHaveBeenCalledWith('ready');
  expect(button('ready')).toHaveAttribute('aria-pressed', 'true');
  await user.click(button('in-progress'));
  expect(onToggle).toHaveBeenLastCalledWith('in-progress');
});

test('a press by keyboard, Enter or Space, calls onToggle with the name', async () => {
  const onToggle = vi.fn();
  const user = userEvent.setup();
  render(<StatusStrip statuses={STATUSES} onToggle={onToggle} />);
  await user.tab();
  expect(button('ready')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onToggle).toHaveBeenLastCalledWith('ready');
  await user.tab();
  expect(button('in-progress')).toHaveFocus();
  await user.keyboard(' ');
  expect(onToggle).toHaveBeenLastCalledWith('in-progress');
  expect(onToggle).toHaveBeenCalledTimes(2);
});

test('parked disables the buttons and says "Parked shows every status."', async () => {
  const onToggle = vi.fn();
  const user = userEvent.setup();
  render(<StatusStrip statuses={STATUSES} parked onToggle={onToggle} />);
  expect(screen.getByText(PARKED_TEXT)).toBeInTheDocument();
  expect(PARKED_TEXT).toBe('Parked shows every status.');
  for (const b of buttons()) expect(b).toBeDisabled();
  await user.click(button('ready'));
  expect(onToggle).not.toHaveBeenCalled();
});

test('disabled alone disables the buttons without the sentence', async () => {
  const onToggle = vi.fn();
  const user = userEvent.setup();
  render(<StatusStrip statuses={STATUSES} disabled onToggle={onToggle} />);
  expect(screen.queryByText(PARKED_TEXT)).not.toBeInTheDocument();
  for (const b of buttons()) expect(b).toBeDisabled();
  await user.click(button('done'));
  expect(onToggle).not.toHaveBeenCalled();
});

test('with neither, the buttons are enabled and there is no sentence', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  expect(screen.queryByText(PARKED_TEXT)).not.toBeInTheDocument();
  for (const b of buttons()) expect(b).toBeEnabled();
});

test('the strip wraps and never scrolls sideways', () => {
  render(<StatusStrip statuses={STATUSES} onToggle={() => {}} />);
  const list = within(strip()).getByRole('list');
  expect(list).toHaveClass('flex-wrap');
  expect(list.className).not.toMatch(/overflow-x-(auto|scroll)/);
  expect(strip()).toHaveClass('min-w-0');
});

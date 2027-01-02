import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { vi } from 'vitest';
import { EditBar, type EditBarProps } from './EditBar';
import { FORMATS } from './EditToolbar';
import { TOOLS } from './TableToolbar';

const target = { disabled: ['delRow'] as never[], align: null };

const setup = (over: Partial<EditBarProps> = {}) => {
  const props: EditBarProps = {
    canUndo: true,
    canRedo: false,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onFormat: vi.fn(),
    target: null,
    onAction: vi.fn(),
    onReturn: vi.fn(),
    onLeave: vi.fn(),
    onSave: vi.fn(),
    saving: false,
    dirty: true,
    inTable: false,
    ...over,
  };
  const ref = createRef<HTMLDivElement>();
  const view = render(<EditBar ref={ref} {...props} />);
  const rerender = (next: Partial<EditBarProps>) => view.rerender(<EditBar ref={ref} {...props} {...next} />);
  return { props, ref, rerender };
};

const bar = () => screen.getByRole('toolbar', { name: 'Editing' });
const names = () => within(bar()).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);

/** Dispatches the event and tells whether its default was prevented. */
const prevented = (el: Element, make: typeof createEvent.pointerDown) => {
  const e = make(el);
  fireEvent(el, e);
  return e.defaultPrevented;
};

test('the bar is one toolbar named "Editing": Save, then Undo, Redo and the formatting buttons in order', () => {
  setup();
  expect(screen.getAllByRole('toolbar')).toHaveLength(1);
  expect(names()).toEqual(['Save', 'Undo', 'Redo', ...FORMATS.map((f) => f.label)]);
});

test('the ref is the bar element, so the parent can read its height', () => {
  const { ref } = setup();
  expect(ref.current).toBe(bar());
});

test('with the caret in a table: Save, Format, then the table commands; Format and Table switch between them', () => {
  setup({ inTable: true, target });
  expect(names()).toEqual(['Save', 'Format', ...TOOLS.map((t) => t.label)]);
  expect(screen.getByRole('button', { name: 'Delete row' })).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Format' }));
  expect(names()).toEqual(['Save', 'Table', 'Undo', 'Redo', ...FORMATS.map((f) => f.label)]);

  fireEvent.click(screen.getByRole('button', { name: 'Table' }));
  expect(names()).toEqual(['Save', 'Format', ...TOOLS.map((t) => t.label)]);
});

test('the choice "Format" is cleared when the caret leaves the table', () => {
  const { rerender } = setup({ inTable: true, target });
  fireEvent.click(screen.getByRole('button', { name: 'Format' }));
  rerender({ inTable: false, target: null });
  expect(names()).toEqual(['Save', 'Undo', 'Redo', ...FORMATS.map((f) => f.label)]);
  rerender({ inTable: true, target });
  expect(screen.getByRole('button', { name: 'Format' })).toBeInTheDocument();
});

test('the table commands return when a cell gets the caret again', () => {
  setup({ inTable: true, target });
  const wrap = document.createElement('div');
  wrap.className = 'cm-table-editable';
  const cell = document.createElement('td');
  cell.dataset.row = '1';
  cell.tabIndex = 0;
  wrap.appendChild(cell);
  document.body.appendChild(wrap);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Format' }));
    act(() => cell.focus());
    expect(screen.getByRole('button', { name: 'Format' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Format' }));
    fireEvent.pointerDown(cell);
    expect(screen.getByRole('button', { name: 'Format' })).toBeInTheDocument();
  } finally {
    wrap.remove();
  }
});

test.each([
  ['pointerdown', createEvent.pointerDown],
  ['mousedown', createEvent.mouseDown],
])('%s is prevented on a button, a disabled button and a gap', (_, make) => {
  setup({ inTable: true, target });
  const gap = bar().querySelector('[role="separator"]')!;
  expect(prevented(screen.getByRole('button', { name: 'Save' }), make)).toBe(true);
  expect(prevented(screen.getByRole('button', { name: 'Insert row above' }), make)).toBe(true);
  expect(prevented(screen.getByRole('button', { name: 'Delete row' }), make)).toBe(true);
  expect(prevented(gap, make)).toBe(true);
  expect(prevented(bar(), make)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Format' }));
  expect(prevented(screen.getByRole('button', { name: 'Redo' }), make)).toBe(true);
  expect(prevented(screen.getByRole('button', { name: 'Bold' }), make)).toBe(true);
});

test('a press on the bar keeps the focus in the text', () => {
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null);
  setup();
  const text = document.createElement('div');
  text.contentEditable = 'true';
  text.tabIndex = 0;
  document.body.appendChild(text);
  try {
    text.focus();
    for (const b of within(bar()).getAllByRole('button')) {
      // A browser moves the focus on a mousedown that is not prevented; here the bar prevents it.
      if (!prevented(b, createEvent.pointerDown) || !prevented(b, createEvent.mouseDown)) b.focus();
      fireEvent.click(b);
    }
    expect(text).toHaveFocus();
  } finally {
    text.remove();
    prompt.mockRestore();
  }
});

test('each action is called once', () => {
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue('https://example.com');
  const { props } = setup({ canRedo: true });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
  fireEvent.click(screen.getByRole('button', { name: 'Bold' }));
  fireEvent.click(screen.getByRole('button', { name: 'Insert link' }));
  expect(props.onSave).toHaveBeenCalledTimes(1);
  expect(props.onUndo).toHaveBeenCalledTimes(1);
  expect(props.onRedo).toHaveBeenCalledTimes(1);
  expect(props.onFormat).toHaveBeenCalledTimes(2);
  expect(props.onFormat).toHaveBeenNthCalledWith(1, 'bold');
  expect(props.onFormat).toHaveBeenNthCalledWith(2, 'link', 'https://example.com');
  prompt.mockRestore();
});

test('each table command calls its action once', () => {
  const { props } = setup({ inTable: true, target });
  fireEvent.click(screen.getByRole('button', { name: 'Insert column right' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete row' }));
  expect(props.onAction).toHaveBeenCalledTimes(1);
  expect(props.onAction).toHaveBeenCalledWith('colRight');
});

test('the table commands keep their keyboard rules inside the bar', () => {
  const { props } = setup({ inTable: true, target });
  const first = screen.getByRole('button', { name: 'Insert row above' });
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  expect(screen.getByRole('button', { name: 'Insert row below' })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(props.onReturn).toHaveBeenCalledTimes(1);
  expect(within(screen.getByRole('group', { name: 'Table' })).getAllByRole('button').filter((b) => b.tabIndex === 0)).toHaveLength(1);
});

test('every control of the bar has the classes of 44 by 44 pixels', () => {
  setup({ inTable: true, target });
  const check = () => {
    for (const b of within(bar()).getAllByRole('button')) {
      expect(b).toHaveClass('h-11');
      expect(b.className).toMatch(/\b(w-11|min-w-\[44px\])/);
    }
  };
  check();
  fireEvent.click(screen.getByRole('button', { name: 'Format' }));
  check();
});

test('Save shows that it is saving', () => {
  setup({ saving: true });
  expect(screen.getByRole('button', { name: 'Saving…' })).toHaveTextContent('Saving…');
});

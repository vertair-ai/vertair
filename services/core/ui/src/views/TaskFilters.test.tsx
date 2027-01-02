import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskFilters, type TaskFilterChoices, type TaskFilterValues } from './TaskFilters';

const choices: TaskFilterChoices = {
  projects: ['alpha', 'beta'],
  types: ['story', 'bug'],
  prds: [
    { value: 'prd-1', label: 'One list' },
    { value: 'prd-2', label: 'Work in the UI' },
  ],
  features: [
    { value: 'feat-1', label: 'The strip' },
    { value: 'feat-2', label: 'The modal' },
  ],
};

const none: TaskFilterValues = { project: 'alpha', mine: false, parked: false };

/** A page that keeps the values and clears the five filters, as Tasks will. */
function Page({ initial = none, onChange }: { initial?: TaskFilterValues; onChange?: (name: string, value: unknown) => void }) {
  const [values, setValues] = useState<TaskFilterValues>(initial);
  return (
    <>
      <TaskFilters
        values={values}
        choices={choices}
        parkedCount={3}
        onChange={(name, value) => {
          onChange?.(name, value);
          setValues((v) => ({ ...v, [name]: value }));
        }}
        onClear={() => setValues((v) => ({ project: v.project, mine: false, parked: false }))}
      />
      <button type="button">Behind</button>
    </>
  );
}

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

const icon = (name: string | RegExp = /^Filters/) => screen.getByRole('button', { name });

async function openModal(user: ReturnType<typeof userEvent.setup>) {
  await user.click(icon());
  return screen.findByRole('dialog', { name: 'Filters' });
}

async function closeModal(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

describe('the modal is closed when the page opens', () => {
  for (const width of [360, 1280]) {
    test(`at ${width} pixels`, () => {
      setWidth(width);
      render(<Page initial={{ ...none, type: 'story' }} />);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Type' })).toBeNull();
      expect(icon('Filters, 1 set')).toBeInTheDocument();
    });
  }
});

test('the modal holds the six controls with their labels, in the order given', async () => {
  const user = userEvent.setup();
  render(<Page />);
  const dialog = await openModal(user);
  const options = (name: string) => within(within(dialog).getByRole('combobox', { name })).getAllByRole('option').map((o) => o.textContent);
  expect(options('Project')).toEqual(['alpha', 'beta']);
  expect(options('Type')).toEqual(['All', 'story', 'bug']);
  expect(options('PRD')).toEqual(['All', 'One list', 'Work in the UI']);
  expect(options('Feature')).toEqual(['All', 'The strip', 'The modal']);
  expect(within(dialog).getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
  expect(within(dialog).getByRole('checkbox', { name: 'Parked (3)' })).not.toBeChecked();
});

test('Parked shows no number while it is not known', async () => {
  const user = userEvent.setup();
  render(<TaskFilters values={none} choices={choices} parkedCount={null} onChange={() => {}} onClear={() => {}} />);
  const dialog = await openModal(user);
  expect(within(dialog).getByRole('checkbox', { name: 'Parked' })).toBeInTheDocument();
});

describe('the name of the button', () => {
  test('is "Filters" with no filter set, and Project does not count', () => {
    render(<Page />);
    expect(icon('Filters')).toBeInTheDocument();
  });

  test('counts Type, PRD, Feature, Assigned to me and Parked', () => {
    render(<Page initial={{ project: 'alpha', type: 'story', prd: 'prd-1', feature: 'feat-1', mine: true, parked: true }} />);
    expect(icon('Filters, 5 set')).toBeInTheDocument();
  });

  test('says "Filters, 2 set" for two', () => {
    render(<Page initial={{ ...none, type: 'bug', mine: true }} />);
    expect(icon('Filters, 2 set')).toBeInTheDocument();
  });
});

test('the strip names the chosen project, which no button removes', () => {
  render(<Page />);
  expect(screen.getByText('Project: alpha')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Remove Project/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
});

test('each active filter shows in words with a button that removes it, a PRD and a feature by their label', () => {
  render(<Page initial={{ project: 'alpha', type: 'story', prd: 'prd-2', feature: 'feat-1', mine: true, parked: true }} />);
  const list = screen.getByRole('list', { name: 'Active filters' });
  expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Type: story', 'PRD: Work in the UI', 'Feature: The strip', 'Assigned to me', 'Parked']);
  for (const words of ['Type: story', 'PRD: Work in the UI', 'Feature: The strip', 'Assigned to me', 'Parked']) {
    expect(screen.getByRole('button', { name: `Remove ${words}` })).toBeInTheDocument();
  }
  expect(screen.getByRole('button', { name: 'Clear filters' })).toBeInTheDocument();
});

test('a value the choices lack still shows, in its own words', async () => {
  const user = userEvent.setup();
  render(<Page initial={{ ...none, prd: 'prd-9' }} />);
  expect(screen.getByText('PRD: prd-9')).toBeInTheDocument();
  const dialog = await openModal(user);
  expect(within(dialog).getByRole('combobox', { name: 'PRD' })).toHaveValue('prd-9');
});

test('removing one filter keeps the others and puts the focus on the icon', async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Page initial={{ ...none, type: 'story', prd: 'prd-1' }} onChange={onChange} />);
  await user.click(screen.getByRole('button', { name: 'Remove Type: story' }));
  expect(onChange).toHaveBeenCalledWith('type', undefined);
  expect(screen.queryByText('Type: story')).toBeNull();
  expect(screen.getByText('PRD: One list')).toBeInTheDocument();
  expect(icon('Filters, 1 set')).toHaveFocus();
});

test('removing a checkbox filter calls onChange with false', async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Page initial={{ ...none, mine: true, parked: true }} onChange={onChange} />);
  await user.click(screen.getByRole('button', { name: 'Remove Assigned to me' }));
  await user.click(screen.getByRole('button', { name: 'Remove Parked' }));
  expect(onChange.mock.calls).toEqual([
    ['mine', false],
    ['parked', false],
  ]);
  expect(icon('Filters')).toHaveFocus();
});

test('"Clear filters" removes all five, keeps the project, goes away and puts the focus on the icon', async () => {
  const user = userEvent.setup();
  const onClear = vi.fn();
  function Cleared() {
    const [values, setValues] = useState<TaskFilterValues>({ project: 'alpha', type: 'story', prd: 'prd-1', feature: 'feat-2', mine: true, parked: true });
    return (
      <TaskFilters
        values={values}
        choices={choices}
        parkedCount={3}
        onChange={() => {}}
        onClear={() => {
          onClear();
          setValues({ project: values.project, mine: false, parked: false });
        }}
      />
    );
  }
  render(<Cleared />);
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('list', { name: 'Active filters' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  expect(screen.getByText('Project: alpha')).toBeInTheDocument();
  expect(icon('Filters')).toHaveFocus();
});

describe('each control calls onChange at once with its name and value', () => {
  test('the selects, with undefined for "All"', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Page onChange={onChange} />);
    const dialog = await openModal(user);
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Project' }), 'beta');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Type' }), 'bug');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'PRD' }), 'Work in the UI');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Feature' }), 'The modal');
    expect(onChange.mock.calls).toEqual([
      ['project', 'beta'],
      ['type', 'bug'],
      ['prd', 'prd-2'],
      ['feature', 'feat-2'],
    ]);
    onChange.mockClear();
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Type' }), 'All');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'PRD' }), 'All');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Feature' }), 'All');
    expect(onChange.mock.calls).toEqual([
      ['type', undefined],
      ['prd', undefined],
      ['feature', undefined],
    ]);
  });

  test('the checkboxes', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Page onChange={onChange} />);
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Assigned to me' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Parked (3)' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Assigned to me' }));
    expect(onChange.mock.calls).toEqual([
      ['mine', true],
      ['parked', true],
      ['mine', false],
    ]);
  });
});

test('a type and a PRD set in the modal show in words once it closes, with the PRD by its label', async () => {
  const user = userEvent.setup();
  render(<Page />);
  const dialog = await openModal(user);
  await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Type' }), 'story');
  await user.selectOptions(within(dialog).getByRole('combobox', { name: 'PRD' }), 'One list');
  await closeModal(user);
  expect(screen.getByText('Type: story')).toBeInTheDocument();
  expect(screen.getByText('PRD: One list')).toBeInTheDocument();
  expect(icon('Filters, 2 set')).toBeInTheDocument();
});

describe('the keyboard', () => {
  test('opens the modal by the keyboard alone, keeps the focus inside, and Escape returns it to the icon', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.tab();
    expect(icon()).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Filters' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (let i = 0; i < 10; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await closeModal(user);
    await waitFor(() => expect(icon()).toHaveFocus());
  });

  test('"Close" closes it and the focus returns to the icon', async () => {
    const user = userEvent.setup();
    render(<Page />);
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(icon()).toHaveFocus());
  });

  test('the active filters hide while the modal is open and return when it closes', async () => {
    const user = userEvent.setup();
    render(<Page initial={{ ...none, type: 'story' }} />);
    await openModal(user);
    expect(screen.queryByText('Type: story')).toBeNull();
    await closeModal(user);
    expect(screen.getByText('Type: story')).toBeInTheDocument();
  });
});

test('the strip wraps on a phone', () => {
  setWidth(360);
  render(<Page initial={{ project: 'alpha', type: 'story', prd: 'prd-1', feature: 'feat-1', mine: true, parked: true }} />);
  expect(screen.getByTestId('task-filters')).toHaveClass('flex-wrap', 'max-w-full', 'min-w-0');
  expect(screen.getByRole('list', { name: 'Active filters' })).toHaveClass('flex-wrap', 'max-w-full');
});

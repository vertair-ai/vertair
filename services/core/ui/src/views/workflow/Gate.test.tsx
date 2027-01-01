import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Gate, GateText, Loop } from './Gate';

/** The parts that draw a human approval (R19, R20, R21, R23). Every text below is a parameter, as a caller gives it. */

function OpenableGate({ name, leads }: { name?: string; leads: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Gate name={name} open={open} onToggle={() => setOpen((o) => !o)} detailId="gate-detail" leads={leads} />
      {open && <GateText id="gate-detail" decides="A person" passed="The person approves." failures={[{ text: 'The person refuses.', leads: 'Returns to step 2.' }]} />}
    </div>
  );
}

describe('Gate', () => {
  test('is a button with the words "Human Approval" and the name when it is given', () => {
    render(<Gate name="PRD approval" open={false} onToggle={() => {}} detailId="d" leads={[]} />);
    expect(screen.getByRole('button', { name: 'Human Approval PRD approval' })).toBeInTheDocument();
  });

  test('without a name, the button has the words "Human Approval" alone', () => {
    render(<Gate open={false} onToggle={() => {}} detailId="d" leads={[]} />);
    expect(screen.getByRole('button', { name: 'Human Approval' })).toBeInTheDocument();
  });

  test('aria-expanded and aria-controls follow open', () => {
    const { rerender } = render(<Gate name="Release" open={false} onToggle={() => {}} detailId="release-detail" leads={[]} />);
    const button = screen.getByRole('button');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls');
    rerender(<Gate name="Release" open onToggle={() => {}} detailId="release-detail" leads={[]} />);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'release-detail');
  });

  test('opens and closes by mouse, and its text is the element aria-controls names', async () => {
    const user = userEvent.setup();
    render(<OpenableGate name="PRD approval" leads={['Returns to step 2.']} />);
    const button = screen.getByRole('button', { name: 'Human Approval PRD approval' });
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toHaveTextContent('The person approves.');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('The person approves.')).toBeNull();
  });

  test('opens by keyboard alone, with Enter and with Space', async () => {
    const user = userEvent.setup();
    render(<OpenableGate name="PRD approval" leads={['Returns to step 2.']} />);
    await user.tab();
    const button = screen.getByRole('button', { name: 'Human Approval PRD approval' });
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('The person approves.')).toBeInTheDocument();
    await user.keyboard(' ');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard(' ');
    expect(button).toHaveAttribute('aria-expanded', 'true');
  });

  test('the words of leads stand below the button when the gate is closed and when it is open, in order', async () => {
    const user = userEvent.setup();
    const leads = ['Ends at cancelled. A new item starts at proposed.', 'Returns to step 4.'];
    const { container } = render(<OpenableGate name="Release" leads={leads} />);
    const words = () => [...container.querySelectorAll('[data-part="leads"] li')].map((li) => li.textContent);
    const button = screen.getByRole('button');
    expect(words()).toEqual(leads);
    expect(within(button).queryByText(leads[0])).toBeNull();
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(words()).toEqual(leads);
  });
});

describe('GateText', () => {
  const texts = (el: HTMLElement, part: string) => [...el.querySelectorAll(`[data-part="${part}"]`)].map((n) => n.textContent);

  test('with one failure, shows who decides, how it is passed, how it is failed and where the failure leads', () => {
    const { container } = render(
      <GateText id="g1" decides="A person" passed="The person explicitly approves the document." failures={[{ text: 'The document is revised.', leads: 'Returns to step 2.' }]} />,
    );
    const text = container.querySelector<HTMLElement>('#g1')!;
    expect([...text.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['Who decides', 'How it is passed', 'How it is failed', 'Where a failure leads']);
    expect(texts(text, 'decides')).toEqual(['A person']);
    expect(texts(text, 'passed')).toEqual(['The person explicitly approves the document.']);
    expect(texts(text, 'failed')).toEqual(['The document is revised.']);
    expect(texts(text, 'leads')).toEqual(['Returns to step 2.']);
  });

  test('with three failures, shows each text and each lead as a pair, in the order given', () => {
    const failures = [
      { text: 'The person does not approve it.', leads: 'Returns to step 7.' },
      { text: 'The PRD proves wrong.', leads: 'Returns to step 2.' },
      { text: 'A feature document proves wrong.', leads: 'Returns to step 4.' },
    ];
    const { container } = render(<GateText id="g7" decides="A person" passed="The human approves the build brief." failures={failures} />);
    const text = container.querySelector<HTMLElement>('#g7')!;
    expect(texts(text, 'failed')).toEqual(failures.map((f) => f.text));
    expect(texts(text, 'leads')).toEqual(failures.map((f) => f.leads));
    const pairs = [...text.querySelectorAll('[data-failure]')];
    expect(pairs).toHaveLength(3);
    pairs.forEach((pair, i) => {
      expect([...pair.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['How it is failed', 'Where a failure leads']);
      expect(pair).toHaveTextContent(`How it is failed${failures[i].text}Where a failure leads${failures[i].leads}`);
    });
  });
});

describe('Loop', () => {
  test.each(['start', 'middle', 'end', 'whole'] as const)('the part %s is hidden from a screen reader and carries its id and its part', (part) => {
    const { container } = render(
      <div className="relative">
        <Loop id="story-rejected" part={part} lane={0} />
      </div>,
    );
    const loop = container.querySelector<HTMLElement>('[data-loop]')!;
    expect(loop).toHaveAttribute('aria-hidden', 'true');
    expect(loop).toHaveAttribute('data-loop', 'story-rejected');
    expect(loop).toHaveAttribute('data-loop-part', part);
    expect(loop.textContent).toBe('');
  });

  test('an arrow head marks the end at the target, and only there', () => {
    const { container } = render(
      <div className="relative">
        {(['start', 'middle', 'end', 'whole'] as const).map((p) => (
          <Loop key={p} id={p} part={p} lane={0} />
        ))}
      </div>,
    );
    const arrow = (p: string) => container.querySelector(`[data-loop="${p}"] [data-loop-arrow]`);
    expect(arrow('start')).toBeNull();
    expect(arrow('middle')).toBeNull();
    expect(arrow('end')).not.toBeNull();
    expect(arrow('whole')).not.toBeNull();
  });

  test('two lanes stand at different places', () => {
    const { container } = render(
      <div className="relative">
        <Loop id="a" part="middle" lane={0} />
        <Loop id="b" part="middle" lane={1} />
      </div>,
    );
    const a = container.querySelector<HTMLElement>('[data-loop="a"]')!;
    const b = container.querySelector<HTMLElement>('[data-loop="b"]')!;
    expect(a.style.left).not.toBe('');
    expect(b.style.left).not.toBe('');
    expect(a.style.left).not.toBe(b.style.left);
  });
});

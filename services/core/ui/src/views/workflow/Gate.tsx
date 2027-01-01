/*
 * The parts that draw a human approval on the Lifecycle tab (R19, R20, R21, R23): a place where a person accepts or
 * refuses a result. Gate is the button with the mark "Human Approval", GateText the text of an open gate, and Loop one
 * part of the line that a failure draws back to where the work goes on. Every text of a gate is a parameter; this file
 * holds only the labels, and no part knows where a gate comes from. Each part fits a window 360 pixels wide.
 */

const wrap = 'min-w-0 [overflow-wrap:anywhere]';

/**
 * A gate: a button with the words "Human Approval" and the gate's name, when it has one. `leads` holds one sentence for
 * each failure, such as "Returns to in-progress."; they stand below the button whether the gate is open or closed, so
 * a screen reader reads the loop in words. While open, the button names `detailId`, the id of its GateText.
 */
export function Gate({
  name,
  open,
  onToggle,
  detailId,
  leads,
}: {
  name?: string;
  open: boolean;
  onToggle: () => void;
  detailId: string;
  leads: string[];
}) {
  return (
    <div data-gate="" className={`${wrap} rounded-control border border-primary px-3 py-2`}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={onToggle}
        className={`score-ui flex w-full ${wrap} flex-wrap items-center gap-2 bg-transparent p-0 text-left`}
      >
        <span data-mark="human-approval" className="rounded-control border border-primary px-1.5 py-0.5 text-[12px] font-semibold text-primary">
          Human Approval
        </span>
        {name !== undefined && name !== '' && <span className={`${wrap} font-semibold`}>{name}</span>}
      </button>
      {leads.length > 0 && (
        <ul data-part="leads" className={`m-0 mt-1 list-none p-0 text-muted-foreground ${wrap}`}>
          {leads.map((lead, i) => (
            <li key={i} className={wrap}>
              {lead}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Line({ label, part, children }: { label: string; part: string; children: string }) {
  return (
    <div className="mt-1 first:mt-0">
      <dt className="score-ui font-semibold">{label}</dt>
      <dd data-part={part} className={`m-0 ${wrap}`}>
        {children}
      </dd>
    </div>
  );
}

/**
 * The text of an open gate, with the id its Gate names: who decides, how it is passed, and for each failure, in the
 * order given, how it is failed and where that failure leads.
 */
export function GateText({
  id,
  decides,
  passed,
  failures,
}: {
  id: string;
  decides: string;
  passed: string;
  failures: { text: string; leads: string }[];
}) {
  return (
    <dl id={id} data-gate-text="" className={`m-0 mt-1 rounded-control border border-border px-3 py-2 ${wrap}`}>
      <Line label="Who decides" part="decides">
        {decides}
      </Line>
      <Line label="How it is passed" part="passed">
        {passed}
      </Line>
      {failures.map((f, i) => (
        <div key={i} data-failure={i} className="mt-2">
          <Line label="How it is failed" part="failed">
            {f.text}
          </Line>
          <Line label="Where a failure leads" part="leads">
            {f.leads}
          </Line>
        </div>
      ))}
    </dl>
  );
}

/** The width of one lane of a loop, in rem. */
const LANE = 0.75;

const ends: Record<'start' | 'middle' | 'end' | 'whole', string> = {
  start: 'top-0 bottom-1/2 border-b-2 rounded-bl-control',
  end: 'top-1/2 bottom-0 border-t-2 rounded-tl-control',
  whole: 'top-1/4 bottom-1/4 border-y-2 rounded-l-control',
  middle: 'top-0 bottom-0',
};

/**
 * One part of the line of one failure, beside one row that the line passes. A failure leads back, so its target stands
 * above its gate: `start` is the lower end, a short end at the gate; `end` the upper end, a short end at the target
 * with an arrow head that points at it; `middle` passes a row with no end; and `whole` has both ends in one row, the
 * target above the gate. Drawn with borders only, so nothing is measured.
 *
 * The part fills the nearest positioned element, which the caller places beside the row, keeps free of text, and makes
 * wide enough for its lanes: lane 0 stands at the outer side and each further lane one lane further in, and a short
 * end reaches the inner edge, beside the row. Hidden from a screen reader, which reads the gate's `leads` instead.
 */
export function Loop({ id, part, lane }: { id: string; part: 'start' | 'middle' | 'end' | 'whole'; lane: number }) {
  return (
    <span
      aria-hidden="true"
      data-loop={id}
      data-loop-part={part}
      style={{ left: `${lane * LANE}rem` }}
      className={`pointer-events-none absolute right-0 block border-l-2 border-primary text-primary ${ends[part]}`}
    >
      {(part === 'end' || part === 'whole') && (
        <span data-loop-arrow="" className="absolute -right-px -top-[5px] block h-0 w-0 border-y-[4px] border-l-[6px] border-y-transparent border-l-current" />
      )}
    </span>
  );
}

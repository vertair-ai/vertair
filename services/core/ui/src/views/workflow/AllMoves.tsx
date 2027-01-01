import { useState } from 'react';
import type { WorkItemMoves } from '../../platform/moves';

/*
 * The part "All moves" of the Lifecycle tab (work-item paths REQ-16): closed at first, it lists the full sentence of
 * every row of Core's `GET /api/work-item-moves`, grouped by kind. In each kind the starts stand first, then the rows.
 * A start or a row with several kinds stands under each of them. It filters nothing, so a row that no path names shows
 * too. Every sentence comes from the answer.
 */

export function AllMoves({ answer }: { answer: WorkItemMoves }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby="all-moves" data-testid="all-moves" className="mt-4 min-w-0 [overflow-wrap:anywhere]">
      <h3 id="all-moves" className="score-subheading m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? 'all-moves-list' : undefined}
          onClick={() => setOpen(!open)}
          className="score-ui bg-transparent p-0 text-left font-semibold"
        >
          All moves
        </button>
      </h3>
      {open && (
        <div id="all-moves-list" className="mt-2 flex min-w-0 flex-col gap-3">
          {answer.kinds.map((k) => (
            <div key={k.id} data-kind={k.id} className="min-w-0">
              <h4 className="score-ui m-0 font-semibold">{k.name}</h4>
              <ul className="m-0 pl-5">
                {answer.starts
                  .filter((s) => s.kinds.includes(k.id))
                  .map((s) => (
                    <li key={`start:${s.sentence}`} data-start="">
                      {s.sentence}
                    </li>
                  ))}
                {answer.moves
                  .filter((r) => r.kinds.includes(k.id))
                  .map((r) => (
                    <li key={`row:${r.id}`} data-row="">
                      {r.full_sentence}
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

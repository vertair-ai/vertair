import type { ReactNode } from 'react';
import type { EventStep, MoveRow } from '../../platform/moves';

/*
 * The text of a selected move or event in a path (work-item paths REQ-15). Every sentence comes from Core's answer of
 * `GET /api/work-item-moves`; this view holds only the three headings and the line for a row without conditions.
 * It shows no row id, no name of a condition, no path of a file and no function.
 */

const box = 'mt-1 min-w-0 rounded-control border border-border px-3 py-2 [overflow-wrap:anywhere]';

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-1 first:mt-0">
      <h3 className="score-ui m-0 font-semibold">{title}</h3>
      {children}
    </div>
  );
}

/**
 * A move: who makes it, why, and what can stop it for the kind of the open path. A path can show a move of an item of
 * another kind, such as the task that corrects a story; then the conditions are those of the row's own kinds.
 */
export function SelectedMove({ id, row, kind }: { id: string; row: MoveRow | undefined; kind: string }) {
  const stops = row === undefined ? [] : (row.conditions[kind] ?? [...new Set(Object.values(row.conditions).flat())]);
  return (
    <div id={id} data-selected="move" className={box}>
      {row !== undefined && (
        <>
          <Part title="Who">
            <p className="m-0" data-part="who">
              {row.maker}
            </p>
          </Part>
          <Part title="Why">
            <p className="m-0" data-part="why">
              {row.sentence}
            </p>
          </Part>
        </>
      )}
      <Part title="What can stop it">
        {stops.length === 0 ? (
          <p className="m-0" data-part="stops">
            Nothing else is checked.
          </p>
        ) : (
          <ul className="m-0 pl-5" data-part="stops">
            {stops.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        )}
      </Part>
    </div>
  );
}

/** An event: its text, then the full sentences of the rows that belong to it. */
export function SelectedEvent({ id, step, rows }: { id: string; step: EventStep; rows: Map<string, MoveRow> }) {
  const sentences = step.moves.flatMap((m) => {
    const row = rows.get(m);
    return row === undefined ? [] : [row.full_sentence];
  });
  return (
    <div id={id} data-selected="event" className={box}>
      <p className="m-0" data-part="text">
        {step.text}
      </p>
      {sentences.length > 0 && (
        <ul className="m-0 mt-1 pl-5" data-part="rows">
          {sentences.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

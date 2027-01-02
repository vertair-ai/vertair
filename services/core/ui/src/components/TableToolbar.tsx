import { AlignCenter, AlignLeft, AlignRight, BetweenHorizontalEnd, BetweenHorizontalStart, BetweenVerticalEnd, BetweenVerticalStart, Columns3, Minus, Rows3, Trash2, type LucideIcon } from 'lucide-react';
import { useRef, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { TableOp, TableTarget } from '../editor/tables';
import { sidewaysScroll } from './ui/sidewaysScroll';

const look =
  'flex shrink-0 items-center justify-center rounded-control border-0 bg-transparent p-0 text-foreground hover:bg-surface disabled:pointer-events-none disabled:text-muted-foreground disabled:opacity-50 aria-pressed:bg-border';
const button = `${look} h-[30px] w-[30px]`;
const touchButton = `${look} h-11 w-11`;

const minus = (icon: LucideIcon): ReactNode => {
  const Icon = icon;
  return (
    <>
      <Minus size={10} aria-hidden />
      <Icon size={15} aria-hidden />
    </>
  );
};

export const TOOLS: { op: TableOp; label: string; icon: ReactNode; divider?: boolean }[] = [
  { op: 'rowAbove', label: 'Insert row above', icon: <BetweenHorizontalStart size={16} aria-hidden /> },
  { op: 'rowBelow', label: 'Insert row below', icon: <BetweenHorizontalEnd size={16} aria-hidden /> },
  { op: 'colLeft', label: 'Insert column left', icon: <BetweenVerticalStart size={16} aria-hidden /> },
  { op: 'colRight', label: 'Insert column right', icon: <BetweenVerticalEnd size={16} aria-hidden /> },
  { op: 'left', label: 'Align column left', icon: <AlignLeft size={16} aria-hidden />, divider: true },
  { op: 'center', label: 'Align column center', icon: <AlignCenter size={16} aria-hidden /> },
  { op: 'right', label: 'Align column right', icon: <AlignRight size={16} aria-hidden /> },
  { op: 'delRow', label: 'Delete row', icon: minus(Rows3), divider: true },
  { op: 'delCol', label: 'Delete column', icon: minus(Columns3) },
  { op: 'delTable', label: 'Delete table', icon: <Trash2 size={16} aria-hidden /> },
];

/**
 * The second toolbar row, shown while the caret is in a table. Buttons act on the focused cell and keep
 * the focus in it; the row is one tab stop with arrow-key navigation, Escape or Tab return to the cell.
 */
export function TableToolbar({
  target,
  onAction,
  onReturn,
  onLeave,
  touch = false,
}: {
  target: TableTarget;
  onAction: (op: TableOp) => void;
  /** Puts the focus back in the cell. */
  onReturn: () => void;
  /** Focus left the row for somewhere other than the table. */
  onLeave: () => void;
  /**
   * Only the buttons, each 44 by 44 pixels, for the bar of a touch screen; the caller gives the row. They stay one
   * group with the same keyboard rules.
   */
  touch?: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const stop = useRef<TableOp>('rowAbove');

  const usable = () => Array.from(bar.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      onReturn();
      return;
    }
    const list = usable();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const n = list.length;
    list[e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowRight' ? 1 : n - 1)) % n].focus();
  };

  const onFocus = (e: FocusEvent) => {
    const op = (e.target as HTMLElement).dataset.op as TableOp | undefined;
    if (!op) return;
    stop.current = op;
    bar.current?.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.tabIndex = b.dataset.op === op ? 0 : -1));
  };
  const onBlur = (e: FocusEvent) => {
    const to = e.relatedTarget as Element | null;
    if (!to || (!bar.current?.contains(to) && !to.closest('.cm-editor'))) onLeave();
  };
  const size = touch ? touchButton : button;
  const buttons = TOOLS.map(({ op, label, icon, divider }) => (
    <span key={op} className="contents">
      {divider && <span role="separator" aria-orientation="vertical" className="mx-1 h-5 w-px shrink-0 bg-border" />}
      <button
        type="button"
        aria-label={label}
        title={label}
        data-op={op}
        disabled={target.disabled.includes(op)}
        aria-pressed={op === 'left' || op === 'center' || op === 'right' ? target.align === op : undefined}
        tabIndex={op === stop.current ? 0 : -1}
        // Keep focus (and the caret) in the cell while the button is pressed.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onAction(op)}
        className={size}
      >
        {icon}
      </button>
    </span>
  ));

  if (touch) {
    return (
      // A group inside the caller's toolbar; `contents` leaves the layout to the caller's row.
      <div ref={bar} role="group" aria-label="Table" data-table-toolbar className="contents" onKeyDown={key} onFocus={onFocus} onBlur={onBlur}>
        {buttons}
      </div>
    );
  }
  return (
    <>
      <div
        ref={bar}
        role="toolbar"
        aria-label="Table"
        data-table-toolbar
        className={`flex h-[36px] shrink-0 items-center ${sidewaysScroll} px-3`}
        onKeyDown={key}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <div className="mx-auto flex shrink-0 items-center gap-1">{buttons}</div>
      </div>
      <div className="h-px shrink-0 bg-border" />
    </>
  );
}

import { forwardRef, useEffect, useRef, useState, type ComponentProps } from 'react';
import { EditToolbar, look } from './EditToolbar';
import { TableToolbar } from './TableToolbar';
import { sidewaysScroll } from './ui/sidewaysScroll';

type FormatProps = Omit<ComponentProps<typeof EditToolbar>, 'touch'>;
type TableProps = Omit<ComponentProps<typeof TableToolbar>, 'touch' | 'target'>;

export type EditBarProps = FormatProps &
  TableProps & {
    /** The focused cell's table target; the table commands need it while `inTable` is true. */
    target: ComponentProps<typeof TableToolbar>['target'] | null;
    onSave: () => void;
    saving: boolean;
    /** The text has changes that are not saved. */
    dirty: boolean;
    /** The caret is in a table cell. */
    inTable: boolean;
  };

/** A table cell of the editor. Each one is its own small editor, so the caret entering one is seen on the page. */
const CELL = '.cm-table-editable [data-row]';

/** Stops a press from moving the focus, so the caret stays in the text and a phone's keyboard stays open. */
const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

/**
 * The bar of a touch screen, at the lower edge of the page: "Save" at its left end, then one row that scrolls
 * sideways with the formatting buttons or, with the caret in a table, the table commands. A press anywhere on it,
 * on a disabled button or on a gap too, keeps the focus where it is. The ref is the bar's element, so the page
 * can read its height.
 */
export const EditBar = forwardRef<HTMLDivElement, EditBarProps>(function EditBar(
  { canUndo, canRedo, onUndo, onRedo, onFormat, target, onAction, onReturn, onLeave, onSave, saving, dirty, inTable },
  ref,
) {
  // The person chose "Format" while in a table. Cleared when the caret leaves the table or goes into a cell again.
  const [formatting, setFormatting] = useState(false);
  if (!inTable && formatting) setFormatting(false);

  const bar = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!formatting) return;
    const back = (e: Event) => {
      const el = e.target as Element | null;
      if (el && typeof el.closest === 'function' && el.closest(CELL) && !bar.current?.contains(el)) setFormatting(false);
    };
    document.addEventListener('focusin', back, true);
    document.addEventListener('pointerdown', back, true);
    return () => {
      document.removeEventListener('focusin', back, true);
      document.removeEventListener('pointerdown', back, true);
    };
  }, [formatting]);

  const table = inTable && target !== null && !formatting;
  // Buttons with a word: 44 pixels high and at least 44 wide.
  const mode = `${look} h-11 min-w-[44px] px-3 score-ui text-sm`;

  return (
    <div
      ref={(el) => {
        bar.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      role="toolbar"
      aria-label="Editing"
      data-edit-bar
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
      className="flex w-full min-w-0 shrink-0 items-center gap-1 border-t border-border bg-background pl-2"
    >
      <button
        type="button"
        onClick={onSave}
        aria-label={saving ? 'Saving…' : 'Save'}
        title={dirty ? 'Save (unsaved changes)' : 'Save'}
        className={`${mode} gap-1.5 font-medium`}
      >
        {saving ? 'Saving…' : 'Save'}
        {dirty && !saving && (
          <span aria-hidden className="text-primary">
            ●
          </span>
        )}
      </button>
      <span role="separator" aria-orientation="vertical" className="h-6 w-px shrink-0 bg-border" />
      <div className={`flex min-w-0 flex-1 items-center gap-1 pr-2 ${sidewaysScroll}`}>
        {table ? (
          <>
            <button type="button" onClick={() => setFormatting(true)} className={mode}>
              Format
            </button>
            <TableToolbar touch target={target} onAction={onAction} onReturn={onReturn} onLeave={onLeave} />
          </>
        ) : (
          <>
            {inTable && target !== null && (
              <button type="button" onClick={() => setFormatting(false)} className={mode}>
                Table
              </button>
            )}
            <EditToolbar touch canUndo={canUndo} canRedo={canRedo} onUndo={onUndo} onRedo={onRedo} onFormat={onFormat} />
          </>
        )}
      </div>
    </div>
  );
});

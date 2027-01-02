import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DocumentStatus, FactsWrite } from '../platform/library';
import { formatRoute, itemHref } from '../route';
import { button, when } from './WorkItemModal';

/** The sentence under the field "Document ID" (Facts about a Document, step 4), word for word. */
export const CITATIONS = 'Citations in other documents that use the old Document ID stop working.';
/** The sentence after an approval given for other bytes than those on main (REQ-11), word for word. */
export const APPROVAL_CHANGED = 'The document changed after this approval.';

const field = 'w-full min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1';

/** A fact's text, or null when it is unset or empty: an empty fact takes up no space (REQ-11). */
const present = (value: string | null | undefined): string | null => (value === undefined || value === null || value === '' ? null : value);

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-1">
      <dt className="text-muted-foreground">{term}:</dt>
      <dd className="m-0 min-w-0 break-words">{children}</dd>
    </div>
  );
}

/**
 * The facts about a document (Facts about a Document REQ-11) and the form that changes them. It shows, in this order and only
 * when set, the governing PRD as a link, the Target version, the Document ID and the newest approval with its person and time,
 * linked to its request. "Edit facts" opens the form; "Save" hands only the changed values to `onSave`, whose promise says
 * whether the save worked. Without `onSave` the reader sees the facts without the controls, and a document without any fact
 * then shows nothing. The part does not write the facts itself; the page does, and passes Core's refusal back as `refusal`.
 */
export function DocumentFacts({
  status,
  busy,
  refusal,
  onSave,
}: {
  status: DocumentStatus;
  busy: boolean;
  refusal: string | null;
  onSave?: (values: FactsWrite) => Promise<boolean>;
}) {
  const prd = status.governingPrdDocument ?? null;
  const targetVersion = present(status.targetVersion);
  const documentIdentifier = present(status.documentIdentifier);
  const approval = status.approval ?? null;
  const [draft, setDraft] = useState<{ targetVersion: string; documentIdentifier: string } | null>(null);
  // The values the form opened with. A status that arrives while the form is open never makes an untouched field a change.
  const [opened, setOpened] = useState({ targetVersion: '', documentIdentifier: '' });
  // Whether this opening of the form has sent a save: only then does a refusal belong to it.
  const [sent, setSent] = useState(false);
  // Set when the form closed after a success or a cancel, so that the focus goes to "Edit facts" once it is on the page again.
  const [returnFocus, setReturnFocus] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const targetId = useId();
  const identifierId = useId();
  const citationsId = useId();

  useEffect(() => {
    if (!returnFocus || draft !== null) return;
    editButton.current?.focus();
    setReturnFocus(false);
  }, [returnFocus, draft]);

  const anyFact = prd !== null || targetVersion !== null || documentIdentifier !== null || approval !== null;
  if (!anyFact && onSave === undefined) return null;

  const open = () => {
    const values = { targetVersion: targetVersion ?? '', documentIdentifier: documentIdentifier ?? '' };
    setOpened(values);
    setDraft(values);
    setSent(false);
  };

  const close = () => {
    setDraft(null);
    setReturnFocus(true);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (draft === null || onSave === undefined || busy) return;
    // Core removes the spaces at both ends; a value is changed only when it differs after that from the one the form opened with.
    const values: FactsWrite = {};
    const typedTarget = draft.targetVersion.trim();
    const typedIdentifier = draft.documentIdentifier.trim();
    if (typedTarget !== opened.targetVersion) values.targetVersion = typedTarget;
    if (typedIdentifier !== opened.documentIdentifier) values.documentIdentifier = typedIdentifier;
    if (Object.keys(values).length === 0) {
      close();
      return;
    }
    setSent(true);
    if (await onSave(values)) close();
  };

  return (
    <div className="flex min-w-0 flex-col gap-2 text-[13px]">
      {anyFact && (
        <dl aria-label="Facts in Vertair" className="m-0 flex min-w-0 flex-col gap-1 sm:flex-row sm:flex-wrap sm:gap-x-4">
          {prd !== null && (
            <Row term="Governing PRD">
              <a href={formatRoute({ view: 'documents', ref: prd.id })} className="text-primary underline">
                {prd.title}
              </a>
            </Row>
          )}
          {targetVersion !== null && <Row term="Target version">{targetVersion}</Row>}
          {documentIdentifier !== null && <Row term="Document ID">{documentIdentifier}</Row>}
          {approval !== null && (
            <Row term="Approval">
              <a href={itemHref(approval.workItem)} className="text-primary underline">
                Approved by {approval.person}, {when(approval.at)}
              </a>
              {approval.changed && <span className="text-caution"> {APPROVAL_CHANGED}</span>}
            </Row>
          )}
        </dl>
      )}
      {onSave !== undefined && draft === null && (
        <div>
          <button
            ref={editButton}
            type="button"
            className={`${button} cursor-pointer text-foreground`}
            onClick={open}
          >
            Edit facts
          </button>
        </div>
      )}
      {onSave !== undefined && draft !== null && (
        <form aria-label="Edit facts" onSubmit={submit} className="flex min-w-0 max-w-md flex-col gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={targetId}>Target version</label>
            <input
              id={targetId}
              type="text"
              // The form takes the place of "Edit facts", so the focus goes on at its first field.
              autoFocus
              value={draft.targetVersion}
              onChange={(e) => setDraft({ ...draft, targetVersion: e.target.value })}
              className={field}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={identifierId}>Document ID</label>
            <input
              id={identifierId}
              type="text"
              aria-describedby={citationsId}
              value={draft.documentIdentifier}
              onChange={(e) => setDraft({ ...draft, documentIdentifier: e.target.value })}
              className={field}
            />
            <p id={citationsId} className="m-0 text-muted-foreground">
              {CITATIONS}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className={`${button} cursor-pointer text-foreground`}>
              Save
            </button>
            <button type="button" onClick={close} className={`${button} cursor-pointer text-foreground`}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {refusal !== null && draft !== null && sent && (
        <p role="alert" className="m-0 break-words text-destructive">
          {refusal}
        </p>
      )}
    </div>
  );
}

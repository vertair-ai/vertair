import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { APPROVAL_CHANGED, CITATIONS, DocumentFacts } from './DocumentFacts';
import { when } from './WorkItemModal';
import type { DocumentStatus, FactsWrite } from '../platform/library';
import { formatRoute, itemHref } from '../route';

/** The list of facts about a document and its form (Facts about a Document REQ-11, track C1b). */

const AT = '2027-01-01T20:58:00+00:00';
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const full = status({
  governingPrdDocument: { id: 'prd-1', title: 'Work in the UI' },
  targetVersion: 'v11.1',
  documentIdentifier: 'FEATURE-SAMPLE',
  approval: { workItem: 'req-1', person: 'anna', at: AT, changed: false },
});

const facts = () => screen.queryByLabelText('Facts in Vertair');
const terms = () => Array.from(document.querySelectorAll('dt')).map((dt) => dt.textContent);
const editButton = () => screen.getByRole('button', { name: 'Edit facts' });
const targetField = () => screen.getByRole('textbox', { name: 'Target version' });
const identifierField = () => screen.getByRole('textbox', { name: 'Document ID' });

function setup(s: DocumentStatus, result: boolean | ((values: FactsWrite) => boolean) = true, refusal: string | null = null) {
  const onSave = vi.fn((values: FactsWrite) => Promise.resolve(typeof result === 'function' ? result(values) : result));
  const user = userEvent.setup();
  const view = render(<DocumentFacts status={s} busy={false} refusal={refusal} onSave={onSave} />);
  return { onSave, user, ...view };
}

describe('the list of facts', () => {
  beforeEach(() => {
    window.location.hash = '#/documents';
  });

  it('shows each fact alone, and no row for the others', () => {
    const cases: [Partial<DocumentStatus>, string, string][] = [
      [{ governingPrdDocument: { id: 'prd-1', title: 'Work in the UI' } }, 'Governing PRD:', 'Work in the UI'],
      [{ targetVersion: 'v11.1' }, 'Target version:', 'v11.1'],
      [{ documentIdentifier: 'FEATURE-SAMPLE' }, 'Document ID:', 'FEATURE-SAMPLE'],
      [{ approval: { workItem: 'req-1', person: 'anna', at: AT, changed: false } }, 'Approval:', `Approved by anna, ${when(AT)}`],
    ];
    for (const [patch, term, text] of cases) {
      const { unmount } = render(<DocumentFacts status={status(patch)} busy={false} refusal={null} />);
      expect(terms()).toEqual([term]);
      expect(document.querySelector('dd')).toHaveTextContent(text);
      unmount();
    }
  });

  it('shows nothing for a document without any fact, empty texts and nulls included, to a reader without the permission', () => {
    const { container, rerender } = render(<DocumentFacts status={status()} busy={false} refusal={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(
      <DocumentFacts
        status={status({ targetVersion: '', documentIdentifier: null, approval: null, governingPrdDocument: null })}
        busy={false}
        refusal={null}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows only "Edit facts" for a document without any fact to a person with the permission', () => {
    setup(status());
    expect(facts()).toBeNull();
    expect(editButton()).toBeInTheDocument();
  });

  it('shows a reader the facts without the controls', () => {
    render(<DocumentFacts status={full} busy={false} refusal={null} />);
    expect(terms()).toHaveLength(4);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the facts in the order PRD, Target version, Document ID, approval', () => {
    setup(full);
    expect(terms()).toEqual(['Governing PRD:', 'Target version:', 'Document ID:', 'Approval:']);
  });

  it('links the PRD to its document and the approval to its request', () => {
    setup(full);
    expect(screen.getByRole('link', { name: 'Work in the UI' })).toHaveAttribute('href', formatRoute({ view: 'documents', ref: 'prd-1' }));
    expect(screen.getByRole('link', { name: `Approved by anna, ${when(AT)}` })).toHaveAttribute('href', itemHref('req-1'));
    expect(screen.queryByText(APPROVAL_CHANGED)).toBeNull();
  });

  it('says after a changed approval that the document changed', () => {
    setup(status({ approval: { workItem: 'req-1', person: 'anna', at: AT, changed: true } }));
    const dd = document.querySelector('dd') as HTMLElement;
    expect(dd).toHaveTextContent(`Approved by anna, ${when(AT)} ${APPROVAL_CHANGED}`);
    expect(within(dd).getByRole('link')).not.toHaveTextContent(APPROVAL_CHANGED);
  });

  it('lets long values wrap and stacks its rows by default', () => {
    setup(status({ targetVersion: 'x'.repeat(200) }));
    const dl = document.querySelector('dl') as HTMLElement;
    expect(dl).toHaveClass('flex-col', 'min-w-0');
    expect(document.querySelector('dd')).toHaveClass('break-words', 'min-w-0');
  });
});

describe('the form of the facts', () => {
  it('opens with the present values, and ties the sentence on citations to "Document ID"', async () => {
    const { user } = setup(full);
    await user.click(editButton());
    expect(targetField()).toHaveValue('v11.1');
    expect(identifierField()).toHaveValue('FEATURE-SAMPLE');
    expect(identifierField()).toHaveAccessibleDescription(CITATIONS);
  });

  it('sends one key for one changed value', async () => {
    const { user, onSave } = setup(full);
    await user.click(editButton());
    await user.clear(targetField());
    await user.type(targetField(), ' v12 ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ targetVersion: 'v12' });
  });

  it('sends both keys when both values changed', async () => {
    const { user, onSave } = setup(status());
    await user.click(editButton());
    await user.type(targetField(), 'v1');
    await user.type(identifierField(), 'DOC-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ targetVersion: 'v1', documentIdentifier: 'DOC-1' });
  });

  it('sends a cleared value as an empty text', async () => {
    const { user, onSave } = setup(full);
    await user.click(editButton());
    await user.clear(identifierField());
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const [values] = onSave.mock.calls[0];
    expect(Object.keys(values)).toEqual(['documentIdentifier']);
    expect(['', null]).toContain(values.documentIdentifier);
  });

  it('closes without a call when nothing changed, spaces at the ends included', async () => {
    const { user, onSave } = setup(full);
    await user.click(editButton());
    await user.type(targetField(), '  ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole('form', { name: 'Edit facts' })).toBeNull();
    expect(editButton()).toHaveFocus();
  });

  it('keeps the typed values after a refusal and shows the refusal as an alert', async () => {
    const { user, onSave, rerender } = setup(full, false);
    await user.click(editButton());
    await user.clear(identifierField());
    await user.type(identifierField(), 'TAKEN');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ documentIdentifier: 'TAKEN' });
    rerender(<DocumentFacts status={full} busy={false} refusal="Another document has this Document ID." onSave={onSave} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Another document has this Document ID.');
    expect(identifierField()).toHaveValue('TAKEN');
  });

  it('gives the focus to "Edit facts" after a success', async () => {
    const { user } = setup(full, true);
    await user.click(editButton());
    await user.type(targetField(), '.2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(editButton()).toHaveFocus());
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('gives the focus to "Edit facts" after a cancel, without a call', async () => {
    const { user, onSave } = setup(full);
    await user.click(editButton());
    await user.type(targetField(), '.2');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(editButton()).toHaveFocus();
    await user.click(editButton());
    expect(targetField()).toHaveValue('v11.1');
  });

  it('disables "Save" while busy', async () => {
    const { user, onSave, rerender } = setup(full);
    await user.click(editButton());
    rerender(<DocumentFacts status={full} busy refusal={null} onSave={onSave} />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('works with the keyboard alone', async () => {
    const { user, onSave } = setup(status({ targetVersion: 'v1' }));
    await user.tab();
    expect(editButton()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(targetField()).toHaveFocus();
    await user.tab();
    expect(identifierField()).toHaveFocus();
    await user.keyboard('DOC-1{Enter}');
    expect(onSave).toHaveBeenCalledWith({ documentIdentifier: 'DOC-1' });
    await vi.waitFor(() => expect(editButton()).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(targetField()).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(editButton()).toHaveFocus();
  });

  it('keeps the typed value when a new status arrives while the form is open', async () => {
    const { user, onSave, rerender } = setup(full);
    await user.click(editButton());
    await user.clear(targetField());
    await user.type(targetField(), 'v13');
    rerender(<DocumentFacts status={{ ...full, targetVersion: 'v12' }} busy={false} refusal={null} onSave={onSave} />);
    expect(targetField()).toHaveValue('v13');
    expect(identifierField()).toHaveValue('FEATURE-SAMPLE');
  });

  it('sends only the field the person changed when another value arrived while the form is open', async () => {
    const { user, onSave, rerender } = setup(full);
    await user.click(editButton());
    await user.type(identifierField(), '-2');
    rerender(<DocumentFacts status={{ ...full, targetVersion: 'v12' }} busy={false} refusal={null} onSave={onSave} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ documentIdentifier: 'FEATURE-SAMPLE-2' });
  });

  it('takes a refusal away with the form, and does not show it at the next opening', async () => {
    const { user, onSave, rerender } = setup(full, false);
    await user.click(editButton());
    await user.type(identifierField(), '-2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    rerender(<DocumentFacts status={full} busy={false} refusal="Another document has this Document ID." onSave={onSave} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(editButton());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

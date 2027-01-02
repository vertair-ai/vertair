import { render, screen, within } from '@testing-library/react';
import { ApprovalNotice } from './ApprovalNotice';
import { ApiError } from '../platform/api';
import { readStatus, setFacts, type DocumentStatus, type OpenApproval } from '../platform/library';
import { mockApi } from '../testing/mockApi';
import { itemHref } from '../route';

/** The notice of open approval requests (Facts about a Document REQ-12), and the facts write `setFacts`. */

const WAITING_ANNA = 'An approval of this document is waiting for anna. A change makes the request unusable.';
const CHANGED = 'This document changed after the approval was requested. A new approval request is needed.';
const WAITING_NOBODY = 'An approval of this document is waiting for an answer. A change makes the request unusable.';

const open = (workItem: string, patch: Partial<OpenApproval> = {}): OpenApproval => ({ workItem, assignee: 'anna', changed: false, ...patch });

const lines = () => within(screen.getByRole('region', { name: 'Open approval requests' })).getAllByRole('listitem');

describe('ApprovalNotice', () => {
  beforeEach(() => {
    window.location.hash = '#/documents';
  });

  it('shows nothing for an empty or a missing list', () => {
    const { container, rerender } = render(<ApprovalNotice openApprovals={[]} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ApprovalNotice />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('region', { name: 'Open approval requests' })).toBeNull();
  });

  it('shows one open request with its person and a link to it', () => {
    render(<ApprovalNotice openApprovals={[open('req-1')]} />);
    const [line] = lines();
    expect(lines()).toHaveLength(1);
    expect(line).toHaveTextContent(WAITING_ANNA);
    expect(within(line).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', itemHref('req-1'));
  });

  it('shows one line for each of two requests, each with its own link, the oldest first', () => {
    render(<ApprovalNotice openApprovals={[open('req-1'), open('req-2', { assignee: 'bert' })]} />);
    const [first, second] = lines();
    expect(lines()).toHaveLength(2);
    expect(first).toHaveTextContent(WAITING_ANNA);
    expect(second).toHaveTextContent('An approval of this document is waiting for bert. A change makes the request unusable.');
    expect(within(first).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', itemHref('req-1'));
    expect(within(second).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', itemHref('req-2'));
  });

  it('says a changed document needs a new request, and still links to it', () => {
    render(<ApprovalNotice openApprovals={[open('req-1', { changed: true })]} />);
    const [line] = lines();
    expect(line).toHaveTextContent(CHANGED);
    expect(line).not.toHaveTextContent('waiting for');
    expect(within(line).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', itemHref('req-1'));
  });

  it('says a request without a person waits for an answer', () => {
    render(<ApprovalNotice openApprovals={[open('req-1', { assignee: null })]} />);
    const [line] = lines();
    expect(line).toHaveTextContent(WAITING_NOBODY);
    expect(within(line).getByRole('link', { name: 'Open the request' })).toHaveAttribute('href', itemHref('req-1'));
  });

  it('lets a long name wrap', () => {
    render(<ApprovalNotice openApprovals={[open('req-1', { assignee: 'a'.repeat(200) })]} />);
    expect(lines()[0]).toHaveClass('break-words', 'min-w-0');
  });
});

describe('setFacts', () => {
  const status = (patch: Partial<DocumentStatus> = {}): DocumentStatus => ({
    id: 'doc-1',
    documentType: 'Feature Specification',
    status: 'Draft',
    statusHistory: [],
    documentIdentifier: null,
    targetVersion: null,
    factHistory: [],
    approval: null,
    openApprovals: [],
    governingPrdDocument: null,
    ...patch,
  });
  const files = (patch: Partial<DocumentStatus> = {}) => ({ 'git/library/docs/a.md': { bytes: new TextEncoder().encode('# A'), id: 'doc-1', status: status(patch) } });
  const sent = (api: ReturnType<typeof mockApi>) => {
    const posts = api.requests.filter((r) => r.method === 'POST' && r.path === '/api/documents/doc-1/status');
    return JSON.parse(String(posts[posts.length - 1].body)) as Record<string, unknown>;
  };

  it('sends only the one key it is given, and resolves the whole status answer', async () => {
    const api = mockApi({ files: files() });
    const answer = await setFacts('doc-1', { targetVersion: 'v11.1' });
    expect(sent(api)).toEqual({ targetVersion: 'v11.1' });
    expect(answer.targetVersion).toBe('v11.1');
    expect(answer.documentIdentifier).toBeNull();
    expect(answer.status).toBe('Draft');
    expect(api.factSets).toEqual([{ id: 'doc-1', body: { targetVersion: 'v11.1' } }]);
    expect(api.statusSets).toEqual([]);
    expect(answer.factHistory).toEqual([expect.objectContaining({ fact: 'targetVersion', previousValue: null, newValue: 'v11.1' })]);
  });

  it('sends an empty text as null, which clears the fact', async () => {
    const api = mockApi({ files: files({ documentIdentifier: 'FEATURE-SAMPLE' }) });
    const answer = await setFacts('doc-1', { documentIdentifier: '' });
    expect(sent(api)).toEqual({ documentIdentifier: null });
    expect(answer.documentIdentifier).toBeNull();
  });

  it("rejects with Core's text when Core refuses", async () => {
    const message = 'The Document ID FEATURE-SAMPLE is already used by strategy/other.md.';
    const api = mockApi({ files: files(), factsRefusal: () => ({ status: 409, error: 'DOCUMENT_ID_IN_USE', message }) });
    const refused = setFacts('doc-1', { documentIdentifier: 'FEATURE-SAMPLE' });
    await expect(refused).rejects.toThrow(message);
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({ status: 409, body: { error: 'DOCUMENT_ID_IN_USE' } });
    expect(api.factSets).toEqual([{ id: 'doc-1', body: { documentIdentifier: 'FEATURE-SAMPLE' } }]);
    expect((await readStatus('doc-1')).documentIdentifier).toBeNull();
  });

  it('gives the other new keys a test sets in the status answer', async () => {
    mockApi({ files: files({ openApprovals: [open('req-1')], governingPrdDocument: { id: 'prd-1', title: 'Work in the UI' } }) });
    const answer = await readStatus('doc-1');
    expect(answer.openApprovals).toEqual([open('req-1')]);
    expect(answer.governingPrdDocument).toEqual({ id: 'prd-1', title: 'Work in the UI' });
  });
});

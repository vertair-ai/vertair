import type { OpenApproval } from '../platform/library';
import { itemHref } from '../route';

/** The sentence of one open approval request (Facts about a Document REQ-12). */
export function approvalNoticeText(entry: OpenApproval): string {
  if (entry.changed) return 'This document changed after the approval was requested. A new approval request is needed.';
  if (entry.assignee) return `An approval of this document is waiting for ${entry.assignee}. A change makes the request unusable.`;
  return 'An approval of this document is waiting for an answer. A change makes the request unusable.';
}

/**
 * The notice of a document's open approval requests (REQ-12): one line for each, in the order given (the oldest first), each
 * with a link to its request. Nothing for an empty or a missing list. The document stays editable; the notice only tells.
 */
export function ApprovalNotice({ openApprovals }: { openApprovals?: OpenApproval[] | null }) {
  if (!openApprovals || openApprovals.length === 0) return null;
  return (
    <section aria-label="Open approval requests" className="min-w-0 rounded-control border border-caution p-2 text-[13px] text-foreground">
      <ul className="m-0 flex min-w-0 list-none flex-col gap-1 p-0">
        {openApprovals.map((entry, index) => (
          <li key={`${entry.workItem}-${index}`} className="min-w-0 break-words">
            <span>{approvalNoticeText(entry)}</span>{' '}
            <a href={itemHref(entry.workItem)} className="text-primary underline">
              Open the request
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

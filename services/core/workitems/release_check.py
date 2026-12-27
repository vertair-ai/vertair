"""
The check of a release's candidate, as Core reads it (Release Candidate
Verdict REQ-04 to REQ-06): the comment that puts its verdict on the release,
the rule that it adds to the approval, and the act that runs it again.

ScrumMaster creates the check under the id of ``releases.check_id``. Only the
item with that id is the release's current check, so a `Verify release` item
that a person made has no part in anything here.

LOCK ORDER: the check first and the release second. A verdict holds the check
when it comments on the release, so ``run_again`` takes them in the same
order. The approval holds the release and reads the check without a lock.
"""

from __future__ import annotations

from typing import Optional

from django.db import transaction

from . import acceptance, project_config, releases, status_vocabulary, store, write_gate
from .models import WorkItem, WorkItemLink, WorkItemReleaseDetail

COMMENT_AUTHOR = 'system'
# ScrumMaster links the check to its release before it moves it to `ready`.
LINK_TYPE = 'verifies'
UNSETTLED = ('fail', 'ambiguous', 'unverifiable')


def _detail(release_id) -> Optional[WorkItemReleaseDetail]:
    return WorkItemReleaseDetail.objects.filter(work_item_id=release_id).first()


def current(detail: Optional[WorkItemReleaseDetail]) -> Optional[acceptance.CurrentCheck]:
    """The release's current check, or None when it has none. A deleted check
    is none, and the approval waits until it is restored (§4.3)."""
    check_id = releases.check_id(detail)
    return acceptance.read_check(check_id, detail.work_item.project) if check_id else None


def _ended(check: acceptance.CurrentCheck) -> bool:
    return check.baseline in status_vocabulary.TERMINAL_STATUSES


# ---------------------------------------------------------------------------
# REQ-04: the verdict is on the release
# ---------------------------------------------------------------------------

def after_done(item: WorkItem) -> None:
    """In the transaction that moved ``item`` to `done`: when it is a
    release's current check and its verdict counts, the release gets one
    comment. The release does not move."""
    linked = WorkItemLink.objects.filter(from_work_item_id=item.id, link_type=LINK_TYPE).values('to_work_item_id')
    for release in WorkItem.objects.filter(id__in=linked, type='release'):
        detail = _detail(release.id)
        if releases.check_id(detail) != item.id:
            continue
        check = current(detail)
        if check is None or check.verdict is None:
            continue
        store.append_comment(
            release.id, COMMENT_AUTHOR, _verdict_comment(detail, check),
            source_message_id=f'release-check:{check.id}:{acceptance.timestamp(check.verdict_at)}:verdict',
            origin=write_gate.Origins.ROLLUP)


def _verdict_comment(detail: WorkItemReleaseDetail, check: acceptance.CurrentCheck) -> str:
    lines = [
        f'The release check {check.id} has a verdict. The release waits for a person to approve or cancel it.', '',
        f'Verdict: {check.verdict}',
        f'Candidate: {detail.candidate_sha}',
        f'Build: {detail.build_identifier or "(not recorded)"}',
    ]
    unsettled = [f'- {found.verdict}: {criterion}' for criterion, found in check.criteria.items()
                 if found.verdict in UNSETTLED]
    if unsettled:
        lines += ['', 'These criteria did not pass:', '', *unsettled]
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# REQ-05: what the check asks of an approval
# ---------------------------------------------------------------------------

def unfinished(detail: WorkItemReleaseDetail, check: Optional[acceptance.CurrentCheck]) -> Optional[str]:
    """Why no approval is possible yet, whatever its entries say, or None."""
    if check is None:
        if releases.check_id(detail) is None:
            return None
        return "The release's check has not started. The comments on the release hold the reason when there is one."
    if not _ended(check):
        return f"The release's check is running: it is `{check.status}`. Wait for its verdict."
    return None


def _changed() -> acceptance.AcceptanceConflictError:
    return acceptance.AcceptanceConflictError(
        'CHECK_CHANGED', "The release's check or its verdict changed after it was shown. Read the release again.")


def checked_approval(detail: WorkItemReleaseDetail, entries: list[dict], check_id: Optional[str],
                     verdict_at: Optional[str]) -> Optional[acceptance.CurrentCheck]:
    """The check that this approval rests on, or ``AcceptanceConflictError``.

    It is asked while the release's row is locked and reads the check once, so
    the record holds the verdict that the rule judged. ``entries`` match the
    release's criteria, and the last two are the check and the time of its
    verdict as the person saw them."""
    refuse = acceptance.AcceptanceConflictError
    check = current(detail)
    found = (str(check.id), check.verdict_at and acceptance.timestamp(check.verdict_at)) if check else (None, None)
    if (check_id, verdict_at) != found:
        raise _changed()
    reason = unfinished(detail, check)
    if reason is not None:
        raise refuse('VERDICT_REFUSED', reason)
    if check is not None and check.verdict not in (None, 'pass'):
        lacking = _without_risk(check, entries)
        if lacking:
            raise refuse('VERDICT_REFUSED', "The release's check did not pass. These criteria need an accepted risk: "
                         + '; '.join(f'"{criterion}"' for criterion in lacking))
    return check


def _without_risk(check: acceptance.CurrentCheck, entries: list[dict]) -> list[str]:
    """The criteria that need an accepted risk and have none. All of them need
    one when the report does not say which of them failed."""
    failing = {criterion for criterion, found in check.criteria.items() if found.verdict == 'fail'}
    if not failing or not failing <= {entry['criterion'] for entry in entries}:
        failing = {entry['criterion'] for entry in entries}
    return [entry['criterion'] for entry in entries if entry['criterion'] in failing and not entry['acceptedRisk']]


# ---------------------------------------------------------------------------
# REQ-06: the act that runs the check again
# ---------------------------------------------------------------------------

def run_again_refusal(release: WorkItem, check: Optional[acceptance.CurrentCheck]) -> Optional[tuple[str, str]]:
    """Why the check cannot run again now, as a code and a sentence, or None."""
    if release.status != 'in-review':
        return ('NOT_IN_REVIEW', f'The release is `{release.status}`, and only the check of a release at `in-review` '
                                 f'can run again.')
    if check is None:
        return 'NO_CHECK', 'The release has no check that could run again.'
    if not _ended(check):
        return 'CHECK_RUNNING', f"The release's check is running: it is `{check.status}`."
    if check.verdict is not None:
        return 'HAS_VERDICT', f"The release's check has the verdict `{check.verdict}`, so it does not run again."
    return None


@transaction.atomic
def run_again(release_id, *, status: str, person: str) -> WorkItem:
    """Moves the check back to `ready`, which starts its dispatch, and returns
    the release. ``status`` is the check's, as the person saw it, so of two
    requests the second finds it moved."""
    from .release_approval import ReleaseNotFoundError  # it imports this module

    refuse = acceptance.AcceptanceConflictError
    check_id = releases.check_id(_detail(release_id))
    # `no_key`, because an approval that holds the release refers to the check.
    seen = WorkItem.objects.select_for_update(no_key=True).filter(id=check_id).first() if check_id else None
    release = WorkItem.objects.select_for_update().filter(id=release_id, type='release').first()
    if release is None:
        raise ReleaseNotFoundError(f'no release {release_id}')
    detail = _detail(release_id)
    if releases.check_id(detail) != check_id:
        raise _changed()
    if write_gate.route(release.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
        write_gate.refuse(write_gate.Origins.ADMIN_UI, 'an act on a release')
    if seen is not None and seen.status != status:
        raise refuse('STATUS_CHANGED', f"The release's check is `{seen.status}` and no longer `{status}`. Read the "
                                       f'release again.')
    refusal = run_again_refusal(release, current(detail))
    if refusal is not None:
        raise refuse(*refusal)
    store.transition_status(check_id, 'ready', actor=person, origin=write_gate.Origins.ADMIN_UI)
    return release

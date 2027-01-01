"""
The header fill's write for one specification — Documents by Status REQ-03.

The command ``manage.py fill_document_status`` decides, from the header
word of the document's text on ``main``, which status an empty specification
gets. This module only writes that status, for one document, through
``apply_metadata`` as Core's own caller class, so the status history and the
event ``artifact.metadata_changed`` are written as for every other status.
It writes no work item, no approval and no task, so no agent starts.

It follows ``artifacts.delivered_fill.set_delivered``: in one transaction it
locks the document's record and reads again the five facts that the fill
decided on: the type is a specification type, the status is empty, no
document replaces it, its latest commit is the one whose text was read, and
no story that names it has started. When any of them changed between the
fill's read and this write, nothing is written and the reason is returned.
The document's text is never touched: the status is a field of Core's record.
"""

from __future__ import annotations

from dataclasses import dataclass

from django.db import transaction

from .models import CALLER_CORE, SPECIFICATION_TYPE_NAMES, Artifact, MetadataRefused, apply_metadata

# Documents by Status REQ-03: the actor of the fill's history rows.
ACTOR = 'status-fill'

CHANGED = 'It changed during the fill.'
NOT_CHANGED = 'the status was not changed'

# The baselines of a story that has not started (Documents by Status §2,
# "Started story").
NOT_STARTED = frozenset({'proposed', 'cancelled'})


@dataclass(frozen=True)
class Outcome:
    """Whether the status was written, and the reason when it was not."""
    written: bool
    reason: str | None = None


def has_started_story(document_id) -> bool:
    """Whether a story that is not deleted and names the document in its
    specification link has a baseline other than ``proposed`` and
    ``cancelled``. A status Core no longer knows (the baseline None) has
    started, as ``library.features._counted`` reads it."""
    from library import features

    return any(baseline not in NOT_STARTED
               for baseline in features._story_baselines([document_id]).get(document_id, []))


def set_from_header(document_id, status: str, *, commit: str | None) -> Outcome:
    """Set one empty specification to ``status``, as REQ-03 says, or return
    why not. ``commit`` is the record's latest commit that the fill read
    before it read the text. The checks are made under the record's lock, so
    a status set, a replacement added, a new commit or a started story since
    the fill's read is not overwritten."""
    with transaction.atomic():
        spec = Artifact.objects.select_for_update(of=('self',)).filter(pk=document_id).first()
        if spec is None:
            return Outcome(False, CHANGED)
        if spec.document_type_id not in SPECIFICATION_TYPE_NAMES:
            return Outcome(False, CHANGED)
        if spec.status:
            return Outcome(False, CHANGED)
        if spec.superseded_by_links.exists():
            return Outcome(False, CHANGED)
        if spec.latest_commit != commit:
            return Outcome(False, CHANGED)
        if has_started_story(spec.pk):
            return Outcome(False, CHANGED)
        try:
            written = apply_metadata(spec.pk, actor=ACTOR, caller=CALLER_CORE, status=status)
        except MetadataRefused as err:
            return Outcome(False, str(err))
    return Outcome(True) if written else Outcome(False, NOT_CHANGED)

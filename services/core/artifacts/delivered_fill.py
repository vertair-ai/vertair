"""
Delivered, set by Core for a shipped feature — Features View REQ-06.

The fill (``manage.py fill_features``) decides which Feature Specification a
release record proves shipped. This module only writes the status, for one
document, through ``apply_metadata`` as Core's own caller class, so the
status history and the metadata event are written as for every other status.
``CALLER_CORE`` skips the delivery-check task and the basis that an agent
must name (``artifacts.models``); no HTTP route passes that caller.

It follows ``artifacts.in_progress._set_in_progress``: in one transaction it
locks the document's record and checks again that the type is Feature
Specification, that the status is empty and that no document replaces it,
then sets the status. A document that has changed between the fill's read
and this write is not set, and the reason is returned for the report. The
document's text is never touched: the status is a field of Core's record.
"""

from __future__ import annotations

from dataclasses import dataclass

from django.db import transaction

from .models import CALLER_CORE, FEATURE_TYPE, STATUS_DELIVERED, Artifact, MetadataRefused, apply_metadata

# Definition Work Tracking REQ-11: Core's own settings are recorded as this.
ACTOR = 'platform:core'

NO_DOCUMENT = 'there is no such document'
NOT_A_SPECIFICATION = f'it is no longer a {FEATURE_TYPE}'
HAS_STATUS = 'its status is no longer empty'
REPLACED = 'it is now replaced by another document'
NOT_CHANGED = 'the status was not changed'


@dataclass(frozen=True)
class Outcome:
    """Whether the status was written, and the reason when it was not."""
    written: bool
    reason: str | None = None


def set_delivered(document_id) -> Outcome:
    """Set one Feature Specification to Delivered, as REQ-06 says, or
    return why not. The checks are made under the record's lock, so a status
    set or a replacement added since the fill's read is not overwritten."""
    with transaction.atomic():
        spec = Artifact.objects.select_for_update(of=('self',)).filter(pk=document_id).first()
        if spec is None:
            return Outcome(False, NO_DOCUMENT)
        if spec.document_type_id != FEATURE_TYPE:
            return Outcome(False, NOT_A_SPECIFICATION)
        if spec.status:
            return Outcome(False, HAS_STATUS)
        if spec.superseded_by_links.exists():
            return Outcome(False, REPLACED)
        try:
            written = apply_metadata(spec.pk, actor=ACTOR, caller=CALLER_CORE, status=STATUS_DELIVERED)
        except MetadataRefused as err:
            return Outcome(False, str(err))
    return Outcome(True) if written else Outcome(False, NOT_CHANGED)

"""
In Progress, set only when a person starts a feature — Definition Work
Tracking REQ-14.

Only a person's start of a feature from its approved build brief sets a
specification to In Progress (Reshape Features REQ-15). The start calls
``set_in_progress`` once for each specification the brief covers. Core has no
trigger and no periodic pass that sets In Progress: a build brief that is
saved, merged, registered or linked to a step item changes no status, and a
later status, set by a person, an agent or an audit, stays.

``set_in_progress`` classifies one document and sets it with actor
``platform:core``, through ``apply_metadata`` as Core's own caller class:

- typed Feature Specification, status unset, Draft, WIP, Ready for Audit or
  Audited: set In Progress;
- typed Feature Specification already In Progress or Delivered, or named by a
  supersession link as superseded: left as it is;
- any other type, or untyped: not a covered specification, ignored.
"""

from __future__ import annotations

import logging

from django.db import transaction

from .models import CALLER_CORE, Artifact, MetadataRefused, apply_metadata

logger = logging.getLogger(__name__)

# Definition Work Tracking REQ-11: Core's own settings are recorded as this.
ACTOR = 'platform:core'

SPECIFICATION_TYPE = 'Feature Specification'
IN_PROGRESS = 'In Progress'
# Statuses that are left as they are (REQ-14's second row).
LEFT_AS_IT_IS = frozenset({IN_PROGRESS, 'Delivered'})


def set_in_progress(specification_id) -> bool:
    """Classify one covered document and set it if REQ-14 says so. Returns
    True when it set In Progress, and False when it left the document as it
    was. It joins the transaction of its caller. The classification is made
    under the row's lock, so a status set between the read and the write is
    not overwritten, and a specification retyped in between is left as it
    is."""
    with transaction.atomic():
        spec = Artifact.objects.select_for_update(of=('self',)).get(pk=specification_id)
        if (spec.document_type_id != SPECIFICATION_TYPE or spec.status in LEFT_AS_IT_IS
                or spec.superseded_by_links.exists()):
            return False
        try:
            return apply_metadata(spec.pk, actor=ACTOR, caller=CALLER_CORE, status=IN_PROGRESS)
        except MetadataRefused:
            logger.exception('In Progress: %s was refused for %s', IN_PROGRESS, spec.pk)
            return False

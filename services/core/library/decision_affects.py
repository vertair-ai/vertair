"""
Decision Affects REQ-08 (Core's half): the answered, closed decisions of one
work item, for Core's full read of it (``GET /work-items/<uuid>?full=true``),
which carries them as ``affectedByDecisions``.

A decision counts when its stored status is ``done``, it has an answer, it
has a ``blocks`` or ``relates-to`` link to the item, and no later decision
re-presents it. A deleted decision never counts, nor one whose record tasks
are all deleted: ``decision_state.decisions`` leaves both out. The oldest
decision comes first.

Everything but the link is the decision read's own body
(``decisions._decision_bodies``): the answer is the stored comment that read
picks, not the record, so a close before the record is written gives the
same answer as after it.

``workitems.views`` imports this module inside its view, because ``library``
imports ``workitems`` and ``workitems`` must not import ``library`` when its
module loads.
"""

from __future__ import annotations

import re

from django.urls.converters import UUIDConverter

from workitems.models import WorkItemLink

from . import decision_state
from .decisions import AFFECTS_LINKS, _decision_bodies

DONE = 'done'

# The marker lines that lead a decision's description: its question key, then
# the decision it re-presents, if any (``decisions._description``; the PM
# Adjudicating Agent writes the same lines). The block is what follows them.
MARKER_LINES = re.compile(
    rf'\AQuestion key:[^\r\n]*\r?(?:\n|\Z)(?:Re-presents: {UUIDConverter.regex}[ \t]*\r?(?:\n|\Z))?',
    re.IGNORECASE)


def block_of(description: str | None) -> str:
    """The description without its leading marker lines."""
    return MARKER_LINES.sub('', description or '', count=1)


def affected_by_decisions(work_item_id) -> list[dict]:
    """The answered, closed decisions that affect the item, oldest first.

    An item that no decision affects costs one query. Any other costs the
    decision read's queries on top, a number that does not depend on how
    many decisions there are."""
    links = (WorkItemLink.objects
             .filter(to_work_item_id=work_item_id, link_type__in=AFFECTS_LINKS,
                     from_work_item__in=decision_state.decisions().filter(status=DONE))
             .select_related('from_work_item__assignee_user')
             .order_by('from_work_item__created_at', 'from_work_item_id', 'created_at', 'id'))
    link_of, items = {}, []
    for link in links:
        if link.from_work_item_id not in link_of:
            # A decision with both link types to the item counts once, by its
            # oldest link.
            link_of[link.from_work_item_id] = link.link_type
            items.append(link.from_work_item)
    if not items:
        return []

    out = []
    for item, body in zip(items, _bodies_in_order(items)):
        if body is None or body['answer'] is None or body['rePresentedBy'] is not None:
            continue
        out.append({
            'id': body['id'],
            'decisionNumber': body['decisionNumber'],
            'question': item.display_name,
            'block': block_of(item.description),
            'link': link_of[item.id],
            'answer': body['answer'],
            'recordId': body['record'] and body['record']['id'],
        })
    return out


def _bodies_in_order(items) -> list[dict | None]:
    """The decision read's body of each item, in the items' order; None for
    an item that read leaves out."""
    bodies = {body['id']: body for body in _decision_bodies(items)}
    return [bodies.get(str(item.id)) for item in items]

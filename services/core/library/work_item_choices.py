"""
The values a person may choose for a work item (Act on a Work Item REQ-02):
its statuses, its agents, its people and the link types a person may add.

One function computes them for a project and an item type, and also for an
item when there is one: the form for a new item (Write a Story) has a type
and no row, so its list stays that of the type. The item's read (``library.work_items.work_item_body``) gives them as
``choices``, and the change, link and create routes check against the same
function, so the interface holds no copy of any list.

Each list comes from the source Core's own validation uses:

- ``statuses``: the ten minimum statuses, then the project's custom statuses
  by name, less the ones the item type may not be set to by a person: every
  status for a release, every status whose baseline is ``done`` for a story,
  custom ones included, and none for any other type. For an item (work-item
  paths REQ-09), the list then keeps, in the same order, only the item's
  present status and the statuses to which a row of a person in
  ``workitems.moves`` leads from it, for the item's kind; an own status of
  the project is compared by its standard status. An approval and an open
  decision get no status;
- ``agents``: ``registry.get_installed_project_agents``, the list
  ``assignment.validate_assignment`` accepts; none for a decision, which is
  a person's work and takes no agent (Decision and Approval Types REQ-10);
- ``people``: the usernames of the active members of the group
  ``assignable-users``, by name, the people ``assignment.validate_assignment``
  accepts;
- ``linkTypes``: ``library.decisions.AFFECTS_LINKS``.
"""

from __future__ import annotations

from django.contrib.auth import get_user_model

from workitems import assignment, moves, project_config, registry, status_vocabulary, store
from workitems.models import WorkItem

from . import decision_state

RELEASE = 'release'
STORY = 'story'
DONE = 'done'


def _kind(item) -> str:
    """The item's kind in ``workitems.moves`` (REQ-01), by its type and the
    type of its direct parent."""
    parent_type = None
    if item.parent_id is not None:
        parent_type = WorkItem.objects.filter(id=item.parent_id).values_list('type', flat=True).first()
    return moves.kind_of(item.type, parent_type)


def _statuses(project: str, item_type: str, *, item=None) -> list[str]:
    if item_type == RELEASE:
        return []
    if item is not None and (item_type == store.APPROVAL_TYPE or decision_state.decision_state(
            item, decision_state.record_tasks(item.id)) == decision_state.OPEN):
        return []
    custom = sorted(project_config.get_custom_statuses(project), key=lambda row: row['status'])
    offered = [(status, status) for status in status_vocabulary.MINIMUM_STATUSES]
    offered += [(row['status'], status_vocabulary.baseline_of(row['status'], custom)) for row in custom
                if not status_vocabulary.is_minimum_status(row['status'])]
    offered = [(status, baseline) for status, baseline in offered
               if baseline is not None and not (item_type == STORY and baseline == DONE)]
    if item is None:
        return [status for status, _ in offered]
    # Work-item paths REQ-09: only where a row of a person leads from the
    # present status, compared by the standard statuses.
    kind = _kind(item)
    present = status_vocabulary.baseline_of(item.status, custom)
    return [status for status, baseline in offered
            if status == item.status or moves.fitting_rows(kind, present, baseline, moves.PERSON)]


def _people() -> list[str]:
    return list(get_user_model().objects
                .filter(is_active=True, groups__name=assignment.ASSIGNABLE_USERS_GROUP)
                .order_by('username').values_list('username', flat=True).distinct())


def work_item_choices(project: str, item_type: str, *, item=None) -> dict:
    """``{statuses, agents, people, linkTypes}`` for an item of this type in
    this project. With ``item``, the statuses are those a person may move
    this item to (work-item paths REQ-09); without it, those of the type."""
    # Imported here: ``library.decisions`` imports ``library.work_items``,
    # which imports this module, so an import at the top closes a circle.
    from .decisions import AFFECTS_LINKS

    return {
        'statuses': _statuses(project, item_type, item=item),
        'agents': [] if item_type == store.DECISION_TYPE else registry.get_installed_project_agents(project),
        'people': _people(),
        'linkTypes': list(AFFECTS_LINKS),
    }

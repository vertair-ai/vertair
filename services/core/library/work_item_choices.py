"""
The values a person may choose for a work item (Act on a Work Item REQ-02):
its statuses, its agents, its people and the link types a person may add.

One function computes them for a project and an item type, not for an item,
because the form for a new item (Write a Story) has a type and no row. The
item's read (``library.work_items.work_item_body``) gives them as
``choices``, and the change, link and create routes check against the same
function, so the interface holds no copy of any list.

Each list comes from the source Core's own validation uses:

- ``statuses``: the ten minimum statuses, then the project's custom statuses
  by name, less the ones the item type may not be set to by a person: every
  status for a release, every status whose baseline is ``done`` for a story,
  custom ones included, and none for any other type;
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

from workitems import assignment, project_config, registry, status_vocabulary, store

RELEASE = 'release'
STORY = 'story'
DONE = 'done'


def _statuses(project: str, item_type: str) -> list[str]:
    if item_type == RELEASE:
        return []
    custom = sorted(project_config.get_custom_statuses(project), key=lambda row: row['status'])
    offered = [(status, status) for status in status_vocabulary.MINIMUM_STATUSES]
    offered += [(row['status'], status_vocabulary.baseline_of(row['status'], custom)) for row in custom
                if not status_vocabulary.is_minimum_status(row['status'])]
    return [status for status, baseline in offered
            if baseline is not None and not (item_type == STORY and baseline == DONE)]


def _people() -> list[str]:
    return list(get_user_model().objects
                .filter(is_active=True, groups__name=assignment.ASSIGNABLE_USERS_GROUP)
                .order_by('username').values_list('username', flat=True).distinct())


def work_item_choices(project: str, item_type: str) -> dict:
    """``{statuses, agents, people, linkTypes}`` for an item of this type in
    this project."""
    # Imported here: ``library.decisions`` imports ``library.work_items``,
    # which imports this module, so an import at the top closes a circle.
    from .decisions import AFFECTS_LINKS

    return {
        'statuses': _statuses(project, item_type),
        'agents': [] if item_type == store.DECISION_TYPE else registry.get_installed_project_agents(project),
        'people': _people(),
        'linkTypes': list(AFFECTS_LINKS),
    }

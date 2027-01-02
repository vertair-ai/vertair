"""
Work-item paths REQ-11, T5: the scenarios of the rows whose target is "any",
the moves that a person chooses freely, and the row of the outside tool.

Each scenario starts the real act and ends with `assert_moved`, which finds
the move in the item's history with the maker that its origin gives:

- `hand-task`, `hand-part` and `hand-story` move an item through the window's
  change, `library.work_item_changes._change` behind
  `POST /api/work-items/<id>/change`, origin `ADMIN_UI`. The window does not
  offer "done" for a story, so a story's "done" goes through the outside
  interface.
- `hand-release` and `hand-decision` move an item through the outside
  interface, `workitems.views.admin_transition_work_item` behind
  `POST /admin/work-items/<id>/transition`, origin `EXTERNAL_API`. The window
  offers no status for a release and refuses an open decision.
- One move of a task goes through the administration form, origin
  `ADMIN_UI`, so this origin is shown as a person's too.
- `outside-tool` calls `store.transition_status` as
  `workitems.webhook_consumer` does: actor `jira-webhook:<key>`, origin
  `JIRA_WEBHOOK`, in a project in Jira mode.

A row whose target is "any" is shown for each of the ten statuses that its
conditions permit. Each preparation sets the status directly in the database
(`work_item_scenarios.new_item`), so it does not depend on the check of the
moves.
"""

from __future__ import annotations

import json

import pytest
from django.test import Client

from tests.jira_fixture import permissive_jira  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_app_support import lib  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_work_item import PROJECT, person
from tests.test_library_work_item_changes import change, changer
from tests.test_story_acceptance_guard import by_admin
from tests.test_subtask_completion import STORY_DETAIL
from tests.work_item_scenarios import assert_moved, new_item, shows
from workitems import moves, project_config, store, write_gate

TEN = list(moves.STATUSES)
# A release reaches "done" only by its approval (the condition
# `release-state`, `release_approval.transition_refusal`), so `hand-release`
# leaves "done" out.
RELEASE_TARGETS = [status for status in TEN if status != 'done']
# The window offers every status of a story but "done"
# (`library.work_item_choices._statuses`). A story's "done" is its own
# scenario, through the outside interface.
STORY_WINDOW_TARGETS = [status for status in TEN if status != 'done']
JIRA_KEY = 'TP-1'


def start_for(target: str) -> str:
    """A status other than `target` that no condition of the rows of this
    file refuses to leave for it: "proposed", and "ready" for "proposed"."""
    return 'ready' if target == 'proposed' else 'proposed'


def story(status: str) -> str:
    """A story with its five fields, so that `story-fields` permits every
    move out of "proposed"."""
    return new_item('story', status, project=PROJECT, storyDetail=STORY_DETAIL)


def part(status: str) -> str:
    """A part of a story. Its parent has its fields and is at work, so that
    the rollup of a finished part can move the parent to "in-review"."""
    return new_item('part', status, project=PROJECT, parentId=story('in-progress'))


def decision(status: str) -> str:
    """An open decision as `decision_state` reads it: a `records` link from
    its record task, which stands at "proposed", and a User Assignee."""
    person('alice')
    return new_item('decision', status, project=PROJECT, assigneeUser='alice')


def settle(decision_id: str) -> None:
    """A settling answer: an own answer of the User Assignee. It moves the
    record task to "ready", so `decision-can-close` no longer reads the
    decision as unanswered, and it does not send the decision back."""
    store.append_comment(decision_id, 'alice', 'Own answer: we keep the present image.')


def by_window(item_id: str, target: str) -> None:
    response = change(changer('bob'), item_id, status=target)
    assert response.status_code == 200, response.content


def by_outside_interface(item_id: str, target: str) -> None:
    response = Client().post(f'/admin/work-items/{item_id}/transition', data=json.dumps({'status': target}),
                             content_type='application/json', headers={'X-Actor': 'a-person'})
    assert response.status_code == 200, response.content
    assert response.json()['statusChanged'] is True


def by_outside_tool(item_id: str, target: str) -> None:
    """The call of `webhook_consumer._apply_validated_status_change_to`."""
    store.transition_status(item_id, target, actor=f'jira-webhook:{JIRA_KEY}',
                            origin=write_gate.Origins.JIRA_WEBHOOK)


def jira_mode() -> None:
    """The webhook of the outside tool is reached in Jira mode only. The
    items are created before, because Jira mode refuses a create of Core."""
    project_config.set_mode(PROJECT, 'jira')


# ------------------------------------------------------------ hand-task

@shows('hand-task', 'task')
@pytest.mark.parametrize('target', TEN)
def test_a_person_sets_each_status_of_a_task_in_the_window(lib, target):
    old = start_for(target)
    task = new_item('task', old, project=PROJECT)
    by_window(task, target)
    assert_moved(task, 'hand-task', old, target)


@shows('hand-task', 'task')
def test_a_person_sets_the_status_of_a_task_in_the_administration_form(db):
    task = new_item('task', 'ready', project=PROJECT)
    said = by_admin(task, 'in-progress')
    assert 'transitionStatus' not in said, said
    assert_moved(task, 'hand-task', 'ready', 'in-progress')


# ------------------------------------------------------------ hand-part

@shows('hand-part', 'part')
@pytest.mark.parametrize('target', TEN)
def test_a_person_sets_each_status_of_a_part_of_a_story_in_the_window(lib, target):
    old = start_for(target)
    item = part(old)
    by_window(item, target)
    assert_moved(item, 'hand-part', old, target)


# ----------------------------------------------------------- hand-story

@shows('hand-story', 'story')
@pytest.mark.parametrize('target', STORY_WINDOW_TARGETS)
def test_a_person_sets_each_status_of_a_story_but_done_in_the_window(lib, target):
    old = start_for(target)
    item = story(old)
    by_window(item, target)
    assert_moved(item, 'hand-story', old, target)


# `accepted-by-person` refuses "done" of a delivered story without an
# acceptance (`acceptance.done_refusal`), so that move is left out here: the
# row `story-accepted` makes it. This story is at work and not delivered.
@shows('hand-story', 'story')
def test_a_person_sets_a_story_that_is_not_delivered_to_done_through_the_outside_interface(db):
    item = story('in-progress')
    by_outside_interface(item, 'done')
    assert_moved(item, 'hand-story', 'in-progress', 'done')


# --------------------------------------------------------- hand-release

# "done" is left out: see RELEASE_TARGETS.
@shows('hand-release', 'release')
@pytest.mark.parametrize('target', RELEASE_TARGETS)
def test_a_person_sets_each_status_of_a_release_but_done_through_the_outside_interface(db, target):
    old = start_for(target)
    release = new_item('release', old, project=PROJECT)
    by_outside_interface(release, target)
    assert_moved(release, 'hand-release', old, target)


# -------------------------------------------------------- hand-decision

@shows('hand-decision', 'decision')
@pytest.mark.parametrize('target', TEN)
def test_a_person_sets_each_status_of_an_open_decision_by_hand(db, target):
    # A decision starts at "ready"; "ready" itself comes from "proposed".
    old = 'proposed' if target == 'ready' else 'ready'
    item = decision(old)
    if target == 'done':
        # `decision-can-close` refuses the outside interface here, so the
        # administration form closes the decision. The settling answer moves
        # it to "in-progress" first.
        settle(item)
        old = 'in-progress'
        by_admin(item, target)
    else:
        by_outside_interface(item, target)
    assert_moved(item, 'hand-decision', old, target)


# --------------------------------------------------------- outside-tool

# The approval is left out. The store refuses every move of an approval's
# status that is not its assignee's answer, whatever the origin
# (`store._validate_transition`, `APPROVAL_STATUS_TEXT`), so no call of the
# webhook moves one, and the row `outside-tool` does not name the approval.

@shows('outside-tool', 'task')
@pytest.mark.parametrize('target', TEN)
def test_the_outside_tool_sets_each_status_of_a_task(db, permissive_jira, target):  # noqa: F811
    old = start_for(target)
    task = new_item('task', old, project=PROJECT)
    jira_mode()
    by_outside_tool(task, target)
    assert_moved(task, 'outside-tool', old, target)


@shows('outside-tool', 'story')
def test_the_outside_tool_sets_the_status_of_a_story(db, permissive_jira):  # noqa: F811
    item = story('proposed')
    jira_mode()
    by_outside_tool(item, 'in-progress')
    assert_moved(item, 'outside-tool', 'proposed', 'in-progress')


@shows('outside-tool', 'part')
def test_the_outside_tool_sets_the_status_of_a_part_of_a_story(db, permissive_jira):  # noqa: F811
    item = part('proposed')
    jira_mode()
    by_outside_tool(item, 'in-progress')
    assert_moved(item, 'outside-tool', 'proposed', 'in-progress')


@shows('outside-tool', 'release')
def test_the_outside_tool_sets_the_status_of_a_release(db, permissive_jira):  # noqa: F811
    release = new_item('release', 'proposed', project=PROJECT)
    jira_mode()
    by_outside_tool(release, 'in-progress')
    assert_moved(release, 'outside-tool', 'proposed', 'in-progress')


@shows('outside-tool', 'decision')
def test_the_outside_tool_sets_the_status_of_a_decision(db, permissive_jira):  # noqa: F811
    item = decision('ready')
    jira_mode()
    by_outside_tool(item, 'in-progress')
    assert_moved(item, 'outside-tool', 'ready', 'in-progress')

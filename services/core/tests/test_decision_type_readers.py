"""
decision-and-approval-types.md REQ-14 — the other code that reads the type
`task`: the audit story, the command that connects a project to Jira, and
the derived status of a Jira Sub-task.

The store of this branch does not know the types `decision` and `approval`
yet, so each test creates an item of type `task` with the helpers of the
tests that stand beside it, then sets its type with a queryset update of the
one column (the build brief's rule 5: `updated_at` stays).
"""

from __future__ import annotations

import pytest

from workitems import store
from workitems.models import WorkItem, WorkItemLink

from tests.jira_fixture import jira_instance, permissive_jira  # noqa: F401 - pytest fixtures, used by name
from tests.test_connect_jira_command import jira_env, make_item, mode, run  # noqa: F401 - jira_env is a fixture
from tests.test_subtask_mirror import (
    deliver_link_event, jira_mode, make_parent, mirror_two_backlog_subtasks, row_for,
)
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    audit_env, audit_story, blockers_of, first_pass_task, make, pass_tasks, run_pass,
)
from workitems import audit_story as audit_story_rules


def set_type(item_id, type_):
    WorkItem.objects.filter(id=item_id).update(type=type_)


# ----------------------------------------------------------- the audit story

def test_an_open_decision_under_an_audit_story_still_blocks_the_next_pass_task(audit_env):
    """REQ-14: "`story_tasks` MUST count an item of type `decision` as it
    counts a `task`. Without this change, an open decision under an audit
    story would no longer hold the next pass"."""
    story = audit_story(audit_env)
    task = first_pass_task(story)
    decision = make('task', 'Open decision: retention', parent=task, status='ready')
    set_type(decision, 'decision')

    assert decision in {t.id for t in audit_story_rules.story_tasks(WorkItem.objects.get(id=story))}

    _, response = run_pass(audit_env, task, 'p', 'Fail')
    assert response.status_code == 200
    following = pass_tasks(story)[-1]
    assert following.id != task and following.status == 'waiting-on-dependency'
    assert blockers_of(following.id) == {decision}


def test_an_open_decision_under_an_audit_story_refuses_a_pass(audit_env):
    """REQ-14, the other reader of `story_tasks`: record-pass's open tasks
    (REQ-13 of the audit story) count an open decision as an open task."""
    story = audit_story(audit_env)
    task = first_pass_task(story)
    decision = make('task', 'Open decision: retention', parent=task, status='ready')
    set_type(decision, 'decision')

    _, response = run_pass(audit_env, task, 'p', 'Pass')
    assert response.status_code == 409 and response.json()['error'] == 'tasks-not-done'
    assert response.json()['tasks'] == [str(decision)]


# --------------------------------------------------------- the connect command

def test_connect_sends_a_decision_as_a_task_and_leaves_out_an_approval(clean_db, jira_env):
    """REQ-14: the command "MUST give `decision` the issue type that `task`
    has, so that the result is as today. It MUST leave out approvals, as it
    leaves out releases"."""
    decision = make_item(display_name='A decision')
    set_type(decision, 'decision')
    approval = make_item(display_name='An approval')
    set_type(approval, 'approval')

    run()

    assert mode()['mode'] == 'jira'
    assert len(jira_env.created) == 1, 'the decision only — an approval is never pushed'
    decision_key = store.get_work_item(decision).external_key
    assert decision_key
    created = {entry['key']: entry['fields'] for entry in jira_env.created}
    assert created[decision_key]['issuetype'] == {'name': 'Task'}
    assert WorkItem.objects.get(id=approval).external_key is None


def test_connect_sends_a_decision_under_a_story_as_a_subtask_like_a_task(clean_db, jira_env):
    story = make_item(item_type='story', display_name='A story')
    decision = make_item(display_name='A decision', parent_id=story)
    set_type(decision, 'decision')

    run()

    created = {entry['key']: entry['fields'] for entry in jira_env.created}
    story_key = store.get_work_item(story).external_key
    decision_key = store.get_work_item(decision).external_key
    assert created[decision_key]['issuetype'] == {'name': 'Sub-task'}
    assert created[decision_key]['parent'] == {'key': story_key}


# ---------------------------------------------------- the derived Sub-task status

@pytest.mark.parametrize('dependent_type', ['task', 'decision'])
def test_the_consumer_derives_the_status_of_a_decision_as_of_a_task(
        clean_db, jira_instance, dependent_type):  # noqa: F811
    """REQ-14: the consumer "derives a status only for an item of type
    `task` ... It MUST treat `decision` as it treats `task`". A person's
    Blocks link to a Backlog dependent whose blocker is not done records the
    dependent `waiting-on-dependency`, for either type."""
    parent = make_parent(jira_instance, status='in-progress', jira_status='In Progress')
    jira_mode()
    blocker, dependent = mirror_two_backlog_subtasks(jira_instance, parent)
    set_type(dependent.id, dependent_type)
    assert row_for('TP-81').status == 'proposed', 'Backlog, with no blocker'

    jira_instance.links.append(('TP-80', 'TP-81'))
    deliver_link_event(jira_instance, 'TP-80', 'TP-81')

    links = [(link.from_work_item_id, link.to_work_item_id) for link in WorkItemLink.objects.all()]
    assert links == [(blocker.id, dependent.id)]
    assert row_for('TP-81').type == dependent_type
    assert row_for('TP-81').status == 'waiting-on-dependency'

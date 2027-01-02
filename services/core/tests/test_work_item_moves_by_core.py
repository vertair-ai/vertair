"""
work-item-paths.md REQ-11, track T7: scenarios for the moves that Core makes
for parents, waiting items, Beta and decisions.

Each scenario prepares its items with the status set directly in the
database (`work_item_scenarios.new_item`, or an `update` where an existing
helper creates the item), starts the real act that the row's sentence names,
and then finds the move in the item's history with `assert_moved`. The maker
comes from the origin of the move's event, never from the actor.
"""

from __future__ import annotations

import pytest

from tests.test_library_app_support import lib
from tests.test_library_decision_answer import answer, with_marks
from tests.test_library_decision_put import pm_agents
from tests.test_library_work_item import PROJECT as LIBRARY_PROJECT
from tests.test_library_work_item import new_decision, person
from tests.test_decision_put_again import agent_decision, went_back_by_agent
from tests.test_send_back_answered_decisions import decision as answered_decision
from tests.test_send_back_answered_decisions import run as run_send_back
from tests.test_story_gate import PROJECT as GATE_PROJECT
from tests.test_story_gate import delivered_story, finish, gate, start_check
from tests.test_subtask_completion import BETA_URL, PR, STORY_DETAIL
from tests.work_item_scenarios import assert_moved, new_item, shows
from workitems import beta_deployment, store, write_gate
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem

__all__ = ['lib', 'pm_agents', 'gate']

QUALITY_ENGINEER = 'quality-engineer-agent'


def person_moves(item_id, status: str) -> None:
    """A person's move through the outside interface (REQ-03)."""
    store.transition_status(item_id, status, actor='a-person', origin=write_gate.Origins.EXTERNAL_API)


def blocks(blocker, item_id) -> None:
    store.create_link(blocker, item_id, 'blocks', actor='tester')


def story_values(**values) -> dict:
    return {'storyDetail': STORY_DETAIL, **values}


def settling_answer(decision_id) -> None:
    """The assignee's answer that settles the decision: it names option 2,
    which has no mark. It readies the record task."""
    store.append_comment(decision_id, 'alice', '2. fits the budget')


# ----------------------------------------------------------- parts-finished

@shows('parts-finished', 'part')
def test_parts_finished_a_part_is_done_when_its_last_child_is_done(clean_db):
    part = new_item('part', 'in-progress')
    child = new_item('task', 'in-progress', parentId=part)

    person_moves(child, 'done')

    assert_moved(part, 'parts-finished', 'in-progress', 'done')


@shows('parts-finished', 'task')
def test_parts_finished_a_task_is_done_when_its_last_child_is_done(clean_db):
    task = new_item('task', 'in-progress')
    child = new_item('task', 'in-progress', parentId=task)

    person_moves(child, 'done')

    assert_moved(task, 'parts-finished', 'in-progress', 'done')


def test_parts_finished_leaves_a_decision_with_a_settling_answer_open_when_its_last_child_is_done(lib):
    person()
    decision = new_item('decision', 'ready', project=LIBRARY_PROJECT, assigneeUser='alice')
    child = new_item('task', 'in-progress', project=LIBRARY_PROJECT, parentId=decision)
    settling_answer(decision)

    person_moves(child, 'done')

    assert store.get_work_item(decision).status == 'in-progress'


# --------------------------------------------------------- the story's parts

@shows('story-parts-finished', 'story')
def test_story_parts_finished_a_story_without_a_check_goes_to_in_review(gate):
    # Where Core records status, only a story that gets no check of its own
    # is not gated (story_gate.is_gated): the one the Quality Engineer holds.
    story = new_item('story', 'in-progress', project=GATE_PROJECT,
                     **story_values(assigneeAgentId=QUALITY_ENGINEER))
    part = new_item('task', 'in-progress', project=GATE_PROJECT, parentId=story)

    person_moves(part, 'done')

    assert_moved(story, 'story-parts-finished', 'in-progress', 'in-review')


@shows('story-check-passed', 'story')
def test_story_check_passed_the_check_ends_with_a_pass_for_the_present_delivery(gate):
    story, _ = delivered_story()
    check = start_check(story)

    finish(check, 'pass')

    assert_moved(story, 'story-check-passed', 'in-progress', 'in-review')


# -------------------------------------------------------- blockers-finished

@shows('blockers-finished', 'story', 'part', 'task', 'release')
@pytest.mark.parametrize('kind', ['story', 'part', 'task', 'release'])
def test_blockers_finished_an_item_is_ready_when_its_one_blocker_is_done(clean_db, kind):
    values = story_values() if kind == 'story' else {}
    item = new_item(kind, 'waiting-on-dependency', **values)
    blocker = new_item('task', 'in-progress')
    blocks(blocker, item)

    person_moves(blocker, 'done')

    assert_moved(item, 'blockers-finished', 'waiting-on-dependency', 'ready')


@shows('blockers-finished', 'decision')
def test_blockers_finished_a_decision_is_ready_when_its_one_blocker_is_done(lib):
    person()
    decision = new_item('decision', 'waiting-on-dependency', project=LIBRARY_PROJECT, assigneeUser='alice')
    blocker = new_item('task', 'in-progress', project=LIBRARY_PROJECT)
    blocks(blocker, decision)

    person_moves(blocker, 'done')

    assert_moved(decision, 'blockers-finished', 'waiting-on-dependency', 'ready')


# -------------------------------------------------- decision-answer-recorded

@shows('decision-answer-recorded', 'part', 'task')
@pytest.mark.parametrize('kind', ['part', 'task'])
def test_decision_answer_recorded_the_answer_readies_the_proposed_record_task(lib, kind):
    person()
    decision = new_item('task', 'ready', project=LIBRARY_PROJECT, assigneeUser='alice')
    record_task = new_item(kind, 'proposed', project=LIBRARY_PROJECT, assigneeAgentId='backend-agent')
    store.create_link(record_task, decision, store.RECORDS_LINK_TYPE, actor='tester')

    settling_answer(decision)

    assert_moved(record_task, 'decision-answer-recorded', 'proposed', 'ready')


# ------------------------------------------------------------------- Beta

def deployment_payload(item_id) -> dict:
    return {
        'type': 'beta_deployed', 'sourceMessageId': f'message-{item_id}', 'pull_requests': [PR.format(1)],
        'deployed_sha': 'sha-build-1', 'build_identifier': 'build-1',
        'build_url': 'https://ci.test/build-1/', 'beta_url': BETA_URL,
    }


def deploy(item_id) -> None:
    beta_deployment.apply_beta_deployment_to_work_item(
        item_id, deployment_payload(item_id), completion_key=f'message-{item_id}:{item_id}')


@shows('part-on-beta', 'part')
def test_part_on_beta_the_merged_part_runs_on_beta_and_is_done(clean_db):
    part = new_item('part', 'in-progress')

    deploy(part)

    assert_moved(part, 'part-on-beta', 'in-progress', 'done')


@shows('work-on-beta', 'task')
def test_work_on_beta_the_merged_task_runs_on_beta_and_waits_for_a_person(clean_db):
    task = new_item('task', 'in-progress')

    deploy(task)

    assert_moved(task, 'work-on-beta', 'in-progress', 'in-review')


@shows('work-on-beta', 'story')
def test_work_on_beta_the_merged_story_runs_on_beta_and_waits_for_a_person(gate):
    # A gated story is moved only by its check (story-check-passed); the
    # story that is not gated is the one the Quality Engineer holds.
    story = new_item('story', 'in-progress', project=GATE_PROJECT,
                     **story_values(assigneeAgentId=QUALITY_ENGINEER))

    deploy(story)

    assert_moved(story, 'work-on-beta', 'in-progress', 'in-review')


# -------------------------------------------- the decision and its asker

@shows('decision-sent-back', 'decision')
def test_decision_sent_back_an_answer_that_asks_for_more_sends_the_decision_back(lib):
    alice = person()
    decision, _ = new_decision()
    with_marks(decision, [3, 4])

    response = answer(alice, decision, {'option': 3})

    assert response.status_code == 200, response.content
    assert_moved(decision, 'decision-sent-back', 'ready', 'needs-clarification')


@shows('decision-answered', 'decision')
def test_decision_answered_a_settling_answer_moves_the_decision_to_in_progress(lib):
    alice = person()
    decision, _ = new_decision()
    with_marks(decision, [3, 4])

    response = answer(alice, decision, {'option': 2})

    assert response.status_code == 200, response.content
    assert_moved(decision, 'decision-answered', 'ready', 'in-progress')


def test_decision_answered_a_settling_answer_moves_a_decision_at_needs_clarification_to_in_progress(lib):
    alice = person()
    decision, _ = new_decision()
    with_marks(decision, [3, 4])
    WorkItem.objects.filter(pk=decision).update(status='needs-clarification')

    response = answer(alice, decision, {'option': 2})

    assert response.status_code == 200, response.content
    assert_moved(decision, 'decision-answered', 'needs-clarification', 'in-progress')


@shows('decision-put-again', 'decision')
def test_decision_put_again_the_earlier_decision_ends_when_the_asker_puts_it_again(lib, pm_agents):
    person()
    earlier = went_back_by_agent()

    agent_decision(re_presents=earlier)

    assert_moved(earlier, 'decision-put-again', 'needs-clarification', 'cancelled')


def test_decision_sent_back_by_the_record_task_through_the_command(lib):
    person()
    decision, [record_task] = new_decision()
    store.append_comment(decision, 'alice', '4')

    handle_command(build_envelope(Kind.WORK_ITEM_COMMAND, LIBRARY_PROJECT, payload={
        'command': 'transitionStatus', 'actor': 'backend-agent', 'workItemId': str(decision),
        'status': 'needs-clarification', 'expectedStatus': 'in-progress',
    }))

    assert_moved(decision, 'decision-sent-back', 'in-progress', 'needs-clarification')


def test_decision_sent_back_by_the_upgrade_command(lib):
    person()
    decision = answered_decision('Which store?', '4')

    out, err = run_send_back('--apply', decision)

    assert (out, err) == ([decision], [])
    assert_moved(decision, 'decision-sent-back', 'in-progress', 'needs-clarification')

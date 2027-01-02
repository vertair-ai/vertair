"""
The whole path of a work item, REQ-11, for the rows of the dispatcher: each
scenario sends the command that the dispatcher sends for the row's act, through
`command_consumer.handle_command`, the function the project's command consumer
calls for each command, and finds the move in the item's history with the
maker of the row.

The preparation sets the start status directly in the database
(`work_item_scenarios.new_item`), so that it does not depend on the check of the
moves. Each case sends `transitionStatus` with the keys `command`, `actor`,
`workItemId` and `status`, and the actor that the dispatcher gives for the act
(`services/scrummaster/src`). The maker comes from the origin of the move and
never from the actor.

The acts of each row, and the tests of the dispatcher that show that an act
sends its command, are in `services/scrummaster/test/work-item-moves.test.js`.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group

from tests.decision_support import decision_payload
from tests.work_item_scenarios import assert_moved, new_item, shows
from workitems import assignment, moves, store
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemLink, WorkItemParking

S, P, T, R, D = moves.S, moves.P, moves.T, moves.R, moves.D

# The actors that the dispatcher writes on its commands.
AGENT = 'backend-agent'                     # an agent's own report: gateway.js, admission.js
SYSTEM = 'system'                           # admission.js, reprompt.js, conflictRecovery.js
VERIFICATIONS = 'system:verifications'      # verifications.js, storyChecks.js, releaseChecks.js
PM_ACTOR = 'pm-agent:session-1'             # gateway.js: `${agentId}:${sessionId}`
REWORK = 'scrummaster'                      # rework.js

QUALITY_ENGINEER = 'quality-engineer-agent'
PERSON = 'alice'

STORY_DETAIL = {
    'behavior': 'The behavior.', 'acceptanceCriteria': '- It works.', 'constraints': 'None.',
    'edgeCases': 'None.', 'outOfScope': 'Nothing.',
}


def send_command(item_id, payload: dict):
    """The command through the function that `command_consumer.py` calls for
    each command, in the envelope of the item's project."""
    project = WorkItem.objects.get(pk=item_id).project
    return handle_command(build_envelope(Kind.WORK_ITEM_COMMAND, project, payload=payload))


def send(item_id, status: str, actor: str):
    """`transitionStatus` as the dispatcher sends it."""
    return send_command(item_id, {'command': 'transitionStatus', 'actor': actor, 'workItemId': str(item_id),
                                  'status': status})


# ---------------------------------------------------------------------------
# Preparations
# ---------------------------------------------------------------------------

def plain(kind: str, status: str) -> str:
    """An item of the kind at the status. A story has the fields that it
    needs to leave `proposed`."""
    if kind == S:
        return new_item(kind, status, storyDetail=STORY_DETAIL)
    return new_item(kind, status)


def story_check(kind: str, status: str) -> str:
    """A check of a story, as ScrumMaster creates it: a story of the Quality
    Engineer with the fields of a story. No subtask, no `in-review` and no Beta
    deployment name it, so `accepted-by-person` (acceptance.done_refusal)
    permits `done`. The assignee is set in the database, as the status is."""
    item_id = new_item(S, status, storyDetail=STORY_DETAIL, displayName='Verify story: a story')
    WorkItem.objects.filter(pk=item_id).update(assignee_agent_id=QUALITY_ENGINEER)
    return item_id


def answered_decision(status: str) -> tuple[str, str]:
    """A decision of a person with a settling answer: its User Assignee
    answered with an option that no mark says settles nothing, so its record
    task left `proposed` and the decision did not go back to the asker. Returns
    the decision and its record task."""
    user, _ = get_user_model().objects.get_or_create(username=PERSON)
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    user.groups.add(group)
    decision = new_item(D, status)
    WorkItem.objects.filter(pk=decision).update(assignee_user=user)
    store.append_comment(decision, PERSON, 'Option 2')
    link = WorkItemLink.objects.get(to_work_item_id=decision, link_type=store.RECORDS_LINK_TYPE)
    assert WorkItem.objects.get(pk=link.from_work_item_id).status == 'ready', (
        'the answer did not start the recording of the decision')
    assert WorkItem.objects.get(pk=decision).status == 'in-progress', 'the answer did not move the decision'
    return decision, str(link.from_work_item_id)


# ---------------------------------------------------------------------------
# The plain rows: one command `transitionStatus`
# ---------------------------------------------------------------------------

# (row, kinds, start status, target, actor, preparation). The start is the one
# that only this row explains where there is one, and otherwise the usual one.
PLAIN_ROWS = (
    ('work-started', (S, P, T), 'ready', 'in-progress', AGENT, plain),
    ('work-started-again', (S, P, T), 'failed', 'in-progress', AGENT, plain),
    ('agent-asks', (S, P, T), 'in-progress', 'needs-clarification', AGENT, plain),
    ('blocker-ended', (S, P, T, R, D), 'waiting-on-dependency', 'needs-clarification', SYSTEM, plain),
    ('work-stuck', (S, P, T), 'in-progress', 'needs-clarification', SYSTEM, plain),
    ('usage-limit', (S, P, T), 'in-progress', 'ready', SYSTEM, plain),
    ('work-failed', (S, P, T), 'in-progress', 'failed', AGENT, plain),
    ('work-stopped', (S, P, T), 'in-progress', 'cancelled', AGENT, plain),
    ('draft-finished', (P, T), 'in-progress', 'done', AGENT, plain),
    ('correction-prepared', (P,), 'proposed', 'ready', VERIFICATIONS, plain),
    ('check-prepared', (S,), 'proposed', 'ready', VERIFICATIONS, story_check),
    ('check-finished', (S,), 'in-progress', 'done', VERIFICATIONS, story_check),
    ('check-not-needed', (S,), 'in-progress', 'cancelled', VERIFICATIONS, story_check),
    ('check-tried-again', (S,), 'failed', 'ready', VERIFICATIONS, story_check),
    ('check-too-late', (S,), 'in-progress', 'failed', VERIFICATIONS, story_check),
)

CASES = [
    pytest.param(row, kind, start, target, actor, prepare, id=f'{row}-{kind}')
    for row, kinds, start, target, actor, prepare in PLAIN_ROWS
    for kind in kinds
]


@pytest.mark.parametrize('row, kind, start, target, actor, prepare', CASES)
def test_the_command_of_the_dispatcher_makes_the_move_of_its_row(clean_db, row, kind, start, target, actor,
                                                                 prepare):
    item_id = prepare(kind, start)

    send(item_id, target, actor)

    assert WorkItem.objects.get(pk=item_id).status == target
    assert_moved(item_id, row, start, target)


for _row, _kinds, *_rest in PLAIN_ROWS:
    shows(_row, *_kinds)(test_the_command_of_the_dispatcher_makes_the_move_of_its_row)


# ---------------------------------------------------------------------------
# decision-closed: `recordDecision`, as the gateway sends it
# ---------------------------------------------------------------------------

@shows('decision-closed', D)
def test_the_record_of_the_answer_closes_the_decision(clean_db):
    decision, record_task = answered_decision('ready')

    send_command(decision, {**decision_payload(actor=PM_ACTOR),
                            'workItemIds': [decision], 'recordTaskId': record_task})

    assert_moved(decision, 'decision-closed', 'in-progress', 'done')


# ---------------------------------------------------------------------------
# corrections-go-on: `park` and `unpark`, as rework.js sends them
# ---------------------------------------------------------------------------

@shows('corrections-go-on', S, P, T)
@pytest.mark.parametrize('kind', (S, P, T))
def test_the_unpark_of_rework_goes_on_with_the_corrections(clean_db, kind):
    item_id = plain(kind, 'in-progress')
    verification = new_item(T, 'done', project=WorkItem.objects.get(pk=item_id).project)
    url = 'https://github.com/example/repo/pull/7'

    # rework.js parks the item when the rounds of rework are used up.
    send_command(item_id, {
        'command': 'park', 'actor': REWORK, 'workItemId': str(item_id),
        'cause': WorkItemParking.REWORK_EXHAUSTED, 'causeKey': str(uuid.uuid4()),
        'reason': f'The verifier failed {url} again at commit abc123, after 2 rounds of rework.',
        'verificationId': verification, 'pullRequest': url, 'newStatus': 'needs-clarification',
        'comment': f'[system] The verifier failed {url} again. The item is parked until a person resumes it.\n'
                   f'Ticket: {item_id}',
    })
    assert WorkItemParking.objects.filter(work_item_id=item_id, cleared_at__isnull=True).exists()
    assert_moved(item_id, 'work-stuck', 'in-progress', 'needs-clarification')

    # A pass of the verifier on the same head resumes it.
    send_command(item_id, {
        'command': 'unpark', 'actor': REWORK, 'workItemId': str(item_id), 'why': 'passed',
        'newStatus': 'in-progress',
    })

    assert WorkItem.objects.get(pk=item_id).status == 'in-progress'
    assert not WorkItemParking.objects.filter(work_item_id=item_id, cleared_at__isnull=True).exists()
    assert_moved(item_id, 'corrections-go-on', 'needs-clarification', 'in-progress')

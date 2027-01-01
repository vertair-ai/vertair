"""
Decision and Approval Types, the store's part (track T1).

REQ-01  the type `decision` at the `records` link, and the refusals of
        `create_work_item` for both types and for an approval as a parent;
REQ-09  the store's guard of an approval: its status, its rollup, its User
        Assignee and its deletion;
REQ-10  the store's refusal of an agent for both types.

Every write goes through `workitems.store`, the one writer of canonical state.
An approval is created as `workitems/approvals.py` will create it, with
`create_work_item(..., approval=True)`, and answered as it will answer it,
with `_transition_status_core(..., accepting=True)`.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group

from workitems import assignment, store, write_gate
from workitems.models import WorkItem, WorkItemHistory, WorkItemLink

PROJECT = 'test-project'          # the fixture catalog: refinement-agent, backend-agent
AGENT = 'backend-agent'
OTHER_AGENT = 'refinement-agent'


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def people(clean_db):
    """Two people who may each be a User Assignee."""
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    for username in ('alice', 'bob'):
        get_user_model().objects.create_user(username).groups.add(group)


def new_item(*, type='task', status='proposed', **fields) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': type, 'displayName': 'an item',
                            'status': status, **fields}, actor='tester')
    return item_id


def new_approval(*, status='ready', assignee='alice', **fields) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'approval', 'displayName': 'Approve it',
                            'status': status, 'assigneeUser': assignee, **fields},
                           actor='tester', approval=True)
    return item_id


def new_decision(**fields) -> tuple[str, str]:
    """A person's task and its record task, linked by `records`."""
    decision = new_item(status='ready', assigneeUser='alice', **fields)
    task = new_item(assigneeAgentId=AGENT)
    store.create_link(task, decision, 'records', actor='manager')
    return decision, task


def snapshot(item_id) -> tuple:
    """What a refused write must leave as it was: the row and its history."""
    item = WorkItem.all_objects.get(pk=item_id)
    history = list(WorkItemHistory.objects.filter(work_item_id=item_id)
                   .order_by('occurred_at', 'id').values_list('field', 'old_value', 'new_value', 'actor'))
    return (item.type, item.status, item.assignee_agent_id, item.assignee_user_id, item.parent_id,
            item.deleted_at, item.updated_at, history)


def type_history(item_id) -> list[tuple]:
    return list(WorkItemHistory.objects.filter(work_item_id=item_id, field='type')
                .values_list('old_value', 'new_value', 'actor'))


def counts() -> tuple[int, int, int]:
    return WorkItem.all_objects.count(), WorkItemHistory.objects.count(), WorkItemLink.objects.count()


def answer(item_id, status: str) -> WorkItem:
    """The way an approval's answer moves it (the brief's contract)."""
    return store._transition_status_core(item_id, status, actor='alice', origin=write_gate.Origins.EXTERNAL_API,
                                         accepting=True)


# ---------------------------------------------------------------------------
# REQ-01 — the type `decision` at the `records` link
# ---------------------------------------------------------------------------

def test_req01_a_records_link_makes_the_task_a_decision_with_one_history_row_and_updated_at_kept(people):
    decision = new_item(status='ready', assigneeUser='alice')
    task = new_item(assigneeAgentId=AGENT)
    before = WorkItem.objects.get(pk=decision)

    store.create_link(task, decision, 'records', actor='manager')

    after = WorkItem.objects.get(pk=decision)
    assert after.type == 'decision'
    assert after.updated_at == before.updated_at, 'only the column type changes'
    assert (after.status, after.display_name, after.assignee_user_id, after.assignee_agent_id) == (
        before.status, before.display_name, before.assignee_user_id, before.assignee_agent_id)
    assert after.decision_number is not None
    assert type_history(decision) == [('task', 'decision', 'manager')]
    assert WorkItem.objects.get(pk=task).type == 'task', 'the record task stays a task'
    assert type_history(task) == []


def test_req01_a_records_link_delivered_twice_writes_one_type_row(people):
    decision, task = new_decision()
    number = WorkItem.objects.get(pk=decision).decision_number

    result = store.create_link(task, decision, 'records', actor='manager')

    assert result['deduped'] is True
    assert type_history(decision) == [('task', 'decision', 'manager')]
    assert WorkItem.objects.get(pk=decision).decision_number == number


def test_req01_a_second_record_task_writes_no_second_type_row(people):
    decision, _ = new_decision()
    second = new_item(assigneeAgentId=AGENT)

    store.create_link(second, decision, 'records', actor='manager')

    assert WorkItem.objects.get(pk=decision).type == 'decision'
    assert type_history(decision) == [('task', 'decision', 'manager')]


def test_req01_a_target_of_another_type_keeps_its_type(people):
    story = new_item(type='story')
    task = new_item(assigneeAgentId=AGENT)

    store.create_link(task, story, 'records', actor='manager')

    assert WorkItem.objects.get(pk=story).type == 'story'
    assert type_history(story) == []


def test_req01_a_persons_task_without_a_record_task_stays_a_task(people):
    item = new_item(status='ready', assigneeUser='alice')
    other = new_item()

    store.create_link(other, item, 'blocks', actor='manager')

    assert WorkItem.objects.get(pk=item).type == 'task'
    assert type_history(item) == []


def test_req01_a_records_link_to_an_approval_is_refused_and_writes_nothing(people):
    approval = new_approval()
    task = new_item(assigneeAgentId=AGENT)
    before, totals = snapshot(approval), counts()

    with pytest.raises(store.ValidationError):
        store.create_link(task, approval, 'records', actor='manager')

    assert snapshot(approval) == before
    assert counts() == totals
    assert WorkItem.objects.get(pk=approval).decision_number is None


@pytest.mark.parametrize('item_type, text', [
    ('decision', 'createWorkItem: a decision is made by putting a decision, not by creating an item of the type '
                 '"decision"'),
    ('approval', 'createWorkItem: an approval is made by asking for an approval, not by creating an item of the '
                 'type "approval"'),
])
def test_req01_creating_either_type_without_the_argument_is_refused_and_writes_no_row(people, item_type, text):
    totals = counts()

    with pytest.raises(store.ValidationError) as refused:
        new_item(type=item_type, assigneeUser='alice')

    assert str(refused.value) == text
    assert counts() == totals


def test_req01_the_argument_creates_only_an_approval(people):
    totals = counts()

    with pytest.raises(store.ValidationError):
        store.create_work_item({'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'task',
                                'displayName': 'an item', 'assigneeUser': 'alice'}, actor='tester', approval=True)

    assert counts() == totals


def test_req01_the_argument_creates_an_approval(people):
    approval = new_approval()

    item = WorkItem.objects.get(pk=approval)
    assert (item.type, item.status, item.assignee_user.username, item.assignee_agent_id) == (
        'approval', 'ready', 'alice', None)


def test_req01_an_approval_as_a_parent_is_refused_and_writes_no_row(people):
    approval = new_approval()
    totals = counts()

    with pytest.raises(store.ValidationError) as refused:
        new_item(parentId=approval)

    assert str(refused.value) == 'createWorkItem: an approval has no child items'
    assert counts() == totals


# ---------------------------------------------------------------------------
# REQ-09 — the store's guard of an approval
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_req09_the_store_refuses_to_move_an_open_approval_and_changes_nothing(people, status):
    approval = new_approval()
    before = snapshot(approval)

    with pytest.raises(store.ValidationError) as refused:
        store.transition_status(approval, status, actor='bob')

    assert str(refused.value) == store.APPROVAL_STATUS_TEXT
    assert snapshot(approval) == before


def test_req09_a_write_of_the_present_status_passes_and_changes_nothing(people):
    approval = new_approval()
    before = snapshot(approval)

    result = store.transition_status(approval, 'ready', actor='bob')

    assert result.status_changed is False
    assert snapshot(approval) == before


@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_req09_the_answer_moves_the_approval_and_nothing_reopens_it(people, status):
    approval = new_approval()

    assert answer(approval, status).status == status
    closed = snapshot(approval)

    for reopened in ('ready', 'in-progress', 'proposed'):
        with pytest.raises(store.ValidationError):
            store.transition_status(approval, reopened, actor='bob')
    assert snapshot(approval) == closed


def test_req09_a_childs_rollup_leaves_an_approval_as_it_is(people):
    approval = new_approval()
    child = new_item()
    # The admin's form can still set an approval as an existing item's parent.
    WorkItem.objects.filter(pk=child).update(parent_id=approval)
    before = snapshot(approval)

    store.transition_status(child, 'done', actor='tester')

    assert WorkItem.objects.get(pk=child).status == 'done'
    assert snapshot(approval) == before


def test_req09_clearing_the_user_assignee_of_an_approval_is_refused(people):
    approval = new_approval()
    before = snapshot(approval)

    for cleared in (None, ''):
        with pytest.raises(store.ValidationError) as refused:
            store.assign_work_item(approval, user=cleared, actor='manager')
        assert str(refused.value) == store.APPROVAL_NEEDS_PERSON_TEXT
    assert snapshot(approval) == before


def test_req09_an_approval_can_be_reassigned_to_another_person(people):
    approval = new_approval()

    store.assign_work_item(approval, user='bob', actor='manager')

    assert WorkItem.objects.get(pk=approval).assignee_user.username == 'bob'


@pytest.mark.parametrize('closing', [None, 'done', 'cancelled'])
def test_req09_an_approval_open_or_closed_cannot_be_deleted(people, closing):
    approval = new_approval()
    if closing:
        answer(approval, closing)
    before = snapshot(approval)

    with pytest.raises(store.ValidationError) as refused:
        store.mark_work_item_deleted(approval, actor='operator')

    assert str(refused.value) == 'An approval cannot be deleted. Its assignee can send it back.'
    assert snapshot(approval) == before


def test_req09_another_item_can_wait_for_an_approval(people):
    approval = new_approval()
    other = new_item()

    store.create_link(approval, other, 'blocks', actor='manager')

    assert WorkItemLink.objects.filter(from_work_item_id=approval, to_work_item_id=other,
                                       link_type='blocks').exists()


# ---------------------------------------------------------------------------
# REQ-10 — no agent for either type
# ---------------------------------------------------------------------------

def test_req10_creating_an_approval_with_an_agent_is_refused_and_writes_no_row(people):
    totals = counts()

    with pytest.raises(store.ValidationError) as refused:
        new_approval(assigneeAgentId=AGENT)

    assert str(refused.value) == store.NO_AGENT_TEXT
    assert counts() == totals


@pytest.mark.parametrize('kind', ['decision', 'approval'])
def test_req10_assigning_an_agent_to_either_type_is_refused_and_changes_nothing(people, kind):
    item = new_decision()[0] if kind == 'decision' else new_approval()
    before = snapshot(item)

    with pytest.raises(store.ValidationError) as refused:
        store.assign_work_item(item, AGENT, actor='scrummaster')

    assert str(refused.value) == 'assignWorkItem: a decision or an approval is a person\'s work and takes no agent'
    assert snapshot(item) == before


def test_req10_a_decision_that_holds_an_agent_may_name_it_again_or_clear_it_but_not_change_it(people):
    # An earlier decision can still name an agent: the type comes after it.
    decision = new_item(status='ready', assigneeUser='alice', assigneeAgentId=AGENT)
    store.create_link(new_item(assigneeAgentId=AGENT), decision, 'records', actor='manager')
    assert WorkItem.objects.get(pk=decision).type == 'decision'

    store.assign_work_item(decision, AGENT, actor='scrummaster')
    assert WorkItem.objects.get(pk=decision).assignee_agent_id == AGENT

    with pytest.raises(store.ValidationError):
        store.assign_work_item(decision, OTHER_AGENT, actor='scrummaster')
    assert WorkItem.objects.get(pk=decision).assignee_agent_id == AGENT

    store.assign_work_item(decision, clear_agent=True, actor='manager')
    assert WorkItem.objects.get(pk=decision).assignee_agent_id is None


def test_req10_the_record_task_keeps_its_agent(people):
    _, task = new_decision()

    store.assign_work_item(task, OTHER_AGENT, actor='scrummaster')

    assert WorkItem.objects.get(pk=task).assignee_agent_id == OTHER_AGENT

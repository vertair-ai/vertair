"""
act-on-a-work-item.md — the store's two new writes.

REQ-05  `store.assign_work_item(..., clear_agent=True)` clears the Agent
        Assignee: one history row and one `work_item.assigned` event, nothing
        for an item without an agent, refused with an agent, refused by the
        write gate outside RECORD, and no change of status or links.
REQ-07  `store.remove_link(link_id, *, actor, origin)`, the store's part: one
        `work_item.record_deleted` event, one history row on the `to` item that
        reverses the row a new link writes, the link gone, both statuses kept,
        a missing link refused with ValidationError, and every write-gate
        answer but RECORD refused.

Every test calls the store directly. The routes of REQ-03 and REQ-07 are
other tracks, with their own tests.
"""

from __future__ import annotations

import uuid

import pytest

from workitems import jira_writer, project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemLink

PROJECT = 'test-project'          # the fixture catalog: refinement-agent, backend-agent


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def new_item(project=PROJECT, **fields):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'X', **fields},
                           actor='tester')
    return item_id


def agent_history(work_item_id):
    return list(WorkItemHistory.objects.filter(work_item_id=work_item_id, field='assignee_agent_id')
                .order_by('occurred_at').values_list('old_value', 'new_value', 'actor'))


def link_history(work_item_id):
    return list(WorkItemHistory.objects.filter(work_item_id=work_item_id, field='work_item_link')
                .order_by('occurred_at').values_list('old_value', 'new_value', 'actor'))


def events(event_type, work_item_id=None):
    rows = OutboxEvent.objects.filter(event_type=event_type)
    if work_item_id is not None:
        rows = rows.filter(work_item_id=work_item_id)
    return [e.payload for e in rows.order_by('created_at')]


def counts():
    """Every row a refused write must leave as it was."""
    return (WorkItemHistory.objects.count(), OutboxEvent.objects.count(), WorkItemLink.objects.count())


@pytest.fixture
def no_tracker(monkeypatch):
    """A refused write must reach no tracker: any push fails the test."""
    def refuse_push(*args, **kwargs):
        raise AssertionError('a refused write pushed to the tracker')
    monkeypatch.setattr(jira_writer, 'push_assignment', refuse_push)
    monkeypatch.setattr(jira_writer, 'push_link', refuse_push)


# ---------------------------------------------------------------------------
# REQ-05 — the store clears an agent assignee on request
# ---------------------------------------------------------------------------

def test_req05_a_clear_writes_one_history_row_and_one_event_and_a_fresh_read_has_no_agent(clean_db):
    item_id = new_item(assigneeAgentId='backend-agent')
    before = WorkItem.objects.get(id=item_id).updated_at
    events_before = len(events('work_item.assigned', item_id))

    store.assign_work_item(item_id, clear_agent=True, actor='pat', origin=write_gate.Origins.ADMIN_UI)

    item = WorkItem.objects.get(id=item_id)
    assert item.assignee_agent_id is None
    assert item.updated_at > before, 'a clear sets updated_at, as every assignment does'
    assert agent_history(item_id)[-1] == ('backend-agent', None, 'pat')
    assigned = events('work_item.assigned', item_id)
    assert len(assigned) == events_before + 1
    assert assigned[-1]['assigneeAgentId'] is None
    assert assigned[-1]['previous'] == 'backend-agent'


def test_req05_a_second_clear_writes_neither_row_nor_event(clean_db):
    item_id = new_item(assigneeAgentId='backend-agent')
    store.assign_work_item(item_id, clear_agent=True, actor='pat')
    before = counts()
    updated_at = WorkItem.objects.get(id=item_id).updated_at

    store.assign_work_item(item_id, clear_agent=True, actor='pat')

    assert counts() == before
    item = WorkItem.objects.get(id=item_id)
    assert item.assignee_agent_id is None
    assert item.updated_at == updated_at


def test_req05_a_clear_of_an_item_that_never_had_an_agent_writes_nothing(clean_db):
    item_id = new_item()
    before = counts()

    store.assign_work_item(item_id, clear_agent=True, actor='pat')

    assert counts() == before
    assert WorkItem.objects.get(id=item_id).assignee_agent_id is None


def test_req05_without_clear_agent_and_without_an_agent_the_agent_is_left(clean_db):
    item_id = new_item(assigneeAgentId='backend-agent')
    history = agent_history(item_id)

    # Neither value: refused, as before REQ-05.
    with pytest.raises(store.ValidationError):
        store.assign_work_item(item_id, actor='pat')
    # Only the User Assignee: the agent is left as it is.
    store.assign_work_item(item_id, user=None, actor='pat')

    assert WorkItem.objects.get(id=item_id).assignee_agent_id == 'backend-agent'
    assert agent_history(item_id) == history


def test_req05_an_agent_together_with_clear_agent_is_refused_and_writes_nothing(clean_db):
    item_id = new_item(assigneeAgentId='backend-agent')
    before = counts()

    with pytest.raises(store.ValidationError):
        store.assign_work_item(item_id, 'refinement-agent', clear_agent=True, actor='pat')

    assert counts() == before
    assert WorkItem.objects.get(id=item_id).assignee_agent_id == 'backend-agent'


@pytest.mark.parametrize('origin', [write_gate.Origins.ADMIN_UI, write_gate.Origins.DIRECT])
def test_req05_where_core_does_not_record_the_status_a_clear_is_refused_by_the_write_gate(
        clean_db, no_tracker, origin):
    # ADMIN_UI is answered REFUSE in Jira mode, DIRECT is answered PUSH. Both refuse the clear.
    item_id = new_item(externalKey='UA-1', assigneeAgentId='backend-agent')
    project_config.set_mode(PROJECT, 'jira')
    before = counts()

    with pytest.raises(write_gate.WriteGateRejectedError):
        store.assign_work_item(item_id, clear_agent=True, actor='pat', origin=origin)

    assert counts() == before
    assert WorkItem.objects.get(id=item_id).assignee_agent_id == 'backend-agent'


def test_req05_a_clear_changes_no_status_and_removes_no_link(clean_db):
    blocker = new_item()
    item_id = new_item(assigneeAgentId='backend-agent')
    store.create_link(blocker, item_id, 'blocks', actor='tester')
    store.transition_status(blocker, 'in-progress', actor='tester')
    store.transition_status(blocker, 'done', actor='tester')
    store.transition_status(item_id, 'ready', actor='tester')
    store.transition_status(item_id, 'in-progress', actor='tester')

    store.assign_work_item(item_id, clear_agent=True, actor='pat')

    item = WorkItem.objects.get(id=item_id)
    assert (item.status, item.assignee_agent_id) == ('in-progress', None)
    assert WorkItemLink.objects.filter(from_work_item_id=blocker, to_work_item_id=item_id).count() == 1


# ---------------------------------------------------------------------------
# REQ-07 — the store removes a link and records the removal
# ---------------------------------------------------------------------------

def test_req07_a_removal_writes_one_event_one_reversed_history_row_and_deletes_the_link(clean_db):
    blocker = new_item()
    dependent = new_item()
    created = store.create_link(blocker, dependent, 'blocks', actor='tester')
    statuses = {i: WorkItem.objects.get(id=i).status for i in (blocker, dependent)}
    deleted_before = len(events(store.RECORD_DELETED_EVENT_TYPE))

    result = store.remove_link(created['id'], actor='pat', origin=write_gate.Origins.ADMIN_UI)

    assert result == {'id': created['id'], 'fromWorkItemId': str(blocker), 'toWorkItemId': str(dependent),
                      'linkType': 'blocks'}
    assert not WorkItemLink.objects.filter(id=created['id']).exists()

    # The row is the exact reverse of the row the new link wrote.
    assert link_history(dependent) == [
        (None, f'blocks:{blocker}', 'tester'),
        (f'blocks:{blocker}', None, 'pat'),
    ]
    assert link_history(blocker) == []

    deleted = events(store.RECORD_DELETED_EVENT_TYPE)
    assert len(deleted) == deleted_before + 1
    assert deleted[-1] == {'recordClass': 'work_item_link', 'id': created['id'], 'workItemId': str(blocker),
                           'deletedBy': 'pat', 'toWorkItemId': str(dependent)}

    assert {i: WorkItem.objects.get(id=i).status for i in (blocker, dependent)} == statuses


def test_req07_a_second_removal_is_refused_with_the_validation_error_and_writes_nothing(clean_db):
    a, b = new_item(), new_item()
    created = store.create_link(a, b, 'relates_to', actor='tester')
    store.remove_link(created['id'], actor='pat', origin=write_gate.Origins.ADMIN_UI)
    before = counts()

    with pytest.raises(store.ValidationError):
        store.remove_link(created['id'], actor='pat', origin=write_gate.Origins.ADMIN_UI)

    assert counts() == before


@pytest.mark.parametrize('link_id', [uuid.uuid4(), str(uuid.uuid4()), 'not-a-uuid'])
def test_req07_a_link_that_does_not_exist_is_refused_with_the_validation_error(clean_db, link_id):
    before = counts()

    with pytest.raises(store.ValidationError):
        store.remove_link(link_id, actor='pat', origin=write_gate.Origins.ADMIN_UI)

    assert counts() == before


@pytest.mark.parametrize('origin', [write_gate.Origins.ADMIN_UI, write_gate.Origins.DIRECT])
def test_req07_every_write_gate_answer_but_record_is_refused(clean_db, no_tracker, origin):
    # ADMIN_UI is answered REFUSE in Jira mode and DIRECT is answered PUSH.
    # A removal tells no tracker, so PUSH refuses too.
    a, b = new_item(externalKey='UL-1'), new_item(externalKey='UL-2')
    created = store.create_link(a, b, 'blocks', actor='tester')
    project_config.set_mode(PROJECT, 'jira')
    before = counts()

    with pytest.raises(write_gate.WriteGateRejectedError):
        store.remove_link(created['id'], actor='pat', origin=origin)

    assert counts() == before
    assert WorkItemLink.objects.filter(id=created['id']).exists()


def test_req07_where_the_gate_answers_record_in_jira_mode_the_removal_is_made(clean_db, no_tracker):
    a, b = new_item(externalKey='UL-3'), new_item(externalKey='UL-4')
    created = store.create_link(a, b, 'blocks', actor='tester')
    project_config.set_mode(PROJECT, 'jira')

    store.remove_link(created['id'], actor='intake', origin=write_gate.Origins.JIRA_WEBHOOK)

    assert not WorkItemLink.objects.filter(id=created['id']).exists()


def test_req07_after_the_last_open_blockers_link_is_removed_the_item_may_become_ready(clean_db):
    first, second = new_item(), new_item()
    dependent = new_item()
    one = store.create_link(first, dependent, 'blocks', actor='tester')
    two = store.create_link(second, dependent, 'blocks', actor='tester')

    store.remove_link(one['id'], actor='pat', origin=write_gate.Origins.ADMIN_UI)
    with pytest.raises(store.DependencyGateError):
        store.transition_status(dependent, 'ready', actor='pat')

    store.remove_link(two['id'], actor='pat', origin=write_gate.Origins.ADMIN_UI)
    assert store.transition_status(dependent, 'ready', actor='pat').status == 'ready'

"""
Decision and Approval Types, the record (track T9).

REQ-02  migration 0028 gives the type `decision` to every `task` that a
        `records` link points to, with one history row each, and leaves
        `updated_at` and `decision_number` as they are; the command
        `type_decisions` runs the same rule and prints how many it changed;
        going back sets both types back to `task` and drops the table.
REQ-03  the table `work_item_approval`: its columns, its checks and its
        trigger, and the two writes of `workitems/approvals.py`.
"""

from __future__ import annotations

import io
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.db import DatabaseError, IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.db.models import ProtectedError
from django.test import Client

from tests.test_work_item_references_store import make_artifact
from workitems import approvals, assignment, store, write_gate
from workitems.models import WorkItem, WorkItemApproval, WorkItemHistory

PROJECT = 'test-project'
AGENT = 'backend-agent'
MIGRATION = '0028_decision_and_approval_types'
SHA256 = 'a' * 64
COMMIT = '0123456789abcdef0123456789abcdef01234567'
WORK_ITEMS = '/work-items/changes'


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def people(clean_db):
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    for username in ('alice', 'bob'):
        get_user_model().objects.create_user(username).groups.add(group)


def new_item(*, status='proposed', **fields) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'an item',
                            'status': status, **fields}, actor='tester')
    return item_id


def recorded(decision: str) -> str:
    """A record task that a `records` link runs from, to ``decision``."""
    task = new_item(assigneeAgentId=AGENT)
    store.create_link(task, decision, store.RECORDS_LINK_TYPE, actor='manager')
    return task


def new_approval(**overrides) -> WorkItem:
    values = dict(item_id=uuid.uuid4(), project=PROJECT, assignee='alice', title='Approve the brief',
                  artifact_id=make_artifact().id, document_path='strategy/brief.md', commit=COMMIT,
                  sha256=SHA256, allows='Building the tracks T1 to T9', does_not_allow='Changing the PRD',
                  actor='pm-agent', origin=write_gate.Origins.DIRECT)
    values.update(overrides)
    with transaction.atomic():
        return approvals.create(**values)


def give_answer(item_id, outcome, *, actor='alice', sentence=None) -> WorkItem:
    with transaction.atomic():
        row = WorkItemApproval.objects.select_for_update().get(pk=item_id)
        return approvals.answer(row, outcome, actor=actor, origin=write_gate.Origins.DIRECT, sentence=sentence)


def row_values(item_id) -> dict:
    return WorkItemApproval.objects.filter(pk=item_id).values().get()


def type_rows(item_id) -> list[tuple]:
    return list(WorkItemHistory.objects.filter(work_item_id=item_id, field='type')
                .order_by('occurred_at', 'id').values_list('old_value', 'new_value', 'actor'))


def kept(item_id) -> tuple:
    item = WorkItem.all_objects.get(pk=item_id)
    return item.updated_at, item.decision_number


def tables() -> set[str]:
    with connection.cursor() as cursor:
        return set(connection.introspection.table_names(cursor))


def changed_ids(cursor) -> set[str]:
    ids, after = set(), cursor
    while True:
        response = Client().get(WORK_ITEMS, {'limit': 50, **({'cursor': after} if after else {})})
        assert response.status_code == 200, response.content
        body = response.json()
        ids |= {record['id'] for record in body['workItems']}
        after = body['nextCursor']
        if not body['hasMore']:
            return ids, after


def type_decisions() -> str:
    out = io.StringIO()
    call_command('type_decisions', stdout=out)
    return out.getvalue().strip()


def migrate_to_0027():
    executor = MigrationExecutor(connection)
    migration = executor.loader.get_migration('workitems', MIGRATION)
    assert ('workitems', '0027_thread_step_limited') in migration.dependencies
    executor.migrate([('workitems', '0027_thread_step_limited')])


def migrate_to_leaf():
    executor = MigrationExecutor(connection)
    executor.migrate(executor.loader.graph.leaf_nodes('workitems'))


# ---------------------------------------------------------------------------
# REQ-02 — earlier decisions get the type
# ---------------------------------------------------------------------------

def test_req02_the_migration_types_every_records_target_that_is_a_task_and_nothing_else(people):
    open_decision = new_item(status='ready', assigneeUser='alice')
    closed_decision = new_item(status='done', assigneeUser='alice')
    deleted_decision = new_item(status='ready', assigneeUser='bob')
    unassigned_decision = new_item(status='ready')
    decisions = [open_decision, closed_decision, deleted_decision, unassigned_decision]
    record_tasks = [recorded(decision) for decision in decisions]
    plain_task = new_item(status='ready')
    store.mark_work_item_deleted(deleted_decision, actor='admin')

    try:
        migrate_to_0027()
        assert 'work_item_approval' not in tables()
        # Going back set the four decisions to `task`: the state of 0027.
        assert set(WorkItem._base_manager.filter(id__in=decisions).values_list('type', flat=True)) == {'task'}
        before = {item: kept(item) for item in [*decisions, *record_tasks, plain_task]}
        history_before = {item: type_rows(item) for item in [*decisions, *record_tasks, plain_task]}
        _, cursor = changed_ids(None)
    finally:
        migrate_to_leaf()
    assert 'work_item_approval' in tables()

    for decision in decisions:
        assert WorkItem.all_objects.get(pk=decision).type == 'decision'
        assert type_rows(decision) == [*history_before[decision], ('task', 'decision', 'system')]
    for other in [*record_tasks, plain_task]:
        assert WorkItem.all_objects.get(pk=other).type == 'task'
        assert type_rows(other) == history_before[other]
    assert {item: kept(item) for item in before} == before
    assert all(before[decision][1] is not None for decision in decisions)

    # The trigger of migration 0010 renewed `change_xid`, so the enumeration
    # returns the changed items again and leaves the others out.
    changed, _ = changed_ids(cursor)
    assert {open_decision, closed_decision, unassigned_decision} <= changed
    assert plain_task not in changed

    # A second run of the rule changes nothing and writes no row.
    rows = WorkItemHistory.objects.count()
    assert type_decisions() == '0'
    assert WorkItemHistory.objects.count() == rows


def test_req02_the_command_types_an_earlier_decision_once_and_keeps_updated_at(people):
    decision = new_item(status='ready', assigneeUser='alice')
    recorded(decision)
    # A decision written before the release: a `task`, with no type row.
    WorkItem.objects.filter(pk=decision).update(type='task')
    rows_before = type_rows(decision)
    updated_at = WorkItem.objects.get(pk=decision).updated_at

    assert type_decisions() == '1'
    item = WorkItem.objects.get(pk=decision)
    assert (item.type, item.updated_at) == ('decision', updated_at)
    assert type_rows(decision) == [*rows_before, ('task', 'decision', 'system')]

    assert type_decisions() == '0'
    assert type_rows(decision) == [*rows_before, ('task', 'decision', 'system')]


def test_req02_the_command_leaves_another_type_at_a_records_link_as_it_is(people):
    story = str(uuid.uuid4())
    store.create_work_item({'id': story, 'project': PROJECT, 'type': 'story', 'displayName': 'a story'},
                           actor='tester')
    recorded(story)
    assert type_decisions() == '0'
    assert WorkItem.objects.get(pk=story).type == 'story'


def test_req02_going_back_sets_both_types_to_task_and_drops_the_table(people):
    decision = new_item(status='ready', assigneeUser='alice')
    recorded(decision)
    approval = new_approval()
    history = WorkItemHistory.objects.count()

    try:
        migrate_to_0027()
        assert 'work_item_approval' not in tables()
        types = dict(WorkItem._base_manager.filter(id__in=[decision, approval.id]).values_list('id', 'type'))
        assert set(types.values()) == {'task'}
        assert WorkItemHistory.objects.count() == history, 'the history rows stay'
        with connection.cursor() as cursor:
            cursor.execute("SELECT count(*) FROM pg_proc WHERE proname = 'reject_work_item_approval_mutation'")
            assert cursor.fetchone()[0] == 0
    finally:
        migrate_to_leaf()
    assert 'work_item_approval' in tables()
    # Forward again, the decision is typed by its link; the former approval,
    # which no link points to, stays a task.
    assert WorkItem.objects.get(pk=decision).type == 'decision'
    assert WorkItem.objects.get(pk=approval.id).type == 'task'


# ---------------------------------------------------------------------------
# REQ-03 — the record of an approval and its two writes
# ---------------------------------------------------------------------------

def test_req03_create_writes_the_item_and_the_record(people):
    artifact = make_artifact()
    item_id = uuid.uuid4()
    item = new_approval(item_id=item_id, artifact_id=artifact.id)

    stored = WorkItem.objects.get(pk=item_id)
    assert (stored.type, stored.status, stored.display_name, stored.assignee_user.username,
            stored.assignee_agent_id, stored.parent_id) == ('approval', 'ready', 'Approve the brief', 'alice',
                                                            None, None)
    assert stored.description == ('Document: strategy/brief.md\n'
                                  f'Version: {COMMIT}\n'
                                  'Allows: Building the tracks T1 to T9\n'
                                  'Does not allow: Changing the PRD')
    assert str(item.id) == str(item_id)

    row = stored.approval_record
    assert (row.artifact_id, row.document_path, row.commit, row.sha256, row.allows, row.does_not_allow,
            row.requested_by) == (artifact.id, 'strategy/brief.md', COMMIT, SHA256,
                                  'Building the tracks T1 to T9', 'Changing the PRD', 'pm-agent')
    assert row.requested_at is not None
    assert (row.outcome, row.answered_by, row.answered_at, row.sentence) == (None, None, None, None)


def test_req03_create_is_part_of_the_callers_transaction(people):
    item_id = uuid.uuid4()
    with pytest.raises(RuntimeError):
        with transaction.atomic():
            approvals.create(item_id=item_id, project=PROJECT, assignee='alice', title='Approve it',
                             artifact_id=make_artifact().id, document_path='a.md', commit=COMMIT, sha256=SHA256,
                             allows='this', does_not_allow='that', actor='pm-agent',
                             origin=write_gate.Origins.DIRECT)
            raise RuntimeError('the caller fails after the write')
    assert not WorkItem.all_objects.filter(pk=item_id).exists()
    assert not WorkItemApproval.objects.filter(pk=item_id).exists()


@pytest.mark.parametrize('field', ['allows', 'does_not_allow'])
@pytest.mark.parametrize('blank', ['', ' \n\t'])
def test_req03_a_blank_allows_or_does_not_allow_is_refused_and_writes_nothing(people, field, blank):
    item_id = uuid.uuid4()
    with pytest.raises(IntegrityError, match=f'ck_work_item_approval_{field}'):
        new_approval(item_id=item_id, **{field: blank})
    assert not WorkItem.all_objects.filter(pk=item_id).exists()


def test_req03_approving_records_the_answer_and_completes_the_item(people):
    item = new_approval()
    result = give_answer(item.id, 'approved', actor='bob')
    assert result.status == 'done'
    row = row_values(item.id)
    assert (row['outcome'], row['answered_by'], row['sentence']) == ('approved', 'bob', None)
    assert row['answered_at'] is not None


def test_req03_sending_back_records_the_sentence_and_cancels_the_item(people):
    item = new_approval()
    result = give_answer(item.id, 'sent-back', sentence='The scope of T3 is missing.')
    assert result.status == 'cancelled'
    row = row_values(item.id)
    assert (row['outcome'], row['answered_by'], row['sentence']) == ('sent-back', 'alice',
                                                                     'The scope of T3 is missing.')


@pytest.mark.parametrize('outcome,sentence,constraint', [
    ('sent-back', None, 'ck_work_item_approval_sentence'),
    ('approved', 'a sentence', 'ck_work_item_approval_sentence'),
    ('maybe', None, 'ck_work_item_approval_outcome'),
])
def test_req03_the_database_refuses_an_unsound_answer(people, outcome, sentence, constraint):
    item = new_approval()
    before = row_values(item.id)
    with pytest.raises(IntegrityError, match=constraint):
        give_answer(item.id, outcome, sentence=sentence)
    assert row_values(item.id) == before
    assert WorkItem.objects.get(pk=item.id).status == 'ready'


@pytest.mark.parametrize('assignment_sql', [
    "outcome = 'approved'",
    "outcome = 'approved', answered_by = 'alice'",
    "answered_by = 'alice', answered_at = now()",
    "sentence = 'a sentence'",
])
def test_req03_the_answer_columns_are_all_null_or_all_set(people, assignment_sql):
    item = new_approval()
    with pytest.raises(IntegrityError, match='ck_work_item_approval_'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(f'UPDATE work_item_approval SET {assignment_sql} WHERE work_item_id = %s', [item.id])


@pytest.mark.parametrize('column,value', [
    ('sha256', 'b' * 64), ('commit', 'another'), ('document_path', 'other.md'), ('allows', 'more'),
    ('does_not_allow', 'less'), ('requested_by', 'someone'), ('requested_at', '2020-01-01T00:00:00Z'),
])
def test_req03_sql_cannot_change_a_column_of_the_request(people, column, value):
    item = new_approval()
    before = row_values(item.id)
    with pytest.raises(DatabaseError, match='only the answer of an approval can be written'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(f'UPDATE work_item_approval SET "{column}" = %s WHERE work_item_id = %s',
                           [value, item.id])
    assert row_values(item.id) == before


def test_req03_sql_cannot_change_the_artifact_of_the_request(people):
    item = new_approval()
    before = row_values(item.id)
    with pytest.raises(DatabaseError, match='only the answer of an approval can be written'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute('UPDATE work_item_approval SET artifact_id = %s WHERE work_item_id = %s',
                           [make_artifact().id, item.id])
    assert row_values(item.id) == before


def test_req03_a_second_answer_fails_in_the_database(people):
    item = new_approval()
    give_answer(item.id, 'approved')
    before = row_values(item.id)
    with pytest.raises(DatabaseError, match='an answered approval cannot be changed'):
        give_answer(item.id, 'sent-back', actor='bob', sentence='Too late.')
    with pytest.raises(DatabaseError, match='an answered approval cannot be changed'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute("UPDATE work_item_approval SET answered_by = 'bob' WHERE work_item_id = %s", [item.id])
    assert row_values(item.id) == before
    assert WorkItem.objects.get(pk=item.id).status == 'done'


@pytest.mark.parametrize('answered', [False, True], ids=['open', 'answered'])
def test_req03_a_delete_fails_in_the_database(people, answered):
    item = new_approval()
    if answered:
        give_answer(item.id, 'sent-back', sentence='No.')
    before = row_values(item.id)
    with pytest.raises(DatabaseError, match='work_item_approval is append-only: DELETE'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute('DELETE FROM work_item_approval WHERE work_item_id = %s', [item.id])
    with pytest.raises(DatabaseError, match='work_item_approval is append-only: DELETE'):
        with transaction.atomic():
            WorkItemApproval.objects.get(pk=item.id).delete()
    assert row_values(item.id) == before


def test_req03_the_item_and_the_document_of_a_record_cannot_be_deleted(people):
    item = new_approval()
    row = WorkItemApproval.objects.get(pk=item.id)
    with pytest.raises(ProtectedError):
        WorkItem.all_objects.get(pk=item.id).delete()
    with pytest.raises(ProtectedError):
        row.artifact.delete()
    assert WorkItemApproval.objects.filter(pk=item.id).exists()


def test_req03_an_edit_of_the_description_changes_nothing_in_the_record(people):
    item = new_approval()
    before = row_values(item.id)
    WorkItem.objects.filter(pk=item.id).update(description='Document: elsewhere.md\nAllows: everything')
    assert row_values(item.id) == before


def test_req03_the_model_and_the_migration_agree(db):
    # `makemigrations --check` exits non-zero when the model has a change
    # that no migration records.
    out = io.StringIO()
    call_command('makemigrations', 'workitems', '--check', '--dry-run', stdout=out, stderr=out)

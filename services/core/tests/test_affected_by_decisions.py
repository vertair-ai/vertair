"""
Decision Affects REQ-08, Core's half: ``GET /work-items/<uuid>?full=true``
carries ``affectedByDecisions``, the answered, closed decisions that block or
relate to the item, through Core's real HTTP routes over rows that Core's own
store functions wrote.

Memory's read of changed work items, which shares the full serializer, is
checked in ``test_corpus_enumeration``.
"""

from __future__ import annotations

import ast
import uuid
from pathlib import Path

import pytest
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from library.decision_affects import affected_by_decisions, block_of
from tests.test_library_app_support import lib  # noqa: F401 (fixture)
from tests.test_library_decisions import describe, re_present, read_decision, record_answer
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, set_status
from workitems import project_config, store, write_gate
from workitems.models import WorkItem

KEYS = {'id', 'decisionNumber', 'question', 'block', 'link', 'answer', 'recordId'}
BLOCK = '### Decision 1: Which store?\n| # | What happens |\n|---|---|\n| 1 | Keep it |\n| 2 | Replace it |'


def full_read(item_id: str) -> dict:
    response = Client().get(f'/work-items/{item_id}', {'full': 'true'})
    assert response.status_code == 200, response.content
    return response.json()


def affected(item_id: str) -> list[dict]:
    return full_read(item_id)['affectedByDecisions']


def closed_decision(item_id: str | None, *, link='blocks', answer='2. fits the budget', close='done',
                    description=None, origin=None) -> str:
    """A decision that affects ``item_id``, answered by its assignee and then
    closed, as the close leaves it. With ``origin``, the close has that
    origin; decision-status.md REQ-05 lets only ``ADMIN_UI`` close an
    unanswered decision."""
    decision, _ = new_decision()
    describe(decision, description or f'Question key: {uuid.uuid4()}\n{BLOCK}')
    if item_id is not None:
        store.create_link(decision, item_id, link, actor='tester')
    if answer is not None:
        store.append_comment(decision, 'alice', answer)
    if close is not None and origin is not None:
        store.transition_status(decision, close, actor='tester', origin=origin)
    elif close is not None:
        set_status(decision, close)
    return decision


@pytest.fixture
def alice(lib):
    return person()


# ------------------------------------------------------------- what it holds

def test_req08_the_full_read_carries_the_decisions_question_block_link_and_answer(alice):
    item = new_item()
    decision = closed_decision(item)

    [entry] = affected(item)

    decision_body = read_decision(alice, decision)
    assert set(entry) == KEYS
    assert entry['id'] == decision
    assert entry['decisionNumber'] == decision_body['decisionNumber'] is not None
    assert entry['question'] == WorkItem.objects.get(pk=decision).display_name
    assert entry['block'] == BLOCK
    assert entry['link'] == 'blocks'
    assert entry['answer'] == decision_body['answer']
    assert set(entry['answer']) == {'body', 'author', 'createdAt', 'relayedBy'}
    assert (entry['answer']['body'], entry['answer']['author'], entry['answer']['relayedBy']) == (
        '2. fits the budget', 'alice', None)
    assert entry['recordId'] is None


def test_req08_the_answer_is_the_same_before_and_after_the_record_exists(alice):
    item = new_item()
    decision = closed_decision(item)
    before = affected(item)

    record = record_answer(decision, chosen=1, reason='a different reason in the record')
    [after] = affected(item)

    assert after['recordId'] == record
    assert {**after, 'recordId': None} == before[0]
    assert after['answer']['body'] == '2. fits the budget', 'the answer is the comment, not the record'


def test_req08_an_own_answer_shows_whole(alice):
    item = new_item()
    closed_decision(item, answer='Own answer: two containers at most, and 3 is too many')
    assert affected(item)[0]['answer']['body'] == 'Own answer: two containers at most, and 3 is too many'


def test_req08_a_relates_to_link_counts_and_is_named(alice):
    item = new_item()
    closed_decision(item, link='relates-to')
    assert [entry['link'] for entry in affected(item)] == ['relates-to']


def test_req08_a_decision_with_both_links_counts_once_by_its_oldest_link(alice):
    item = new_item()
    decision = closed_decision(item, link='relates-to')
    store.create_link(decision, item, 'blocks', actor='tester')
    assert [(entry['id'], entry['link']) for entry in affected(item)] == [(decision, 'relates-to')]


def test_req08_the_oldest_decision_comes_first(alice):
    item = new_item()
    first = closed_decision(item)
    second = closed_decision(item, link='relates-to')
    third = closed_decision(item)
    assert [entry['id'] for entry in affected(item)] == [first, second, third]


def test_req08_a_comment_after_the_close_changes_nothing(alice):
    item = new_item()
    decision = closed_decision(item)
    before = affected(item)
    store.append_comment(decision, 'alice', '1. on second thought')
    store.append_comment(decision, 'bob', '3')
    assert affected(item) == before


def test_req08_a_relayed_answer_names_who_relayed_it(alice):
    item = new_item()
    decision, _ = new_decision()
    store.create_link(decision, item, 'blocks', actor='tester')
    store.append_comment(decision, 'alice', '1', relayed_by='carol')
    set_status(decision, 'done')
    assert affected(item)[0]['answer']['relayedBy'] == 'carol'


# ------------------------------------------------------------- the block

@pytest.mark.parametrize('description, block', [
    ('Question key: {key}\n' + BLOCK, BLOCK),
    ('Question key: {key}\r\n' + BLOCK, BLOCK),
    ('Question key: {key}\nRe-presents: {other}\n' + BLOCK, BLOCK),
    ('question key: {key}\nre-presents: {other}  \r\n' + BLOCK, BLOCK),
    ('Question key: {key}', ''),
    # Only the leading lines are markers.
    (BLOCK + '\nQuestion key: {key}', BLOCK + '\nQuestion key: {key}'),
    ('Re-presents: {other}\n' + BLOCK, 'Re-presents: {other}\n' + BLOCK),
    ('Question key: {key}\n\nRe-presents: {other}\n' + BLOCK, '\nRe-presents: {other}\n' + BLOCK),
    ('No markers at all.', 'No markers at all.'),
])
def test_req08_the_block_is_the_description_without_its_leading_marker_lines(description, block):
    names = {'key': uuid.uuid4(), 'other': uuid.uuid4()}
    assert block_of(description.format(**names)) == block.format(**names)


def test_req08_a_block_holding_a_code_fence_comes_whole(alice):
    item = new_item()
    fenced = BLOCK + '\n```\nnot the end\n```\nafter the fence'
    closed_decision(item, description=f'Question key: {uuid.uuid4()}\n{fenced}')
    assert affected(item)[0]['block'] == fenced


def test_req08_a_re_presenting_decision_shows_its_block_without_both_marker_lines(alice):
    item = new_item()
    earlier = closed_decision(None)
    later = closed_decision(item, description=f'Question key: {uuid.uuid4()}\nRe-presents: {earlier}\n{BLOCK}')
    assert [(entry['id'], entry['block']) for entry in affected(item)] == [(later, BLOCK)]


# ------------------------------------------------------------- what is left out

def test_req08_open_cancelled_unanswered_and_re_presented_decisions_are_absent(alice):
    item = new_item()
    closed_decision(item, close=None)  # answered, still open
    closed_decision(item, close='cancelled')
    closed_decision(item, answer=None, origin=write_gate.Origins.ADMIN_UI)  # closed with no answer
    earlier = closed_decision(item)
    re_present(earlier)
    assert affected(item) == []


def test_req08_only_the_stored_status_done_counts(alice):
    project_config.declare_custom_status(PROJECT, 'settled', 'done')
    item = new_item()
    settled = closed_decision(item, close=None)
    WorkItem.objects.filter(id=settled).update(status='settled')
    assert affected(item) == []


def test_req08_a_comment_by_someone_else_is_no_answer(alice):
    item = new_item()
    decision = closed_decision(item, answer=None, close=None)
    store.append_comment(decision, 'bob', '1')
    store.transition_status(decision, 'done', actor='tester', origin=write_gate.Origins.ADMIN_UI)
    assert affected(item) == []


def test_req08_a_deleted_decision_and_one_whose_record_tasks_are_all_deleted_are_absent(alice):
    item = new_item()
    gone = closed_decision(item)
    orphaned = closed_decision(item)
    kept = closed_decision(item)
    store.mark_work_item_deleted(gone, actor='tester')
    for task in WorkItem.objects.filter(links_from__to_work_item_id=orphaned, links_from__link_type='records'):
        store.mark_work_item_deleted(task.id, actor='tester')
    assert [entry['id'] for entry in affected(item)] == [kept]


def test_req08_only_the_linked_item_gets_it_not_its_children_its_blocker_or_another_item(alice):
    item = new_item(type='story')
    child = new_item(parentId=item)
    other = new_item()
    decision = closed_decision(item)
    store.create_link(other, decision, 'blocks', actor='tester')  # a link to the decision, not from it
    assert [entry['id'] for entry in affected(item)] == [decision]
    assert affected(child) == []
    assert affected(other) == []


def test_req08_a_task_with_no_user_assignee_is_no_decision(alice):
    item = new_item()
    task, _ = new_decision(assignee=None, status='done')
    store.create_link(task, item, 'blocks', actor='tester')
    assert affected(item) == []


def test_req08_an_item_with_no_decision_carries_an_empty_array(alice):
    assert affected(new_item()) == []


# ------------------------------------------------------------- queries

def test_req08_an_item_that_no_decision_affects_costs_one_query(alice):
    item = new_item()
    open_one, _ = new_decision()
    store.create_link(open_one, item, 'blocks', actor='tester')
    with CaptureQueriesContext(connection) as captured:
        assert affected_by_decisions(item) == []
    assert len(captured) == 1


def test_req08_the_read_takes_as_many_queries_for_five_decisions_as_for_one(alice):
    item = new_item()

    def queries():
        with CaptureQueriesContext(connection) as captured:
            entries = affected(item)
        return len(entries), len(captured)

    def seed(count):
        for _ in range(count):
            decision = closed_decision(item)
            record_answer(decision)
            closed_decision(item, link='relates-to')

    seed(1)
    few, expected = queries()
    seed(4)
    many, actual = queries()
    assert (few, many) == (2, 10)
    assert actual == expected


# ------------------------------------------------------------- where the key lives

def test_req08_the_plain_read_has_no_such_key(alice):
    item = new_item()
    closed_decision(item)
    response = Client().get(f'/work-items/{item}')
    assert response.status_code == 200
    assert 'affectedByDecisions' not in response.json()


def test_req08_the_full_serializer_does_not_add_the_key(alice):
    from workitems import readstore
    from workitems.serializers import serialize_work_item_full
    item = new_item()
    closed_decision(item)
    assert 'affectedByDecisions' not in serialize_work_item_full(readstore.get_work_item_full(item))


def test_req08_no_workitems_module_imports_the_decision_modules_when_it_loads():
    """``library.decisions`` and ``library.decision_affects`` import
    ``workitems``, so ``workitems`` imports them only inside a function. A
    management command loads only when it runs, after every app, so it may
    import them at its head."""
    root = Path(__file__).resolve().parents[1] / 'workitems'
    offenders = []
    for path in root.rglob('*.py'):
        if path.is_relative_to(root / 'management' / 'commands'):
            continue
        for node in ast.parse(path.read_text()).body:
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [f'{node.module}.{alias.name}' for alias in node.names] + [node.module or '']
            else:
                continue
            if any(name.startswith('library.decision') for name in names):
                offenders.append(str(path.relative_to(root)))
    assert offenders == []

"""
Build Cost Telemetry REQ-03: the token totals of an item and of a story, in
``tokens`` of the single read (``GET /api/work-items/<id>``), computed when
the item is read (``workitems.token_totals``).

``tokens`` is ``{sessions: [{session, ...total}], item: total, story: total
or null}``, and a total is ``{input, output, cacheWrite, cacheRead,
unknownSteps}``. Only an ended step counts. A step with null counts adds one
unknown step and nothing else. A step whose counts are not complete adds its
counts and one unknown step. The item's total takes its thread's child
threads at any depth, and the story's total takes every item below the story.

The steps are written as the runtime's end of a step leaves them: an ended
row with its ``tokens``, inserted whole, which the trigger
``thread_step_end_final`` allows. The list read (``GET /api/work-items``)
does not change, and its answer is compared byte for byte with a fixture
written from the list's code before this change.
"""

from __future__ import annotations

import datetime
import uuid

from django.db import connection
from django.test.utils import CaptureQueriesContext

from tests.test_library_work_item import lib, new_item, person, read_item
from workitems import store, token_totals
from workitems.models import RuntimeThread, ThreadStep, WorkItem

__all__ = ['lib']

PROJECT = 'test-project'
START = datetime.datetime(2026, 12, 1, 10, 0, tzinfo=datetime.timezone.utc)
ZERO = {'input': 0, 'output': 0, 'cacheWrite': 0, 'cacheRead': 0, 'unknownSteps': 0}


def counts(input=0, output=0, cacheWrite=0, cacheRead=0, complete=True) -> dict:
    return {'input': input, 'output': output, 'cacheWrite': cacheWrite, 'cacheRead': cacheRead,
            'complete': complete}


def total(input=0, output=0, cacheWrite=0, cacheRead=0, unknownSteps=0) -> dict:
    return {'input': input, 'output': output, 'cacheWrite': cacheWrite, 'cacheRead': cacheRead,
            'unknownSteps': unknownSteps}


class Clock:
    """Each step ends one second after the one before, so the order of the
    steps, and of the sessions, is the order in which a test writes them."""

    def __init__(self):
        self.seconds = 0

    def next(self) -> datetime.datetime:
        self.seconds += 1
        return START + datetime.timedelta(seconds=self.seconds)


CLOCK = Clock()


def thread_of(item_id: str) -> RuntimeThread:
    """The item's own thread, as the runtime's first step creates it."""
    return RuntimeThread.objects.get_or_create(
        id=str(item_id), defaults={'project': PROJECT, 'work_item_id': item_id})[0]


def child_of(parent: RuntimeThread, relationship: str = 'reviewer') -> RuntimeThread:
    return RuntimeThread.objects.create(id=str(uuid.uuid4()), project=parent.project, parent=parent,
                                        relationship=relationship, initial_arguments={})


def step(thread: RuntimeThread, tokens, *, session='s-1', ended=True) -> ThreadStep:
    """One step of the thread, ended with ``tokens`` unless ``ended`` is
    false, in which case it is still running and has no counts."""
    seq = ThreadStep.objects.filter(thread=thread).count() + 1
    if not ended:
        return ThreadStep.objects.create(thread=thread, seq=seq, session=session)
    return ThreadStep.objects.create(thread=thread, seq=seq, session=session, ended_at=CLOCK.next(),
                                     outcome='completed', stop='end_turn', tokens=tokens)


def tokens_of(client, item_id: str) -> dict:
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    return response.json()['tokens']


def story_with_subtasks(n: int) -> tuple[str, list[str]]:
    story = new_item(type='story')
    return story, [new_item(type='subtask', parentId=story) for _ in range(n)]


# ---------------------------------------------------------------------------
# 3.1 Exact sums for two subtasks and their story
# ---------------------------------------------------------------------------

def test_3_1_two_subtasks_and_their_story_give_exact_sums(lib):
    alice = person()
    story, (first, second) = story_with_subtasks(2)
    step(thread_of(first), counts(1200, 345, 6789, 10))
    step(thread_of(first), counts(800, 55, 11, 90))
    step(thread_of(second), counts(3, 4, 5, 6))
    step(thread_of(story), counts(1000, 100, 10, 1))

    assert tokens_of(alice, first) == {
        'sessions': [{'session': 's-1', **total(2000, 400, 6800, 100)}],
        'item': total(2000, 400, 6800, 100), 'story': None}
    assert tokens_of(alice, second)['item'] == total(3, 4, 5, 6)
    story_tokens = tokens_of(alice, story)
    assert story_tokens['item'] == total(1000, 100, 10, 1)
    assert story_tokens['story'] == total(3003, 504, 6815, 107)
    assert token_totals.story_total(WorkItem.objects.get(id=story)) == story_tokens['story']


def test_the_story_takes_every_item_below_it_at_any_depth_and_no_deleted_item(lib):
    alice = person()
    story, (subtask, gone) = story_with_subtasks(2)
    below = new_item(type='task', parentId=subtask)
    step(thread_of(subtask), counts(1, 1, 1, 1))
    step(thread_of(below), counts(10, 10, 10, 10))
    step(thread_of(gone), counts(100, 100, 100, 100))
    store.mark_work_item_deleted(gone, actor='tester')

    assert tokens_of(alice, story)['story'] == total(11, 11, 11, 11)
    assert tokens_of(alice, subtask)['item'] == total(1, 1, 1, 1)


# ---------------------------------------------------------------------------
# 3.2 One unknown step, and one that is not complete
# ---------------------------------------------------------------------------

def test_3_2_an_unknown_step_and_one_that_is_not_complete_are_both_counted_as_unknown(lib):
    alice = person()
    story, (subtask,) = story_with_subtasks(1)
    thread = thread_of(subtask)
    step(thread, counts(100, 20, 3, 4))
    step(thread, None)
    step(thread, counts(5, 6, 7, 8, complete=False))

    expected = total(105, 26, 10, 12, unknownSteps=2)
    item = tokens_of(alice, subtask)
    assert item['item'] == expected
    assert item['sessions'] == [{'session': 's-1', **expected}]
    assert tokens_of(alice, story)['story'] == expected


# ---------------------------------------------------------------------------
# 3.3 A child thread of a child thread is counted
# ---------------------------------------------------------------------------

def test_3_3_a_child_thread_of_a_child_thread_is_counted(lib):
    alice = person()
    story, (subtask,) = story_with_subtasks(1)
    own = thread_of(subtask)
    child = child_of(own)
    grandchild = child_of(child, 'helper')
    step(own, counts(1, 2, 3, 4))
    step(child, counts(10, 20, 30, 40), session='s-child')
    step(grandchild, counts(100, 200, 300, 400), session='s-grandchild')

    item = tokens_of(alice, subtask)
    assert item['item'] == total(111, 222, 333, 444)
    assert [s['session'] for s in item['sessions']] == ['s-1', 's-child', 's-grandchild']
    assert item['sessions'][2] == {'session': 's-grandchild', **total(100, 200, 300, 400)}
    assert tokens_of(alice, story)['story'] == total(111, 222, 333, 444)


# ---------------------------------------------------------------------------
# 3.4 Two sessions add up to the item
# ---------------------------------------------------------------------------

def test_3_4_two_sessions_add_up_to_the_item_in_the_order_of_their_first_step(lib):
    alice = person()
    task = new_item()
    thread = thread_of(task)
    step(thread, counts(10, 1, 0, 5), session='later-named')
    step(thread, counts(20, 2, 0, 6), session='a-session')
    step(thread, None, session='later-named')
    step(thread, counts(30, 3, 1, 7), session='a-session')

    tokens = tokens_of(alice, task)
    assert tokens['sessions'] == [
        {'session': 'later-named', **total(10, 1, 0, 5, unknownSteps=1)},
        {'session': 'a-session', **total(50, 5, 1, 13)},
    ]
    sessions = tokens['sessions']
    assert tokens['item'] == {name: sum(s[name] for s in sessions) for name in ZERO}
    assert tokens['story'] is None


def test_3_4_sessions_are_in_the_order_of_their_first_step_and_not_of_its_end(lib):
    alice = person()
    task = new_item()
    own = thread_of(task)
    child = child_of(own)
    at = lambda minutes: START + datetime.timedelta(minutes=minutes)
    ThreadStep.objects.create(thread=own, seq=1, session='own-session', started_at=at(0), ended_at=at(10),
                              outcome='completed', stop='end_turn', tokens=counts(1, 1, 0, 0))
    ThreadStep.objects.create(thread=child, seq=1, session='child-session', started_at=at(2), ended_at=at(5),
                              outcome='completed', stop='end_turn', tokens=counts(2, 2, 0, 0))

    tokens = tokens_of(alice, task)
    assert tokens['sessions'] == [
        {'session': 'own-session', **total(1, 1, 0, 0)},
        {'session': 'child-session', **total(2, 2, 0, 0)},
    ]
    assert tokens['item'] == total(3, 3, 0, 0)


def test_a_step_with_no_session_counts_in_the_item_only(lib):
    alice = person()
    task = new_item()
    step(thread_of(task), counts(7, 7, 7, 7), session=None)
    assert tokens_of(alice, task) == {'sessions': [], 'item': total(7, 7, 7, 7), 'story': None}


# ---------------------------------------------------------------------------
# 3.5 No step gives zeros. A running step changes nothing
# ---------------------------------------------------------------------------

def test_3_5_no_step_gives_zeros(lib):
    alice = person()
    story, (subtask,) = story_with_subtasks(1)
    assert tokens_of(alice, subtask) == {'sessions': [], 'item': ZERO, 'story': None}
    assert tokens_of(alice, story) == {'sessions': [], 'item': ZERO, 'story': ZERO}
    thread_of(subtask)
    assert tokens_of(alice, subtask) == {'sessions': [], 'item': ZERO, 'story': None}


def test_3_5_a_running_step_changes_nothing(lib):
    alice = person()
    story, (subtask,) = story_with_subtasks(1)
    thread = thread_of(subtask)
    step(thread, counts(9, 8, 7, 6))
    before = (tokens_of(alice, subtask), tokens_of(alice, story))
    step(thread, None, ended=False)
    step(child_of(thread), None, session='s-2', ended=False)
    assert (tokens_of(alice, subtask), tokens_of(alice, story)) == before
    assert before[0]['item'] == total(9, 8, 7, 6)


# ---------------------------------------------------------------------------
# The reads: one query for each level, and only the steps' five columns
# ---------------------------------------------------------------------------

def queries_for(n: int) -> list[str]:
    story, subtasks = story_with_subtasks(n)
    for subtask in subtasks:
        thread = thread_of(subtask)
        step(thread, counts(1, 1, 1, 1))
        step(child_of(thread), counts(2, 2, 2, 2))
    item = WorkItem.objects.get(id=story)
    with CaptureQueriesContext(connection) as captured:
        tokens = token_totals.item_tokens(item)
    assert tokens['story'] == total(3 * n, 3 * n, 3 * n, 3 * n)
    return [query['sql'] for query in captured.captured_queries]


def test_the_number_of_queries_is_the_same_for_2_and_for_20_subtasks(lib):
    two, twenty = queries_for(2), queries_for(20)
    assert len(two) == len(twenty)


def test_the_steps_are_read_without_their_messages_or_results(lib):
    [read] = [sql for sql in queries_for(2) if 'FROM "thread_step"' in sql]
    selected = read.split(' FROM ')[0]
    for column in ('thread_id', 'seq', 'session', 'ended_at', 'tokens'):
        assert f'"thread_step"."{column}"' in selected
    for column in ('messages', 'tool_calls', 'tool_results', 'context', 'detail'):
        assert f'"thread_step"."{column}"' not in selected


# ---------------------------------------------------------------------------
# 3.6 The list's answer is the same, byte for byte
# ---------------------------------------------------------------------------

LIST_PROJECT = 'bct-token-list'
LIST_STORY = '0b7c0e11-0000-4000-8000-000000000001'
LIST_SUBTASK = '0b7c0e11-0000-4000-8000-000000000002'

# The list's answer for the two items below, written from the list's code at
# origin/dev 7dcdb72, before this change: ``serialize_work_item``'s fields in
# their order, then ``feature``, ``prd`` and ``parked``, as ``JsonResponse``
# encodes them.
LIST_FIXTURE = (
    '[{"id": "0b7c0e11-0000-4000-8000-000000000001", "external_key": null, "type": "story", '
    '"display_name": "an item", "description": null, "status": "proposed", "assignee_agent_id": null, '
    '"assignee_user": null, "priority": 0, "writes_files": null, "writes_services": null, '
    '"parent_id": null, "project": "bct-token-list", "created_at": "2026-12-01T09:00:00+00:00", '
    '"updated_at": "2026-12-01T09:00:00+00:00", "feature": null, "prd": null, "parked": null}, '
    '{"id": "0b7c0e11-0000-4000-8000-000000000002", "external_key": null, "type": "subtask", '
    '"display_name": "an item", "description": null, "status": "proposed", "assignee_agent_id": null, '
    '"assignee_user": null, "priority": 0, "writes_files": null, "writes_services": null, '
    '"parent_id": "0b7c0e11-0000-4000-8000-000000000001", "project": "bct-token-list", '
    '"created_at": "2026-12-01T09:00:01+00:00", "updated_at": "2026-12-01T09:00:01+00:00", '
    '"feature": null, "prd": null, "parked": null}]'
).encode()


def list_item(item_id: str, type: str, created: datetime.datetime, **fields) -> None:
    store.create_work_item({'id': item_id, 'project': LIST_PROJECT, 'type': type, 'displayName': 'an item',
                            'status': 'proposed', **fields}, actor='tester')
    WorkItem.objects.filter(id=item_id).update(created_at=created, updated_at=created)


def test_3_6_the_lists_answer_is_the_same_byte_for_byte(lib):
    alice = person()
    list_item(LIST_STORY, 'story', START - datetime.timedelta(hours=1))
    list_item(LIST_SUBTASK, 'subtask', START - datetime.timedelta(hours=1) + datetime.timedelta(seconds=1),
              parentId=LIST_STORY)
    thread = thread_of(LIST_SUBTASK)
    step(thread, counts(1, 2, 3, 4))
    step(child_of(thread), None)

    response = alice.get(f'/api/work-items?project={LIST_PROJECT}')

    assert response.status_code == 200
    assert response.content == LIST_FIXTURE
    assert tokens_of(alice, LIST_SUBTASK)['item'] == total(1, 2, 3, 4, unknownSteps=1)


# ---------------------------------------------------------------------------
# Features View REQ-13: the sum of the story totals of many stories
# ---------------------------------------------------------------------------

def test_req13_the_sum_of_many_stories_is_the_sum_of_their_own_totals(lib):
    first, (a, b) = story_with_subtasks(2)
    second, (c,) = story_with_subtasks(1)
    step(thread_of(first), counts(1, 2, 3, 4))
    step(child_of(thread_of(a)), counts(10, 20, 30, 40))
    step(thread_of(b), None)
    step(thread_of(c), counts(100, 200, 300, 400, complete=False))
    step(thread_of(second), counts(1000, 1000, 1000, 1000))

    own = [token_totals.story_total(WorkItem.objects.get(id=item)) for item in (first, second)]
    expected = {name: own[0][name] + own[1][name] for name in ZERO}
    assert token_totals.stories_total([first, second]) == expected == total(1111, 1222, 1333, 1444, 2)


def test_req13_a_step_counts_once_when_one_story_stands_below_another(lib):
    upper, (subtask,) = story_with_subtasks(1)
    lower = new_item(type='story')
    # The parent is set directly: the test is of the sum, not of the write.
    WorkItem.objects.filter(id=lower).update(parent_id=upper)
    below = new_item(type='task', parentId=lower)
    step(thread_of(upper), counts(1, 1, 1, 1))
    step(thread_of(subtask), counts(2, 2, 2, 2))
    step(thread_of(lower), counts(10, 10, 10, 10))
    step(thread_of(below), counts(100, 100, 100, 100))

    assert token_totals.stories_total([upper, lower]) == total(113, 113, 113, 113)
    assert token_totals.stories_total([lower, upper, upper]) == total(113, 113, 113, 113)


def test_req13_no_story_gives_zeros_without_a_query(lib):
    with CaptureQueriesContext(connection) as captured:
        assert token_totals.stories_total([]) == ZERO
    assert len(captured.captured_queries) == 0


def _stories_queries(n: int) -> int:
    stories = []
    for _ in range(n):
        story, (subtask,) = story_with_subtasks(1)
        thread = thread_of(subtask)
        step(thread, counts(1, 1, 1, 1))
        step(child_of(thread), counts(2, 2, 2, 2))
        stories.append(story)
    with CaptureQueriesContext(connection) as captured:
        assert token_totals.stories_total(stories) == total(3 * n, 3 * n, 3 * n, 3 * n)
    return len(captured.captured_queries)


def test_req13_the_number_of_queries_is_the_same_for_2_and_for_20_stories(lib):
    assert _stories_queries(2) == _stories_queries(20)

"""
Features View REQ-08 (the single read) and Core's part of REQ-13:
``GET /api/features/<key>`` through Core's real HTTP routes and session, on
the seeded library of ``test_features_list.py``.

The answer is the feature as the list gives it, and ``stateReason``,
``causes``, ``storyList``, ``tokens``, ``replaces`` and ``replacedBy``. The
set-up is that of ``test_features_list.py`` and ``test_features_marks.py``:
their ``library`` fixture, their ``story`` and ``subtask`` helpers, which set
a status directly, and the ``checks`` fixture, which gives the current check
of each story. The steps of ``tokens`` are written as
``test_token_totals.py`` writes them.
"""

from __future__ import annotations

import uuid
from datetime import timedelta

import pytest
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from artifacts.models import PRD_TYPE, Artifact, ArtifactSupersession
from library import features
from tests.test_features_list import _add_features, body, by_key, library, story  # noqa: F401 - library is a fixture
from tests.test_features_marks import NOW, check_with, checks, open_decision_on, park, subtask  # noqa: F401
from tests.test_library_app_support import csrf, lib, person  # noqa: F401 - lib is a fixture
from tests.test_token_totals import child_of, counts, step, thread_of, total
from workitems import store, token_totals
from workitems.models import WorkItem, WorkItemArtifact

URL = '/api/features'
EXTRA = {'stateReason', 'causes', 'storyList', 'tokens', 'replaces', 'replacedBy'}
ZERO = {'input': 0, 'output': 0, 'cacheWrite': 0, 'cacheRead': 0, 'unknownSteps': 0}


def read(key: str, client: Client | None = None):
    return (client or person(f'reader-{uuid.uuid4()}')).get(f'{URL}/{key}')


def one(key: str, client: Client | None = None) -> dict:
    response = read(key, client)
    assert response.status_code == 200, response.content
    return response.json()


def named(item_id: str, name: str, *, minutes: int = 0) -> str:
    """The item gets a name and a creation time, set directly."""
    WorkItem.objects.filter(id=item_id).update(display_name=name, created_at=NOW + timedelta(minutes=minutes))
    return item_id


def pull_request(item_id: str, url: str) -> None:
    WorkItemArtifact.objects.create(work_item_id=item_id, artifact_type='pull_request', reference=url)


def planned_key(library) -> str:
    return f'{library["ui"].id}:story-gate'


# ------------------------------------------------- the same feature as the list

def test_req08_each_kind_of_feature_is_the_one_of_the_list(library, checks):
    item = story(library['view'], 'in-progress')
    open_decision_on(item)
    story(library['lone'], 'done')
    client = person('alice')
    listed = by_key(body(client))
    kinds = [str(library['view'].id), str(library['lone'].id), str(library['recall'].id),
             planned_key(library), f'{library["ui"].id}:batch-merge']
    for key in kinds:
        answer = one(key, client)
        assert set(answer) == set(listed[key]) | EXTRA
        assert {name: answer[name] for name in listed[key]} == listed[key]
    assert listed[str(library['view'].id)]['needsAttention'] is True


def test_req08_a_replaced_feature_is_the_one_of_the_list(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['view'], actor='tester')
    client = person('alice')
    listed = by_key(body(client))[str(library['view'].id)]
    answer = one(str(library['view'].id), client)
    assert listed['replaced'] is True
    assert {name: answer[name] for name in listed} == listed


# ------------------------------------------------------------- stateReason

def test_req08_the_state_reason_is_the_sentence_of_req09(library):
    story(library['view'], 'done')
    story(library['view'], 'in-progress')
    story(library['view'], 'cancelled')
    assert one(str(library['view'].id))['stateReason'] == '1 of 2 stories are done.'
    assert one(str(library['lone'].id))['stateReason'] == 'It has no stories, and its document has no status.'
    assert one(planned_key(library))['stateReason'] == (
        "It is a row of its PRD's capability table. It has no specification yet.")


def test_req09_moving_the_last_open_story_to_done_makes_the_next_single_read_delivered(library):
    story(library['view'], 'done')
    last = story(library['view'], 'in-progress')
    assert one(str(library['view'].id))['state'] == 'in-progress'
    WorkItem.objects.filter(id=last).update(status='done')
    answer = one(str(library['view'].id))
    assert answer['state'] == 'delivered' and answer['stateReason'] == 'All 2 stories are done.'


# ------------------------------------------------------------------ causes

def test_req08_the_causes_are_those_of_feature_causes(library, checks):
    first = named(story(library['view'], 'in-progress'), 'first', minutes=1)
    second = named(story(library['view'], 'in-progress'), 'second', minutes=2)
    child = named(subtask(second, 'in-progress'), 'child', minutes=3)
    open_decision_on(first)
    park(child)
    checks[second] = check_with('fail')
    answer = one(str(library['view'].id))
    assert answer['causes'] == [
        {'kind': 'open-decision', 'item': {'id': first, 'name': 'first'}},
        {'kind': 'failed-check', 'item': {'id': second, 'name': 'second'}},
        {'kind': 'blocked', 'item': {'id': child, 'name': 'child'}},
    ]
    view = library['view']
    assert answer['causes'] == features.feature_causes(features.counted_stories([view.id]))[view.id]


def test_req08_a_feature_without_a_cause_and_a_planned_row_have_no_causes(library, checks):
    story(library['view'], 'in-progress')
    assert one(str(library['view'].id))['causes'] == []
    assert one(planned_key(library))['causes'] == []


# --------------------------------------------------------------- storyList

def test_req08_the_story_list_holds_cancelled_stories_by_creation_time_and_no_deleted_one(library, checks):
    later = named(story(library['view'], 'cancelled'), 'later', minutes=2)
    earlier = named(story(library['view'], 'in-progress'), 'earlier', minutes=1)
    gone = named(story(library['view'], 'in-progress'), 'gone', minutes=3)
    store.mark_work_item_deleted(gone, actor='tester')
    elsewhere = named(story(library['view'], 'done', project='another-project'), 'elsewhere', minutes=4)
    story(library['view'], 'in-progress', type='task')
    stories = one(str(library['view'].id))['storyList']
    assert [(entry['id'], entry['name'], entry['status']) for entry in stories] == [
        (earlier, 'earlier', 'in-progress'), (later, 'later', 'cancelled'), (elsewhere, 'elsewhere', 'done')]


def test_req08_the_subtasks_show_cancelled_ones_with_their_status_and_no_deleted_one(library, checks):
    item = story(library['view'], 'in-progress')
    first = named(subtask(item, 'in-progress'), 'first', minutes=1)
    cancelled = named(subtask(item, 'cancelled'), 'cancelled one', minutes=2)
    gone = named(subtask(item, 'in-progress'), 'gone', minutes=3)
    store.mark_work_item_deleted(gone, actor='tester')
    [entry] = one(str(library['view'].id))['storyList']
    assert entry['subtasks'] == [{'id': first, 'name': 'first', 'status': 'in-progress'},
                                 {'id': cancelled, 'name': 'cancelled one', 'status': 'cancelled'}]


def test_req08_a_subtasks_pull_request_shows_once_for_its_story(library, checks):
    item = story(library['view'], 'in-progress')
    first, second = subtask(item), subtask(item)
    url = 'https://github.com/acme/repo/pull/7'
    pull_request(item, url)
    pull_request(first, url)
    pull_request(second, url + '/')
    pull_request(second, 'https://github.com/acme/repo/pull/8')
    WorkItemArtifact.objects.create(work_item_id=first, artifact_type='commit', reference='abc123')
    [entry] = one(str(library['view'].id))['storyList']
    assert entry['pullRequests'] == [{'url': url}, {'url': 'https://github.com/acme/repo/pull/8'}]


def test_req08_a_deleted_subtasks_pull_request_does_not_show(library, checks):
    item = story(library['view'], 'in-progress')
    gone = subtask(item)
    pull_request(gone, 'https://github.com/acme/repo/pull/9')
    store.mark_work_item_deleted(gone, actor='tester')
    [entry] = one(str(library['view'].id))['storyList']
    assert entry['pullRequests'] == [] and entry['subtasks'] == []


def test_req08_the_open_decisions_of_a_story(library, checks):
    item = story(library['view'], 'in-progress')
    decision = open_decision_on(item)
    WorkItem.objects.filter(id=decision).update(display_name='which one')
    [entry] = one(str(library['view'].id))['storyList']
    assert entry['decisions'] == [{'id': decision, 'name': 'which one'}]


def test_req08_the_check_of_each_story(library, checks):
    checked = named(story(library['view'], 'in-progress'), 'checked', minutes=1)
    named(story(library['view'], 'in-progress'), 'unchecked', minutes=2)
    check = check_with('pass')
    checks[checked] = check
    first, second = one(str(library['view'].id))['storyList']
    assert first['check'] == {'id': str(check.id), 'verdict': 'pass'}
    assert second['check'] is None


def test_req08_a_planned_row_and_a_feature_without_stories_have_an_empty_story_list(library):
    assert one(planned_key(library))['storyList'] == []
    assert one(str(library['lone'].id))['storyList'] == []


# ------------------------------------------------------------------ tokens

def test_req13_the_tokens_are_the_sum_of_the_stories_own_totals_cancelled_ones_included(library, checks):
    first = story(library['view'], 'in-progress')
    cancelled = story(library['view'], 'cancelled')
    child = subtask(first)
    step(thread_of(first), counts(1, 2, 3, 4))
    step(child_of(thread_of(child)), counts(10, 20, 30, 40))
    step(thread_of(cancelled), counts(100, 200, 300, 400, complete=False))
    own = [token_totals.story_total(WorkItem.objects.get(id=item)) for item in (first, cancelled)]
    answer = one(str(library['view'].id))['tokens']
    assert answer == {name: own[0][name] + own[1][name] for name in ZERO} == total(111, 222, 333, 444, 1)


def test_req13_a_feature_without_a_step_has_zeros_and_a_planned_row_null(library):
    story(library['view'], 'in-progress')
    assert one(str(library['view'].id))['tokens'] == ZERO
    assert one(str(library['lone'].id))['tokens'] == ZERO
    assert one(planned_key(library))['tokens'] is None


# --------------------------------------------------- replaces and replacedBy

def test_req08_replaces_and_replaced_by_name_features_of_the_list_only(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['view'], actor='tester')
    ArtifactSupersession.objects.create(superseding=library['view'], superseded=library['recall'], actor='tester')
    planned = one(planned_key(library))
    assert planned['replaces'] == [] and planned['replacedBy'] == []
    # A PRD is no feature, so a link to it does not show. A replaced PRD gives
    # no planned rows, so the planned row is read before this link.
    ArtifactSupersession.objects.create(superseding=library['view'], superseded=library['ui'], actor='tester')
    answer = one(str(library['view'].id))
    assert answer['replaces'] == [{'key': str(library['recall'].id), 'name': 'Recall'}]
    assert answer['replacedBy'] == [{'key': str(library['lone'].id), 'name': 'Lone'}]
    lone = one(str(library['lone'].id))
    assert lone['replaces'] == [{'key': str(library['view'].id), 'name': 'Features View'}]
    assert lone['replacedBy'] == []


# ------------------------------------------------------- 404, 401 and 405

def test_req08_a_key_that_names_no_feature_is_404(library):
    client = person('alice')
    for key in (str(uuid.uuid4()), 'not-a-key', str(library['ui'].id), f'{library["ui"].id}:no-such-row',
                f'{uuid.uuid4()}:story-gate'):
        assert read(key, client).status_code == 404, key


def test_req08_a_document_that_is_not_a_feature_specification_is_404(library):
    Artifact.objects.filter(pk=library['lone'].pk).update(document_type_id=PRD_TYPE)
    assert str(library['lone'].id) not in by_key(body())
    assert read(str(library['lone'].id)).status_code == 404


def test_req08_401_without_a_session_and_405_for_post(library):
    key = str(library['view'].id)
    assert Client().get(f'{URL}/{key}').status_code == 401
    alice = person('alice')
    assert alice.post(f'{URL}/{key}', headers={'X-CSRFToken': csrf(alice)}).status_code == 405


def test_req08_a_get_writes_no_row(library):
    item = story(library['view'], 'done')
    pull_request(item, 'https://github.com/acme/repo/pull/1')
    client = person('alice')
    client.get('/api/me')
    with CaptureQueriesContext(connection) as queries:
        assert read(str(library['view'].id), client).status_code == 200
    writes = [q['sql'] for q in queries if q['sql'].lstrip().split(' ', 1)[0].upper() in ('INSERT', 'UPDATE', 'DELETE')
              and 'django_session' not in q['sql']]
    assert writes == []


# -------------------------------------------------------------- statements

def _statements(client: Client, key: str) -> int:
    with CaptureQueriesContext(connection) as queries:
        assert read(key, client).status_code == 200
    return len(queries)


def _story_with_work(feature, subtasks: int = 1) -> str:
    """A story with a pull request, an open decision, and subtasks whose
    threads and child threads have steps."""
    item = story(feature, 'in-progress')
    pull_request(item, f'https://github.com/acme/repo/pull/{uuid.uuid4().int % 100000}')
    open_decision_on(item)
    for _ in range(subtasks):
        thread = thread_of(subtask(item))
        step(thread, counts(1, 1, 1, 1))
        step(child_of(thread), counts(1, 1, 1, 1))
    return item


def test_req08_the_statements_are_the_same_for_2_stories_and_for_20(library):
    client = person('alice')
    client.get('/api/me')
    key = str(library['view'].id)
    for _ in range(2):
        _story_with_work(library['view'])
    small = _statements(client, key)
    for _ in range(18):
        _story_with_work(library['view'])
    assert _statements(client, key) == small
    assert len(one(key, client)['storyList']) == 20


def test_req08_the_statements_are_the_same_for_2_subtasks_and_for_20(library):
    client = person('alice')
    client.get('/api/me')
    key = str(library['view'].id)
    item = _story_with_work(library['view'], subtasks=2)
    small = _statements(client, key)
    for _ in range(18):
        child = subtask(item)
        step(thread_of(child), counts(1, 1, 1, 1))
        pull_request(child, f'https://github.com/acme/repo/pull/{uuid.uuid4().int % 100000}')
    assert _statements(client, key) == small
    [entry] = one(key, client)['storyList']
    assert len(entry['subtasks']) == 20


@pytest.mark.parametrize('kind', ['document', 'planned'])
def test_req08_the_statements_are_the_same_for_3_features_and_for_30(library, kind):
    client = person('alice')
    client.get('/api/me')
    key = str(library['view'].id) if kind == 'document' else planned_key(library)
    _add_features(library['ui'], 3)
    small = _statements(client, key)
    _add_features(library['ui'], 27)
    assert _statements(client, key) == small

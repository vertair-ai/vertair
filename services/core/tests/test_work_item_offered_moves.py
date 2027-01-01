"""
Work-item paths REQ-09: the window of a work item offers only the statuses to
which a row of a person in ``workitems.moves`` leads from its present status.

The expected lists are plain values, read from ``work_item_choices`` before
this change (commit ``4df2bbe``): with the first table, each list stays the
same for each kind at each of the ten standard statuses, with the own status
``testing`` for ``in-progress`` in the project. Then the row ``hand-task`` is
narrowed in a test to the target ``ready``: the window offers only the present
status and ``ready``, and a save of ``assigned`` is refused.

The preparation sets a status, and the type of a decision and of an approval,
in the database directly, so that no check of a move stands in its way.
"""

from __future__ import annotations

import dataclasses
import json

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission

from library.work_item_changes import CHANGE_PERMISSION
from library.work_item_choices import work_item_choices
from tests.test_library_app_support import csrf, lib
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item
from workitems import moves, project_config
from workitems.models import WorkItem

__all__ = ['lib']

STATUSES = ('proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification',
            'in-review', 'done', 'cancelled', 'failed')
OWN_STATUS = 'testing'

# The lists before this change, for a project with the own status ``testing``.
EVERY_STATUS = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification',
                'in-review', 'done', 'cancelled', 'failed', 'testing']
STORY_STATUSES = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification',
                  'in-review', 'cancelled', 'failed', 'testing']
# The window's ``choices.statuses`` before this change, by kind (and the type
# ``bug``, a task by its kind). An approval has no ``choices``.
WINDOW = {
    'story': STORY_STATUSES,
    'part': EVERY_STATUS,
    'task': EVERY_STATUS,
    'bug': EVERY_STATUS,
    'release': [],
    'decision': EVERY_STATUS,
    'approval': None,
}
# ``work_item_choices`` without an item, before this change and after it.
OF_THE_TYPE = {
    'story': STORY_STATUSES,
    'part': EVERY_STATUS,
    'task': EVERY_STATUS,
    'bug': EVERY_STATUS,
    'release': [],
    'decision': EVERY_STATUS,
    'approval': EVERY_STATUS,
}


# ------------------------------------------------------------------ helpers

def put_status(item_id: str, status: str) -> None:
    """The preparation: the status written in the database directly."""
    WorkItem.all_objects.filter(id=item_id).update(status=status)


def item_of_kind(kind: str) -> str:
    """An item of the kind, or of the type ``bug``, in ``PROJECT``. A
    decision or an approval is not made by ``create_work_item``, so its type
    is written in the database directly."""
    if kind == 'part':
        return new_item(type='task', parentId=new_item(type='story'))
    if kind in ('decision', 'approval'):
        item_id = new_item(type='task')
        WorkItem.all_objects.filter(id=item_id).update(type=kind)
        return item_id
    return new_item(type=kind)


def changer(username: str = 'alice'):
    """A person who may change a work item."""
    client = person(username)
    app_label, codename = CHANGE_PERMISSION.split('.')
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename=codename, content_type__app_label=app_label))
    return client


def offered(client, item_id: str):
    """The window's list of statuses, or None when it has no ``choices``."""
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    choices = response.json()['choices']
    return None if choices is None else choices['statuses']


def post_change(client, item_id: str, **fields):
    """A change that carries the ``updatedAt`` the read gives now."""
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    body = {'updatedAt': response.json()['updated_at'], **fields}
    return client.post(f'/api/work-items/{item_id}/change', data=json.dumps(body),
                       content_type='application/json', headers={'X-CSRFToken': csrf(client)})


@pytest.fixture
def hand_task_to_ready(monkeypatch):
    """The row ``hand-task`` narrowed to the target ``ready``."""
    narrowed = tuple(dataclasses.replace(move, to='ready') if move.id == 'hand-task' else move
                     for move in moves.MOVES)
    monkeypatch.setattr(moves, 'MOVES', narrowed)


# ---------------------------------------------------------------- REQ-09

@pytest.mark.parametrize('status', STATUSES + (OWN_STATUS,))
@pytest.mark.parametrize('kind', list(WINDOW))
def test_req09_with_the_first_table_the_window_offers_what_it_offered_before(lib, kind, status):
    alice = person()
    project_config.declare_custom_status(PROJECT, OWN_STATUS, 'in-progress')
    item_id = item_of_kind(kind)
    put_status(item_id, status)

    assert offered(alice, item_id) == WINDOW[kind]


@pytest.mark.parametrize('status', STATUSES + (OWN_STATUS,))
@pytest.mark.parametrize('kind', list(WINDOW))
def test_req09_the_function_with_an_item_gives_the_window_and_without_one_the_type(lib, kind, status):
    """With an item, an approval gets no status. Without an item, the list
    of the type stays as it was."""
    project_config.declare_custom_status(PROJECT, OWN_STATUS, 'in-progress')
    item_id = item_of_kind(kind)
    put_status(item_id, status)
    item = WorkItem.objects.get(id=item_id)

    assert work_item_choices(PROJECT, item.type, item=item)['statuses'] == (WINDOW[kind] or [])
    assert work_item_choices(PROJECT, item.type)['statuses'] == OF_THE_TYPE[kind]


def test_req09_an_open_decision_has_no_list(lib):
    alice = person()
    decision, _ = new_decision()
    item = WorkItem.objects.get(id=decision)

    assert offered(alice, decision) is None
    assert work_item_choices(PROJECT, item.type, item=item)['statuses'] == []


def test_req09_a_narrowed_hand_task_offers_only_the_present_status_and_ready(lib, hand_task_to_ready):
    """At ``failed``, the other rows of a person for a task lead only to
    ``ready`` (``work-resumed``, ``draft-sent-back``); ``draft-answered``
    leaves an open status only."""
    alice = person()
    item_id = new_item(type='task')
    put_status(item_id, 'failed')

    assert offered(alice, item_id) == ['ready', 'failed']


def test_req09_a_narrowed_hand_task_refuses_a_save_of_assigned(lib, hand_task_to_ready):
    alice = changer()
    item_id = new_item(type='task')
    put_status(item_id, 'failed')
    before = WorkItem.objects.get(id=item_id).updated_at

    response = post_change(alice, item_id, status='assigned')

    assert response.status_code == 409, response.content
    assert response.json()['error'] == 'STATUS_NOT_OFFERED'
    item = WorkItem.objects.get(id=item_id)
    assert (item.status, item.updated_at) == ('failed', before)


def test_req09_an_own_status_is_compared_by_its_standard_status(lib, hand_task_to_ready):
    """An item at the own status ``testing`` stands at ``in-progress``: the
    narrowed ``hand-task`` leads to ``ready``, ``draft-answered`` to
    ``done``, and the present status stays in the list as it is stored."""
    alice = person()
    project_config.declare_custom_status(PROJECT, OWN_STATUS, 'in-progress')
    item_id = new_item(type='task')
    put_status(item_id, OWN_STATUS)

    assert offered(alice, item_id) == ['ready', 'done', OWN_STATUS]


def test_req09_a_new_item_keeps_the_list_of_its_type(lib, hand_task_to_ready):
    """Without an item, the narrowed table changes nothing."""
    project_config.declare_custom_status(PROJECT, OWN_STATUS, 'in-progress')

    assert work_item_choices(PROJECT, 'task')['statuses'] == EVERY_STATUS
    assert work_item_choices(PROJECT, 'story')['statuses'] == STORY_STATUSES

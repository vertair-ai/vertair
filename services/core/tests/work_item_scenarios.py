"""
The helper of the scenarios of the table of moves (work-item paths REQ-11).
Not collected by pytest (``python_files = test_*.py``).

A scenario is a test that starts the real act that a row's sentence names
and then finds the move in the item's history with the right maker.
`shows(row_id, *kinds)` marks such a test and records its pairs in
`SCENARIOS`, which the test of "No gap" compares with the table.

The maker comes from the origin of the `work_item.status_changed` event,
through `moves.maker_of`, and never from the actor: anyone can write any name
as the actor.
"""

from __future__ import annotations

import uuid

from workitems import moves, project_config, status_vocabulary, store
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory

# (row id, kind), one pair for each kind of each `shows` decorator.
SCENARIOS: list = []


def shows(row_id: str, *kinds: str):
    """A decorator: the test is a scenario of the row `row_id` for each of
    `kinds`. It returns the function unchanged."""
    if not kinds:
        raise ValueError(f'shows("{row_id}") names no kind')

    def decorate(function):
        for kind in kinds:
            SCENARIOS.append((row_id, kind))
        return function
    return decorate


def last_move(item_id) -> tuple:
    """The newest status move of the item: (old, new, maker, actor), the
    statuses as they are stored. It reads the newest `WorkItemHistory` row of
    the field `status` and the newest `work_item.status_changed` event of the
    item with that `status` and `previous` in its payload."""
    history = (WorkItemHistory.objects.filter(work_item_id=item_id, field='status')
               .order_by('-occurred_at').first())
    assert history is not None, f'the item {item_id} has no move of its status'
    old, new = history.old_value, history.new_value
    events = (OutboxEvent.objects.filter(work_item_id=item_id, event_type='work_item.status_changed')
              .order_by('-created_at'))
    for event in events:
        payload = event.payload or {}
        if payload.get('status') == new and payload.get('previous') == old:
            return old, new, moves.maker_of(payload.get('origin')), history.actor
    raise AssertionError(f'the item {item_id} moved from "{old}" to "{new}", '
                         'but no work_item.status_changed event matches the move')


def _row(row_id: str) -> moves.Move:
    for move in moves.MOVES:
        if move.id == row_id:
            return move
    raise AssertionError(f'the table of moves has no row "{row_id}"')


def _kind(item: WorkItem) -> str:
    parent_type = None
    if item.parent_id is not None:
        parent_type = WorkItem.all_objects.filter(pk=item.parent_id).values_list('type', flat=True).first()
    return moves.kind_of(item.type, parent_type)


def assert_moved(item_id, row_id: str, old: str, new: str, *, maker: str = None) -> None:
    """The last move of the item went from `old` to `new` (as stored) by
    `maker`, the row's maker when it is not given, and the row fits it. An
    own status of a project is compared by its standard status."""
    row = _row(row_id)
    expected_maker = row.maker if maker is None else maker
    got = last_move(item_id)[:3]
    assert got == (old, new, expected_maker), (
        f'the last move of {item_id} is {got}, not {(old, new, expected_maker)} of the row "{row_id}"')
    item = WorkItem.all_objects.get(pk=item_id)
    custom = project_config.get_custom_statuses(item.project)
    standard_old = status_vocabulary.baseline_of(old, custom)
    standard_new = status_vocabulary.baseline_of(new, custom)
    kind = _kind(item)
    fitting = {move.id for move in moves.fitting_rows(kind, standard_old, standard_new, expected_maker)}
    assert row_id in fitting, (
        f'the row "{row_id}" does not fit the move of a {kind} from "{old}" to "{new}" '
        f'by {expected_maker}; the rows that fit are {sorted(fitting)}')


def _create(project: str, type_: str, **values) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': project, 'type': type_,
                            'displayName': values.pop('displayName', f'A {type_}'), **values},
                           actor='tester', origin='direct', approval=type_ == 'approval')
    return item_id


def new_item(kind: str, status: str, *, project: str = 'project-alpha', **values) -> str:
    """An item of the kind at `status`. A part gets a parent story; a
    decision is a task that a record task's `records` link makes a decision.
    The status is set directly in the database, because a preparation must
    not depend on the check of the moves."""
    if kind not in moves.KINDS:
        raise ValueError(f'unknown kind: {kind!r}')
    values.pop('status', None)
    if kind == 'part':
        values.setdefault('parentId', _create(project, 'story'))
        item_id = _create(project, values.pop('type', 'task'), **values)
    elif kind == 'task':
        item_id = _create(project, values.pop('type', 'task'), **values)
    elif kind == 'decision':
        item_id = _create(project, 'task', **values)
        store.create_link(_create(project, 'task'), item_id, 'records', actor='tester')
    elif kind == 'approval':
        item_id = _create(project, 'approval', **values)
    else:
        item_id = _create(project, kind, **values)
    WorkItem.objects.filter(pk=item_id).update(status=status)
    return item_id

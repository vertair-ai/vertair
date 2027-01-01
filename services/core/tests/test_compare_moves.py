"""
Work-item paths REQ-10, the acceptance: ``manage.py compare_moves
[--project <name>] [--person <actor>]`` over a test database that holds a move
with a row, a move ``ready -> assigned`` by Vertair, a move without an event,
a move of a deleted item, a move from a removed own status, and a move
``ready -> proposed`` of a task by the actor ``operator-script`` without an
origin. The command prints each as REQ-10 says, ends normally, and changes no
table.

The preparation writes the rows directly, as the history of an old install
holds them: no store function runs, so no table other than the seed's changes.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from io import StringIO

import pytest
from django.apps import apps
from django.core.management import call_command

from workitems.models import OutboxEvent, ProjectStatusConfig, WorkItem, WorkItemHistory

COMMAND = 'compare_moves'
PROJECT = 'compare-moves-project'
OTHER_PROJECT = 'compare-moves-other'
T0 = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)


def at(minutes: int) -> datetime:
    return T0 + timedelta(minutes=minutes)


def run(*args) -> list[str]:
    """The lines the command prints. ``call_command`` raises when the command
    does not end normally."""
    out = StringIO()
    call_command(COMMAND, *args, stdout=out)
    return out.getvalue().splitlines()


def item(item_type: str, parent: WorkItem | None = None, project: str = PROJECT,
         deleted: bool = False) -> WorkItem:
    created = WorkItem.all_objects.create(
        id=uuid.uuid4(), project=project, type=item_type, display_name=f'a {item_type}',
        status='proposed', parent=parent, deleted_at=at(0) if deleted else None,
    )
    return created


def move(work_item: WorkItem, old: str, new: str, actor: str, when: datetime,
         origin: str | None = None, event: bool = True, event_delay: float = 0.2) -> None:
    """One history row of a status change, and unless ``event`` is False its
    ``work_item.status_changed`` event, with ``origin`` when it is given."""
    WorkItemHistory.objects.create(work_item_id=work_item.id, field='status', old_value=old,
                                   new_value=new, actor=actor, occurred_at=when)
    if event:
        payload = {'id': str(work_item.id), 'status': new, 'previous': old}
        if origin is not None:
            payload['origin'] = origin
        OutboxEvent.objects.create(project=work_item.project, event_type='work_item.status_changed',
                                   work_item_id=work_item.id, payload=payload,
                                   created_at=when + timedelta(seconds=event_delay))


def line(count, kind, old, new, maker, actor, when, rows) -> str:
    return f'{count}  {kind}  {old} -> {new}  {maker}  {actor}  {when.isoformat()}  {rows}'


def _newest_field(model):
    names = {field.name for field in model._meta.concrete_fields}
    for name in ('created_at', 'occurred_at', 'updated_at'):
        if name in names:
            return name
    return None


def tables() -> dict:
    """The number of rows and the newest row of every table."""
    state = {}
    for model in apps.get_models():
        meta = model._meta
        if not meta.managed or meta.proxy:
            continue
        rows = model._base_manager.all()
        newest = _newest_field(model)
        ordering = (f'-{newest}', '-pk') if newest else ('-pk',)
        state[meta.label] = (rows.count(), rows.order_by(*ordering).values().first())
    return state


@pytest.fixture
def seed(db):
    """The six moves of the acceptance, a move between two statuses with the
    same standard status, and a move of another project."""
    story = item('story')
    ProjectStatusConfig.objects.create(project=PROJECT, status='qa', baseline_status='in-review')
    seeded = {
        'with_row': item('task'),
        'assigned': item('task'),
        'no_event': item('story'),
        'deleted': item('subtask', parent=story, deleted=True),
        'removed_own': item('subtask', parent=story),
        'script': item('task'),
        'same': item('task'),
        'other': item('task', project=OTHER_PROJECT),
    }
    move(seeded['with_row'], 'ready', 'in-progress', 'backend-agent', at(1), origin='direct')
    move(seeded['assigned'], 'ready', 'assigned', 'dispatcher', at(2), origin='direct')
    move(seeded['no_event'], 'in-progress', 'in-review', 'system:rollup', at(3), event=False)
    move(seeded['deleted'], 'in-progress', 'done', 'backend-agent', at(4), origin='rollup')
    # 'qa-hold' was an own status of the project and is removed now.
    move(seeded['removed_own'], 'qa-hold', 'done', 'backend-agent', at(5), origin='direct')
    move(seeded['script'], 'ready', 'proposed', 'operator-script', at(6))
    move(seeded['same'], 'in-review', 'qa', 'backend-agent', at(7), origin='direct')
    move(seeded['other'], 'ready', 'in-progress', 'backend-agent', at(8), origin='direct')
    return seeded


def test_a_move_with_a_row_prints_its_rows(seed):
    assert line(1, 'task', 'ready', 'in-progress', 'vertair', 'backend-agent', at(1),
                'work-started, work-started-again') in run('--project', PROJECT)
    # Without --project the move of the other project joins the same group.
    assert line(2, 'task', 'ready', 'in-progress', 'vertair', 'backend-agent', at(8),
                'work-started, work-started-again') in run()


def test_ready_to_assigned_by_vertair_has_no_row(seed):
    assert line(1, 'task', 'ready', 'assigned', 'vertair', 'dispatcher', at(2), 'no row') in run()


def test_a_move_without_an_event_has_an_unknown_maker_and_lists_the_makers_with_a_row(seed):
    assert line(1, 'story', 'in-progress', 'in-review', 'unknown', 'system:rollup', at(3),
                'person: hand-story; vertair: story-parts-finished, story-check-passed, work-on-beta; '
                'outside-tool: outside-tool') in run()


def test_a_move_of_a_deleted_item_counts_with_its_present_kind(seed):
    assert line(1, 'part', 'in-progress', 'done', 'vertair', 'backend-agent', at(4),
                'parts-finished, part-on-beta, pass-recorded, draft-finished') in run()


def test_a_move_from_a_removed_own_status_fits_the_groups_of_any_status(seed):
    assert line(1, 'part', 'qa-hold', 'done', 'vertair', 'backend-agent', at(5),
                'parts-finished, part-on-beta, pass-recorded, draft-finished') in run()


def test_a_script_without_an_origin_has_an_unknown_maker(seed):
    assert line(1, 'task', 'ready', 'proposed', 'unknown', 'operator-script', at(6),
                'person: hand-task; outside-tool: outside-tool') in run()


def test_with_person_the_script_has_the_row_hand_task(seed):
    lines = run('--person', 'operator-script', '--person', 'someone-else')
    assert line(1, 'task', 'ready', 'proposed', 'person', 'operator-script', at(6), 'hand-task') in lines
    assert lines[-1] == 'Maker unknown: 1'


def test_equal_standard_statuses_need_no_row(seed):
    assert line(1, 'task', 'in-review', 'qa', 'vertair', 'backend-agent', at(7),
                'same standard status') in run()


def test_the_last_three_lines_count_the_moves(seed):
    # Without a row: only ready -> assigned. The same standard status and the
    # unknown makers with a row do not count.
    assert run()[-3:] == ['Moves: 8', 'Without a row: 1', 'Maker unknown: 2']


def test_project_compares_only_the_moves_of_that_project(seed):
    lines = run('--project', OTHER_PROJECT)
    assert lines == [
        line(1, 'task', 'ready', 'in-progress', 'vertair', 'backend-agent', at(8),
             'work-started, work-started-again'),
        'Moves: 1', 'Without a row: 0', 'Maker unknown: 0',
    ]


def test_the_largest_group_comes_first_and_each_event_is_used_once(db):
    task = item('task')
    move(task, 'ready', 'assigned', 'dispatcher', at(1), origin='direct')
    # The second and third moves are the same; only the third has an event.
    move(task, 'assigned', 'ready', 'dispatcher', at(2), event=False)
    move(task, 'assigned', 'ready', 'dispatcher', at(10), origin='direct', event_delay=0.1)
    move(task, 'assigned', 'ready', 'dispatcher', at(11), event=False)
    lines = run('--project', PROJECT)
    assert lines[0] == line(2, 'task', 'assigned', 'ready', 'unknown', 'dispatcher', at(11),
                            'person: hand-task, work-resumed; vertair: usage-limit; outside-tool: outside-tool')
    # The one event goes to the nearest move, at(10).
    assert line(1, 'task', 'assigned', 'ready', 'vertair', 'dispatcher', at(10), 'usage-limit') in lines
    assert lines[-3:] == ['Moves: 4', 'Without a row: 1', 'Maker unknown: 2']


def test_an_empty_history_ends_normally(db):
    assert run('--project', 'no-such-project') == ['Moves: 0', 'Without a row: 0', 'Maker unknown: 0']


def test_the_run_changes_no_table(seed):
    before = tables()
    run()
    run('--person', 'operator-script', '--project', PROJECT)
    assert tables() == before

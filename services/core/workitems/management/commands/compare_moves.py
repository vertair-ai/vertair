"""
`manage.py compare_moves [--project <name>] [--person <actor>]...` - work-item
paths REQ-10: the table of moves is compared with the recorded history first.

The command only reads. It prints one line for each group of recorded status
changes that have the same kind, the same two statuses as they are stored, the
same maker and the same actor, the largest group first:

    <count>  <kind>  <old> -> <new>  <maker>  <actor>  <newest date>  <rows>

`<rows>` is the ids of the rows of `workitems.moves.MOVES` that fit, or
`no row`. For an unknown maker it is the makers that would have a row, each
with its rows. Two statuses with the same standard status need no row, and
the line says `same standard status`. The last three lines are
`Moves: <n>`, `Without a row: <n>` and `Maker unknown: <n>`. The command ends
normally also when moves have no row.

The maker comes from the origin on the matching `work_item.status_changed`
event: the event of the same item with the same `previous` and `status` in its
payload and the nearest time. Each event is used once. Without an event or an
origin the maker is `unknown`. An actor named by `--person` counts as a
person, whatever the origin says. The kind comes from the present type of the
item and the present type of its parent, deleted items included; a missing
parent counts as no parent.

The columns it reads, and only these, so that the image of a new version can
run it on the database of an old one (each exists at commit 4df2bbe):

- `WorkItemHistory`: work_item_id, field, old_value, new_value, actor,
  occurred_at
- `WorkItem.all_objects`: id, type, parent_id, project
- `OutboxEvent`: event_type, work_item_id, payload, created_at
- `ProjectStatusConfig`: project, status, baseline_status

The history and the events are read in portions with `.iterator()`, ordered
by item, and matched one item at a time, so that a large history does not
fill the memory. Within one item, the row and the event that are nearest in
time are paired first.
"""

from __future__ import annotations

import json

from django.core.management.base import BaseCommand

from workitems import moves
from workitems.models import OutboxEvent, ProjectStatusConfig, WorkItem, WorkItemHistory

STATUS_CHANGED = 'work_item.status_changed'
UNKNOWN = 'unknown'
SAME_STANDARD = 'same standard status'
NO_ROW = 'no row'

HISTORY_COLUMNS = ('work_item_id', 'field', 'old_value', 'new_value', 'actor', 'occurred_at')
ITEM_COLUMNS = ('id', 'type', 'parent_id', 'project')
EVENT_COLUMNS = ('event_type', 'work_item_id', 'payload', 'created_at')
STATUS_CONFIG_COLUMNS = ('project', 'status', 'baseline_status')

_CHUNK = 2000


def _key(item_id) -> str:
    """One form of an item id for both tables, so that the two ordered reads
    can be joined. A uuid's text orders as the uuid does."""
    return str(item_id).lower() if item_id is not None else ''


def _payload(value) -> dict:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
        return value if isinstance(value, dict) else {}
    return {}


def _standard(status, project, own_statuses):
    """The standard status of `status` as stored, or None when the
    vocabulary does not know it (an own status that was removed)."""
    if status in moves.STATUSES:
        return status
    baseline = own_statuses.get((project, status))
    return baseline if baseline in moves.STATUSES else None


def _rows_text(ids) -> str:
    return ', '.join(ids) if ids else NO_ROW


class Command(BaseCommand):
    help = (
        'Compare the recorded status changes with the table of moves, and print one line for each '
        'group of kind, statuses, maker and actor. Only reads. It reads the columns '
        'WorkItemHistory(work_item_id, field, old_value, new_value, actor, occurred_at), '
        'WorkItem.all_objects(id, type, parent_id, project), '
        'OutboxEvent(event_type, work_item_id, payload, created_at) and '
        'ProjectStatusConfig(project, status, baseline_status).'
    )

    def add_arguments(self, parser):
        parser.add_argument('--project', help='Compare only the moves of the items of this project.')
        parser.add_argument(
            '--person', action='append', default=[], metavar='ACTOR',
            help='Count the moves of this actor as moves of a person. Can be given more than once.',
        )

    def handle(self, *args, **options):
        project = options.get('project')
        persons = set(options.get('person') or ())

        items = {
            _key(item_id): (item_type, _key(parent_id) if parent_id else None, item_project)
            for item_id, item_type, parent_id, item_project
            in WorkItem.all_objects.values_list(*ITEM_COLUMNS).iterator(chunk_size=_CHUNK)
        }
        own_statuses = {
            (config_project, status): baseline
            for config_project, status, baseline
            in ProjectStatusConfig.objects.values_list(*STATUS_CONFIG_COLUMNS).iterator(chunk_size=_CHUNK)
        }

        # (kind, old, new, maker, actor) -> [count, newest, old standard, new standard]
        groups: dict = {}

        history = (
            WorkItemHistory.objects.filter(field='status')
            .order_by('work_item_id', 'occurred_at')
            .values_list(*HISTORY_COLUMNS)
            .iterator(chunk_size=_CHUNK)
        )
        events = (
            OutboxEvent.objects.filter(event_type=STATUS_CHANGED, work_item_id__isnull=False)
            .order_by('work_item_id', 'created_at')
            .values_list(*EVENT_COLUMNS)
            .iterator(chunk_size=_CHUNK)
        )
        pending_event = next(events, None)

        def events_of(item_key):
            """The status events of one item, taken from the ordered read."""
            nonlocal pending_event
            found = []
            while pending_event is not None and _key(pending_event[1]) < item_key:
                pending_event = next(events, None)
            while pending_event is not None and _key(pending_event[1]) == item_key:
                _, _, payload, created_at = pending_event
                found.append((_payload(payload), created_at, None))
                pending_event = next(events, None)
            return found

        def compare_item(item_key, rows):
            item_type, parent_key, item_project = items.get(item_key, (None, None, None))
            if project is not None and item_project != project:
                events_of(item_key)
                return
            parent_type = items[parent_key][0] if parent_key in items else None
            kind = moves.kind_of(item_type, parent_type)
            origins = self._match(rows, events_of(item_key))
            for (_, _, old, new, actor, occurred_at), origin in zip(rows, origins):
                if actor in persons:
                    maker = moves.PERSON
                else:
                    try:
                        maker = moves.maker_of(origin)
                    except ValueError:
                        maker = UNKNOWN
                group_key = (kind, old, new, maker, actor)
                group = groups.get(group_key)
                if group is None:
                    groups[group_key] = [1, occurred_at,
                                         _standard(old, item_project, own_statuses),
                                         _standard(new, item_project, own_statuses)]
                else:
                    group[0] += 1
                    if occurred_at is not None and (group[1] is None or occurred_at > group[1]):
                        group[1] = occurred_at

        current_key, current_rows = None, []
        for row in history:
            row_key = _key(row[0])
            if row_key != current_key:
                if current_rows:
                    compare_item(current_key, current_rows)
                current_key, current_rows = row_key, []
            current_rows.append(row)
        if current_rows:
            compare_item(current_key, current_rows)

        total = without_row = unknown_maker = 0
        ordered = sorted(groups.items(), key=lambda entry: (-entry[1][0], tuple(str(part) for part in entry[0])))
        for (kind, old, new, maker, actor), (count, newest, old_standard, new_standard) in ordered:
            total += count
            if maker == UNKNOWN:
                unknown_maker += count
            if old_standard is not None and old_standard == new_standard:
                rows_text = SAME_STANDARD
            elif maker == UNKNOWN:
                makers = []
                for candidate in moves.MAKERS:
                    ids = [move.id for move in moves.fitting_rows(kind, old_standard, new_standard, candidate)]
                    if ids:
                        makers.append(f'{candidate}: {", ".join(ids)}')
                rows_text = '; '.join(makers) if makers else NO_ROW
                if not makers:
                    without_row += count
            else:
                ids = [move.id for move in moves.fitting_rows(kind, old_standard, new_standard, maker)]
                rows_text = _rows_text(ids)
                if not ids:
                    without_row += count
            date = newest.isoformat() if newest is not None else '-'
            self.stdout.write(f'{count}  {kind}  {old} -> {new}  {maker}  {actor}  {date}  {rows_text}')

        self.stdout.write(f'Moves: {total}')
        self.stdout.write(f'Without a row: {without_row}')
        self.stdout.write(f'Maker unknown: {unknown_maker}')

    @staticmethod
    def _match(rows, item_events):
        """The origin for each history row of one item, or None. A row and an
        event fit when the event has the row's statuses as its `previous` and
        `status`. The pairs are taken nearest in time first, and each row and
        each event is used once, so that a row without an event does not take
        the event of a later row."""
        pairs = []
        for row_index, (_, _, old, new, _, occurred_at) in enumerate(rows):
            for event_index, (payload, created_at, _) in enumerate(item_events):
                if payload.get('previous') != old or payload.get('status') != new:
                    continue
                if occurred_at is None or created_at is None:
                    distance = float('inf')
                else:
                    distance = abs((created_at - occurred_at).total_seconds())
                pairs.append((distance, row_index, event_index))
        pairs.sort()
        origins = [None] * len(rows)
        matched_rows, used_events = set(), set()
        for _, row_index, event_index in pairs:
            if row_index in matched_rows or event_index in used_events:
                continue
            matched_rows.add(row_index)
            used_events.add(event_index)
            origins[row_index] = item_events[event_index][0].get('origin')
        return origins

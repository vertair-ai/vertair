"""
Build Cost Telemetry REQ-03: the token totals of a work item and of a story,
computed when the item is read. Nothing here writes.

A step's counts are its ``thread_step.tokens`` (REQ-02): ``{input, output,
cacheWrite, cacheRead, complete}``, or null when they are unknown. A total is
``{input, output, cacheWrite, cacheRead, unknownSteps}``:

- Only an ended step counts. A running step changes nothing: its counts are
  written only when it ends.
- An ended step whose counts are null adds nothing to the four counts, and
  one to ``unknownSteps``.
- An ended step whose counts are not complete adds the counts it has, and
  one to ``unknownSteps``, so the total says that it is a lower bound.
- No step at all gives four zeros and no unknown step.

An item's total is the steps of its own thread and of that thread's child
threads at any depth. A story's total is the steps of the story's threads and
of the threads of every item below the story, at any depth. A deleted item
counts nowhere: ``WorkItem.objects`` leaves it out, and with it the items
below it.

Each level of items and each level of threads is read with one query, never
one query for each item, so the number of queries depends on the depth of the
tree and not on its width. The steps are read with one query, and only their
``thread``, ``seq``, ``session``, ``started_at``, ``ended_at`` and ``tokens``,
never their messages or results.

A feature's total (Features View REQ-13) is ``stories_total``: the sum of
the story totals of many stories, read with one query for each level of
items and of threads for all of them together. A step counts once, also when
one of the stories stands below another.

An item's sessions are in the order of their first step: by the earliest
``started_at`` of their ended steps, then by that step's thread and ``seq``.
"""

from __future__ import annotations

from collections.abc import Iterable

from .models import RuntimeThread, ThreadStep, WorkItem

COUNTS = ('input', 'output', 'cacheWrite', 'cacheRead')
STORY = 'story'


def zero() -> dict:
    """The total of no step."""
    return {**{name: 0 for name in COUNTS}, 'unknownSteps': 0}


def add_step(total: dict, tokens) -> None:
    """Add one ended step's counts to ``total``, in place."""
    if tokens is None:
        total['unknownSteps'] += 1
        return
    for name in COUNTS:
        total[name] += tokens[name]
    if tokens.get('complete') is not True:
        total['unknownSteps'] += 1


def _items_below(item_id) -> list:
    """The ids of every live item below the item, at any depth: one query for
    each level."""
    return _items_below_all([item_id])


def _items_below_all(item_ids) -> list:
    """The ids of every live item below any of the items, at any depth, each
    once and none of the items themselves: one query for each level."""
    level = list(dict.fromkeys(item_ids))
    found, seen = [], set(level)
    while level:
        level = [child for child in WorkItem.objects.filter(parent_id__in=level).values_list('id', flat=True)
                 if child not in seen]
        seen.update(level)
        found.extend(level)
    return found


def _threads_of(item_ids: list) -> dict:
    """Each thread of the items, mapped to the id of the item it belongs to:
    each item's own thread and its child threads at any depth. One query for
    the items' threads, and one for each level of child threads."""
    owner = dict(RuntimeThread.objects.filter(work_item_id__in=item_ids, parent__isnull=True)
                 .values_list('id', 'work_item_id'))
    level = list(owner)
    while level:
        children = RuntimeThread.objects.filter(parent_id__in=level).values_list('id', 'parent_id')
        level = []
        for child, parent in children:
            if child not in owner:
                owner[child] = owner[parent]
                level.append(child)
    return owner


def _ended_steps(thread_ids: Iterable) -> list[tuple]:
    """The ended steps of the threads, as ``(thread, seq, session, started_at,
    ended_at, tokens)``, in the order they ended. One query, or none for no
    thread."""
    thread_ids = list(thread_ids)
    if not thread_ids:
        return []
    return list(ThreadStep.objects.filter(thread_id__in=thread_ids, ended_at__isnull=False)
                .order_by('ended_at', 'thread_id', 'seq')
                .values_list('thread', 'seq', 'session', 'started_at', 'ended_at', 'tokens'))


def _total(steps: Iterable[tuple]) -> dict:
    total = zero()
    for step in steps:
        add_step(total, step[5])
    return total


def _sessions(steps: Iterable[tuple]) -> list[dict]:
    """Each session's total, in the order of its first step: the earliest
    ``started_at`` of its ended steps, then that step's thread and ``seq``. A
    step with no session counts in the item's total only."""
    sessions: dict[str, dict] = {}
    first: dict[str, tuple] = {}
    for thread, seq, session, started_at, _ended_at, tokens in steps:
        if session is None:
            continue
        add_step(sessions.setdefault(session, zero()), tokens)
        key = (started_at, str(thread), seq)
        if session not in first or key < first[session]:
            first[session] = key
    return [{'session': session, **sessions[session]} for session in sorted(sessions, key=first.__getitem__)]


def _steps_of(item: WorkItem, *, below: bool) -> tuple[list[tuple], list[tuple]]:
    """The item's own ended steps, and those of the item with every item
    below it when ``below`` is set (else the same list)."""
    item_ids = [item.id, *(_items_below(item.id) if below else [])]
    owner = _threads_of(item_ids)
    steps = _ended_steps(owner)
    return [step for step in steps if owner[step[0]] == item.id], steps


def story_total(story: WorkItem) -> dict:
    """The story's total: its own steps and those of every item below it, at
    any depth."""
    _own, steps = _steps_of(story, below=True)
    return _total(steps)


def item_tokens(item: WorkItem) -> dict:
    """``tokens`` in the item's single read: ``{sessions, item, story}``.
    ``sessions`` lists the item's own sessions, each with its total, in the
    order of their first step. ``item`` is the item's total. ``story`` is the
    story's total when the item is a story, and null otherwise."""
    is_story = item.type == STORY
    own, steps = _steps_of(item, below=is_story)
    return {'sessions': _sessions(own), 'item': _total(own), 'story': _total(steps) if is_story else None}


def stories_total(story_ids) -> dict:
    """The sum of the story totals of the stories (Features View REQ-13): the
    steps of the stories' threads and of the threads of every item below any
    of them, at any depth. Each step counts once, also when a story stands
    below another story of ``story_ids``, so the sum is that of the stories'
    own totals when no story is below another. The caller passes live
    stories: an id is taken as given, and the items below it that are deleted
    count nowhere. One query for each level of items and of threads, for all
    the stories together, and one for the steps; none for no story."""
    roots = list(dict.fromkeys(story_ids))
    if not roots:
        return zero()
    owner = _threads_of([*roots, *_items_below_all(roots)])
    return _total(_ended_steps(owner))

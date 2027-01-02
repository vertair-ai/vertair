"""
The layout of the six paths of a work item, and the read that answers them
(work-item paths REQ-12, REQ-14, REQ-15, REQ-16).

The layout names row ids of ``workitems.moves``, the statuses of each path
in their order, the events with their texts, the rows that an event lists and
the five groups of "What can happen on the way". It repeats no kind, maker,
condition or sentence of a row: ``drawing()`` takes those from the table at
each call. Where a row leaves several statuses or moves to any status, the
layout names the one status that the path needs.

Like ``workitems.moves``, this module imports only the standard library at
its top and loads without Django.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from . import moves

KIND_NAMES = {
    'story': 'Stories',
    'part': 'Parts of a story',
    'task': 'Tasks and bugs',
    'release': 'Releases',
    'decision': 'Decisions',
    'approval': 'Approvals',
}

OTHER_TYPES_NOTE = 'Every type without a path of its own moves this way too.'


# ------------------------------------------------------------------ events

EVENT_TEXTS = {
    'The split into parts':
        'The Product Manager splits the story into parts. Each part then follows its own path.',
    'The work on the parts':
        'The parts are built, checked and merged. The story stays "in-progress".',
    'Development':
        'The agent builds the change and opens a pull request.',
    'The checks':
        'The Quality Engineer checks the pull request. The check is a work item of its own. '
        'After a failed check the agent corrects the change.',
    'The merge':
        'The change is merged. This changes no status.',
    'Beta':
        'The merged change is installed on Beta.',
    'The story check':
        'Where the project has story checks, the Quality Engineer checks the finished story on Beta. '
        'The check is a work item of its own.',
    'An audit':
        'An audit checks documents before the build. It is an item of its own, with its passes '
        'below it, and it ends by itself when a pass finds nothing that must change.',
    'The build of the candidate':
        'Vertair collects what runs on Beta and builds the release candidate.',
    'The release check':
        'The Quality Engineer checks the candidate. The check is a work item of its own.',
    'Production':
        'The approved release is merged and installed in production. This changes no status.',
    'The record of the answer':
        'A task writes the answer into the document that it belongs to.',
}

# REQ-15: the rows that the text of an event lists.
_CHECK_ROWS = ('check-prepared', 'check-finished', 'check-not-needed', 'check-tried-again', 'check-too-late')
EVENT_ROWS = {
    'The checks': _CHECK_ROWS,
    'The story check': _CHECK_ROWS,
    'The release check': ('check-prepared', 'check-finished', 'check-not-needed', 'check-too-late',
                          'check-run-again'),
    'An audit': ('pass-recorded', 'pass-refused', 'audit-passed'),
}


# ------------------------------------------------------------------ layout

@dataclass(frozen=True)
class Status:
    """A status of a path, or the two ends of a choice. ``gate`` is set where
    a person accepts or refuses a result at this status."""
    statuses: tuple
    waits_for_person: bool = False
    gate: Optional[Gate] = None


@dataclass(frozen=True)
class Step:
    """A move in a path. ``leaves`` and ``to`` are set only where the row
    and the path around it do not fix one status: the one the path needs."""
    id: str
    leaves: Optional[str] = None
    to: Optional[str] = None


@dataclass(frozen=True)
class Gate:
    """The place where a person accepts or refuses a result: the move that
    passes it and the move that fails it. A gate holds no sentence: the
    answer takes the maker and the statuses from the rows of the table."""
    passes: Step
    fails: Step


@dataclass(frozen=True)
class Moves:
    """The moves between two statuses of a path."""
    steps: tuple


@dataclass(frozen=True)
class Event:
    name: str


@dataclass(frozen=True)
class Path:
    id: str
    name: str
    kind: str
    ends: str
    steps: tuple
    exceptions: tuple = ()
    note: Optional[str] = None


@dataclass(frozen=True)
class Group:
    name: str
    moves: tuple
    way_back: tuple = ()
    way_back_text: Optional[str] = None
    waits_for_person: bool = False
    starts_in: tuple = ()  # the statuses whose starts the group holds


def _moves(*steps) -> Moves:
    return Moves(tuple(Step(step) if isinstance(step, str) else step for step in steps))


_FREE_CHOICE = ('hand-story', 'hand-part', 'hand-task')
_BUILD = (Event('Development'), Event('The checks'), Event('The merge'), Event('Beta'))

# REQ-14, in this order.
PATHS = (
    Path('story', 'Story', 'story', 'A person accepts it', steps=(
        Status(('proposed',), True),
        _moves(Step('hand-story', to='ready')),
        Status(('ready',)),
        _moves('work-started'),
        Status(('in-progress',)),
        Event('The split into parts'), Event('The work on the parts'), Event('Beta'), Event('The story check'),
        _moves('story-check-passed', 'story-parts-finished', 'work-on-beta'),
        Status(('in-review',), True, Gate(Step('story-accepted'), Step('story-rejected'))),
        _moves('story-accepted'),
        Status(('done',)),
    ), exceptions=(Step('story-rejected'), Step('correction-prepared'))),

    Path('part', 'Part of a story', 'part', 'It closes itself when it runs on Beta', steps=(
        Status(('proposed', 'waiting-on-dependency')),
        _moves(Step('split-off', leaves='proposed'), 'blockers-finished'),
        Status(('ready',)),
        _moves('work-started'),
        Status(('in-progress',)),
        *_BUILD,
        _moves('part-on-beta'),
        Status(('done',)),
    ), exceptions=(Step('draft-finished'), Step('parts-finished'))),

    Path('task', 'Task or bug', 'task', 'It waits at "in-review" until a person closes it', steps=(
        Status(('proposed',), True),
        _moves(Step('hand-task', to='ready')),
        Status(('ready',)),
        _moves('work-started'),
        Status(('in-progress',)),
        *_BUILD,
        _moves('work-on-beta'),
        Status(('in-review',), True, Gate(Step('hand-task', to='done'), Step('hand-task', to='in-progress'))),
        _moves(Step('hand-task', to='done')),
        Status(('done',)),
    ), exceptions=(Step('draft-finished'), Step('draft-sent-back', leaves='done'), Step('draft-answered'),
                   Step('parts-finished'), Step('decision-answer-recorded'), Event('An audit')),
        note=OTHER_TYPES_NOTE),

    Path('release', 'Release', 'release', 'A person approves it, and production follows', steps=(
        Status(('proposed',), True),
        _moves('release-requested'),
        Status(('in-progress',)),
        Event('The build of the candidate'),
        _moves('candidate-built'),
        Status(('in-review',), True, Gate(Step('release-approved'), Step('release-cancelled'))),
        Event('The release check'),
        _moves('release-approved'),
        Status(('done',)),
        Event('Production'),
    ), exceptions=(Step('candidate-refused'), Step('release-cancelled'), Step('check-run-again', leaves='failed'))),

    Path('decision', 'Decision', 'decision',
         'The person marks it done, or Vertair closes it once the answer is recorded', steps=(
             Status(('ready',), True),
             _moves('decision-answered'),
             Status(('in-progress',)),
             Event('The record of the answer'),
             _moves('decision-marked-done', 'decision-closed'),
             Status(('done',)),
         ), exceptions=(Step('decision-sent-back'), Step('decision-put-again'))),

    Path('approval', 'Approval', 'approval', 'The person approves it or sends it back', steps=(
        Status(('ready',), True, Gate(Step('approval-given'), Step('approval-sent-back'))),
        _moves('approval-given', 'approval-sent-back'),
        Status(('done', 'cancelled')),
    )),
)

ON_THE_WAY_SENTENCE = ('This can happen to stories, parts of a story, tasks and bugs. '
                       'A release and a decision can also wait for another item.')

# REQ-16.
GROUPS = (
    Group('Waiting for another item', ('blocker-ended',), way_back=('blockers-finished',),
          starts_in=('waiting-on-dependency',)),
    Group('A question to a person', ('agent-asks', 'work-stuck', 'split-refused'),
          way_back=('work-resumed', 'corrections-go-on') + _FREE_CHOICE, waits_for_person=True),
    Group('A usage limit', ('usage-limit',), way_back=('work-started',),
          way_back_text='Vertair starts the work again by itself.'),
    Group('A failure', ('work-failed',),
          way_back_text='A person sets "ready", and the work starts again.'),
    Group('A cancellation', ('work-stopped',) + _FREE_CHOICE,
          way_back_text='A person can set "ready" again.'),
)


# ------------------------------------------------------------------ the read

def _layout_ids() -> list:
    """Every row id that the layout names, in the order of the layout."""
    ids = []
    for path in PATHS:
        for part in path.steps + path.exceptions:
            if isinstance(part, Status) and part.gate is not None:
                ids.extend((part.gate.passes.id, part.gate.fails.id))
            elif isinstance(part, Moves):
                ids.extend(step.id for step in part.steps)
            elif isinstance(part, Step):
                ids.append(part.id)
    for rows in EVENT_ROWS.values():
        ids.extend(rows)
    for group in GROUPS:
        ids.extend(group.moves + group.way_back)
    return ids


def unknown_ids() -> list:
    """The ids that the layout names and the table does not have, each once."""
    known = {move.id for move in moves.MOVES}
    found = []
    for move_id in _layout_ids():
        if move_id not in known and move_id not in found:
            found.append(move_id)
    return found


def _group_words(leaves) -> str:
    return 'any status' if leaves == moves.ANY_STATUS else 'any open status'


def _leaves(move: moves.Move, status: str) -> bool:
    """True when the row leaves this standard status."""
    if move.leaves in (moves.ANY_STATUS, moves.OPEN):
        if status in move.leaves_out:
            return False
        return move.leaves == moves.ANY_STATUS or status not in moves.ENDED
    return status in move.leaves


def _from(move: moves.Move, step: Step, before: tuple) -> str:
    """The status that a move leaves in a path: the one the layout names, or
    the one status before it in the path that the row leaves, or the row's
    own start."""
    if step.leaves is not None:
        return step.leaves
    fitting = [status for status in before if _leaves(move, status)]
    if len(fitting) == 1:
        return fitting[0]
    if isinstance(move.leaves, tuple):
        return fitting[0] if fitting else move.leaves[0]
    return _group_words(move.leaves)


def _to(move: moves.Move, step: Step, after: tuple) -> str:
    """The status that a move gives in a path: the row's, or where the row
    moves to any status, the one the layout names."""
    if move.to != moves.ANY_STATUS:
        return move.to
    if step.to is not None:
        return step.to
    return after[0] if len(after) == 1 else 'any status'


def _capital(text: str) -> str:
    return text[0].upper() + text[1:]


def _items_words(kinds: tuple) -> str:
    words = []
    for kind in kinds:
        words.extend(('a task', 'a bug') if kind == 'task' else (moves._KIND_WORDS[kind],))
    return _capital(moves._join_items(words))


def _start_sentence(start: moves.Start) -> str:
    statuses = ' or '.join(f'"{status}"' for status in start.statuses)
    return f'{_items_words(start.kinds)} starts at {statuses}. {start.sentence}'


def _row(move: moves.Move, conditions: dict) -> dict:
    return {
        'id': move.id,
        'kinds': list(move.kinds),
        'from': moves._start_words(move),
        'to': moves._target_words(move),
        'maker': _capital(moves._MAKER_WORDS[move.maker]),
        'sentence': move.sentence,
        'conditions': {
            kind: [conditions[name] for name in moves.conditions_of(move, kind) if name in conditions]
            for kind in move.kinds
        },
        'full_sentence': moves.full_sentence(move),
    }


def _event(event: Event, table: dict) -> dict:
    return {'type': 'event', 'name': event.name, 'text': EVENT_TEXTS[event.name],
            'moves': [move_id for move_id in EVENT_ROWS.get(event.name, ()) if move_id in table]}


def _statuses_around(steps: tuple, index: int, direction: int) -> tuple:
    """The statuses of the nearest status step before (-1) or after (1)."""
    position = index + direction
    while 0 <= position < len(steps):
        if isinstance(steps[position], Status):
            return steps[position].statuses
        position += direction
    return ()


def _gate(status: Status, kind: str, table: dict, starts: tuple) -> Optional[dict]:
    """The gate of a status step: who decides, the move that passes it, the
    move that fails it and where a failure leads. ``None`` when the status has
    no gate or the table lacks either of its rows."""
    gate = status.gate
    if gate is None or gate.passes.id not in table or gate.fails.id not in table:
        return None
    ends = {}
    for name, step in (('pass', gate.passes), ('fail', gate.fails)):
        move = table[step.id]
        ends[name] = {'id': step.id, 'from': _from(move, step, status.statuses), 'to': _to(move, step, ())}
    fails_to = ends['fail']['to']
    if fails_to in moves.ENDED:
        start = next((start for start in starts if kind in start.kinds), None)
        returns_to = start.statuses[0] if start is not None else None
        ends_at = fails_to
        words = f'Ends at {ends_at}. A new item starts at {returns_to}.'
    else:
        returns_to, ends_at = fails_to, None
        words = f'Returns to {returns_to}.'
    return {'decides': _capital(moves._MAKER_WORDS[table[gate.passes.id].maker]),
            'pass': ends['pass'], 'fail': ends['fail'],
            'returns_to': returns_to, 'ends_at': ends_at, 'words': words}


def _path(path: Path, table: dict, starts: tuple) -> dict:
    steps = []
    for index, part in enumerate(path.steps):
        if isinstance(part, Status):
            steps.append({'type': 'status', 'statuses': list(part.statuses),
                          'waits_for_person': part.waits_for_person,
                          'gate': _gate(part, path.kind, table, starts)})
        elif isinstance(part, Event):
            steps.append(_event(part, table))
        else:
            before = _statuses_around(path.steps, index, -1)
            after = _statuses_around(path.steps, index, 1)
            shown = [{'id': step.id, 'from': _from(table[step.id], step, before),
                      'to': _to(table[step.id], step, after)}
                     for step in part.steps if step.id in table]
            if shown:
                steps.append({'type': 'moves', 'moves': shown})
    exceptions = []
    for part in path.exceptions:
        if isinstance(part, Event):
            exceptions.append(_event(part, table))
        elif part.id in table:
            move = table[part.id]
            exceptions.append({'type': 'move', 'id': part.id, 'from': _from(move, part, ()),
                               'to': _to(move, part, ())})
    return {'id': path.id, 'name': path.name, 'items': KIND_NAMES[path.kind], 'ends': path.ends,
            'note': path.note, 'steps': steps, 'exceptions': exceptions}


def _group(group: Group, table: dict, starts: tuple) -> dict:
    return {
        'name': group.name,
        'waits_for_person': group.waits_for_person,
        'moves': [move_id for move_id in group.moves if move_id in table],
        'starts': [_start_sentence(start) for start in starts
                   if any(status in start.statuses for status in group.starts_in)],
        'way_back': [move_id for move_id in group.way_back if move_id in table],
        'way_back_text': group.way_back_text,
    }


def drawing() -> dict:
    """The answer of ``GET /api/work-item-moves`` (REQ-12), built at each
    call from ``moves.MOVES``, ``moves.STARTS``, ``moves.CONDITIONS`` and the
    layout. A place whose id the table does not have is left out."""
    table = {move.id: move for move in moves.MOVES}
    starts = tuple(moves.STARTS)
    conditions = {condition.name: condition.sentence for condition in moves.CONDITIONS}
    return {
        'kinds': [{'id': kind, 'name': KIND_NAMES[kind]} for kind in moves.KINDS],
        'moves': [_row(move, conditions) for move in moves.MOVES],
        'starts': [{'kinds': list(start.kinds), 'sentence': _start_sentence(start)} for start in starts],
        'paths': [_path(path, table, starts) for path in PATHS],
        'on_the_way': {
            'sentence': ON_THE_WAY_SENTENCE,
            'groups': [_group(group, table, starts) for group in GROUPS],
        },
    }

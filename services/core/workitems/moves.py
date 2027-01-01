"""
The one table of every move that a work item can make (work-item paths,
REQ-01, REQ-03, REQ-04, REQ-05, REQ-06, REQ-07, REQ-12).

Each row names the kinds of item it is for, the statuses the item leaves,
the status it gets, the maker of the move, the conditions that can still stop
it, and the sentence that says what causes it. The table never makes the test
of a condition itself: a condition names the function that makes the test
today.

This module imports only the standard library at its top, so that it loads
without Django. An import of Django or of another module of Core stands inside
the function that needs it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional, Union

KINDS = ('story', 'part', 'task', 'release', 'decision', 'approval')

# The ten standard statuses, in the order of status_vocabulary.MINIMUM_STATUSES.
STATUSES = (
    'proposed',
    'ready',
    'waiting-on-dependency',
    'assigned',
    'in-progress',
    'needs-clarification',
    'in-review',
    'done',
    'cancelled',
    'failed',
)

# The same as status_vocabulary.TERMINAL_STATUSES.
ENDED = ('done', 'cancelled', 'failed')

PERSON = 'person'
VERTAIR = 'vertair'
OUTSIDE_TOOL = 'outside-tool'
MAKERS = (PERSON, VERTAIR, OUTSIDE_TOOL)

ANY_STATUS = 'any status'
# Every status that is not in ENDED.
OPEN = 'open'


@dataclass(frozen=True)
class Move:
    id: str
    kinds: tuple
    leaves: Union[str, tuple]
    to: str
    maker: str
    sentence: str
    conditions: tuple = ()
    leaves_out: tuple = ()
    kind_conditions: dict = field(default_factory=dict, hash=False)


@dataclass(frozen=True)
class Start:
    kinds: tuple
    statuses: tuple
    sentence: str


@dataclass(frozen=True)
class Condition:
    name: str
    functions: tuple
    sentence: str


S, P, T, R, D, A = 'story', 'part', 'task', 'release', 'decision', 'approval'
SPT = (S, P, T)

MOVES = (
    # Rows of a person.
    Move('hand-task', (T,), ANY_STATUS, ANY_STATUS, PERSON,
         'A person can set any status of a task or a bug by hand.',
         ('blockers-done', 'audit-verdict')),
    Move('hand-part', (P,), ANY_STATUS, ANY_STATUS, PERSON,
         'A person can set any status of a part of a story by hand.',
         ('blockers-done', 'audit-verdict')),
    Move('hand-story', (S,), ANY_STATUS, ANY_STATUS, PERSON,
         'A person can set any status of a story by hand. '
         'Only the administration form and the outside interface offer "done".',
         ('story-fields', 'blockers-done', 'accepted-by-person', 'audit-verdict')),
    Move('hand-release', (R,), ANY_STATUS, ANY_STATUS, PERSON,
         'A person can set the status of a release by hand, '
         'but only in the administration form or through the outside interface.',
         ('release-state', 'blockers-done')),
    Move('hand-decision', (D,), ANY_STATUS, ANY_STATUS, PERSON,
         'A person can set the status of a decision by hand. '
         'While the decision is open, only the administration form and the outside interface offer this, '
         'and the outside interface cannot close the decision.',
         ('blockers-done', 'decision-can-close')),
    Move('story-accepted', (S,), ('in-review',), 'done', PERSON,
         'A person accepts every criterion of the story.',
         ('criteria-decided',)),
    Move('story-rejected', (S,), ('in-review',), 'in-progress', PERSON,
         'A person rejects a criterion, and the story goes back to work.',
         ('criteria-decided',)),
    Move('release-requested', (R,), ('proposed',), 'in-progress', PERSON,
         'A person requests the release.'),
    Move('release-cancelled', (R,), ANY_STATUS, 'cancelled', PERSON,
         'A person cancels the release before it is merged.',
         ('release-state',)),
    Move('release-approved', (R,), ('in-review',), 'done', PERSON,
         'A person approves the release candidate.',
         ('candidate-approvable',)),
    Move('decision-marked-done', (D,), OPEN, 'done', PERSON,
         'The person who answered marks the decision done.',
         ('answer-exists', 'decision-can-close')),
    Move('approval-given', (A,), ('ready',), 'done', PERSON,
         'The person approves the document.',
         ('approval-answer',)),
    Move('approval-sent-back', (A,), ('ready',), 'cancelled', PERSON,
         'The person sends the document back.',
         ('approval-answer',)),
    Move('work-resumed', SPT, ANY_STATUS, 'ready', PERSON,
         'A person resumes work that Vertair stopped.',
         ('is-parked', 'story-fields', 'blockers-done')),
    Move('check-run-again', (S,), ('done', 'cancelled', 'failed'), 'ready', PERSON,
         'A person runs the check of a release again after it ended without a verdict.',
         ('check-ended', 'blockers-done')),
    Move('draft-sent-back', (T,), ('done', 'needs-clarification', 'failed', 'cancelled'), 'ready', PERSON,
         'A person sends a draft back, and the agent that wrote it works on it again.',
         ('blockers-done',)),
    Move('draft-answered', (T,), OPEN, 'done', PERSON,
         'A person answers the review of a draft.'),

    # Rows of Vertair itself, for the moves that Core makes.
    Move('parts-finished', (P, T), ANY_STATUS, 'done', VERTAIR,
         'Every item under this one is done.',
         ('parts-done', 'audit-verdict')),
    Move('story-parts-finished', (S,), OPEN, 'in-review', VERTAIR,
         'Every part of the story is done. The Quality Engineer holds the story, '
         'so it gets no story check.',
         ('parts-done',), leaves_out=('in-review',)),
    Move('story-check-passed', (S,), OPEN, 'in-review', VERTAIR,
         'The check of the story on Beta passed.',
         ('beta-check-passed',), leaves_out=('in-review',)),
    Move('blockers-finished', (S, P, T, R, D), ('waiting-on-dependency',), 'ready', VERTAIR,
         'Every item that this one waited for is done.',
         ('blockers-done',)),
    Move('decision-answer-recorded', (P, T), ('proposed',), 'ready', VERTAIR,
         'The person answered the decision, so its recording starts.'),
    Move('part-on-beta', (P,), OPEN, 'done', VERTAIR,
         'The merged change runs on Beta.',
         ('runs-on-beta',)),
    Move('work-on-beta', (S, T), OPEN, 'in-review', VERTAIR,
         'The merged change runs on Beta. Now a person looks at it.',
         ('runs-on-beta', 'story-fields')),
    Move('candidate-built', (R,), ('in-progress',), 'in-review', VERTAIR,
         'The release candidate is built.'),
    Move('candidate-refused', (R,), ('in-progress',), 'proposed', VERTAIR,
         'The release candidate cannot be made. A comment says why.'),
    # An audit has a type of its own and its passes stand under it, so both
    # have the kind "task" (`kind_of`).
    Move('pass-refused', (T,), OPEN, 'cancelled', VERTAIR,
         'An audit pass may not start with this session, and a new pass takes its place.'),
    Move('audit-passed', (T,), OPEN, 'done', VERTAIR,
         'A pass of the audit found nothing that must change.',
         ('audit-verdict',)),
    Move('pass-recorded', (T,), OPEN, 'done', VERTAIR,
         'The audit pass has its verdict.',
         ('audit-verdict',)),
    Move('split-refused', SPT, ANY_STATUS, 'needs-clarification', VERTAIR,
         'The split of this item into parts was refused. A comment says why.',
         ('story-fields',)),
    Move('split-off', (P, T), ('proposed', 'waiting-on-dependency'), 'ready', VERTAIR,
         'The item was split off from its parent, and nothing blocks it.',
         ('blockers-done',)),

    # Rows of Vertair itself, for the moves that the dispatcher asks for.
    Move('work-started', SPT, ('ready',), 'in-progress', VERTAIR,
         'An agent starts the work.'),
    Move('work-started-again', SPT, ANY_STATUS, 'in-progress', VERTAIR,
         'Vertair gives the item to its agent again.',
         ('story-fields',)),
    Move('agent-asks', SPT, ANY_STATUS, 'needs-clarification', VERTAIR,
         'The agent needs an answer or a login, or Vertair refused its request.',
         ('story-fields',)),
    Move('blocker-ended', (S, P, T, R, D), ('ready', 'waiting-on-dependency'), 'needs-clarification', VERTAIR,
         'An item that this one waits for failed or was cancelled.',
         ('story-fields',)),
    Move('work-stuck', SPT, ANY_STATUS, 'needs-clarification', VERTAIR,
         'The work does not get further by itself: the agent ended twice without a result, '
         'it could not solve a merge conflict, or the corrections after a failed check did not help.',
         ('story-fields',), leaves_out=('done', 'cancelled')),
    Move('corrections-go-on', SPT, ('needs-clarification',), 'in-progress', VERTAIR,
         'Vertair goes on with the corrections.',
         ('is-parked',)),
    Move('usage-limit', SPT, ANY_STATUS, 'ready', VERTAIR,
         'A usage limit was reached. Vertair starts the work again later.',
         ('story-fields', 'blockers-done')),
    Move('work-failed', SPT, ANY_STATUS, 'failed', VERTAIR,
         'The agent reports a failure, or its session failed too often.',
         ('story-fields',)),
    Move('work-stopped', SPT, ANY_STATUS, 'cancelled', VERTAIR,
         'The agent reports that the work was cancelled or refused.'),
    Move('draft-finished', (P, T), ANY_STATUS, 'done', VERTAIR,
         'The agent finished work that needs no pull request.',
         ('audit-verdict',), leaves_out=('done', 'cancelled')),
    Move('decision-closed', (D,), ANY_STATUS, 'done', VERTAIR,
         'Vertair closes the decision when it stores the record of the answer.',
         ('decision-can-close',)),
    # The decision that goes back to its asker.
    Move('decision-sent-back', (D,), OPEN, 'needs-clarification', VERTAIR,
         "The person's answer does not settle the question, so the decision goes back to the one who asked."),
    Move('decision-put-again', (D,), OPEN, 'cancelled', VERTAIR,
         'The one who asked put the decision again, so the earlier one ends.'),
    Move('decision-answered', (D,), ('needs-clarification',), 'ready', VERTAIR,
         'The person\'s answer settles a decision that stood at "needs-clarification", '
         'so the decision can be closed.'),
    Move('correction-prepared', (P,), ('proposed',), 'ready', VERTAIR,
         'The check of the story on Beta failed, so Vertair prepared a task that corrects it.',
         ('blockers-done',)),
    Move('check-prepared', (S,), ('proposed',), 'ready', VERTAIR,
         'The check is ready for the Quality Engineer.',
         ('story-fields', 'blockers-done')),
    Move('check-finished', (S,), ANY_STATUS, 'done', VERTAIR,
         'The Quality Engineer gave a verdict.',
         ('story-fields', 'accepted-by-person', 'audit-verdict'), leaves_out=('done',)),
    Move('check-not-needed', (S,), ANY_STATUS, 'cancelled', VERTAIR,
         'The check is not needed any more, or a newer one replaced it.',
         leaves_out=('done', 'cancelled')),
    Move('check-tried-again', (S,), ('failed', 'cancelled'), 'ready', VERTAIR,
         'Vertair tries the check again.',
         ('blockers-done',)),
    Move('check-too-late', (S,), OPEN, 'failed', VERTAIR,
         'No verdict arrived within 60 minutes.',
         ('story-fields',)),

    # The row of the outside tool.
    # Only its assignee's answer moves an approval, so this row leaves it out.
    Move('outside-tool', (S, P, T, R, D), ANY_STATUS, ANY_STATUS, OUTSIDE_TOOL,
         'Where an outside tool records the status, Core follows that tool.'),
)

STARTS = (
    Start((S, T), ('proposed',), 'A person writes the item and can choose another status.'),
    Start((P,), ('proposed', 'waiting-on-dependency'),
          'The Product Manager splits the story. A part that needs another one waits.'),
    Start((R,), ('proposed',), 'A person creates the release.'),
    Start((D,), ('ready',), 'An agent or a session asks a person.'),
    Start((A,), ('ready',), "A document waits for a person's approval."),
)

CONDITIONS = (
    Condition('story-fields', ('workitems.store._assert_story_fields_present',),
              'A story that leaves "proposed" needs its behavior, acceptance criteria, constraints, '
              'edge cases and out of scope.'),
    Condition('blockers-done', ('workitems.store._validate_transition', 'workitems.store._unblock_dependents'),
              'Another item that blocks this one is not done yet.'),
    Condition('accepted-by-person', ('workitems.acceptance.done_refusal',),
              'A delivered story is done only when a person accepts it.'),
    Condition('audit-verdict', ('workitems.audit_story.done_refusal',),
              'An audit pass needs a recorded verdict. An audit needs a pass.'),
    Condition('release-state', ('workitems.release_approval.transition_refusal',),
              'A release is done only by its approval. A merged release keeps its status.'),
    Condition('criteria-decided', ('workitems.acceptance.accept_story',),
              'The story, its check or Beta changed while the person read, or a criterion has no decision.'),
    Condition('candidate-approvable', ('workitems.release_approval.approve',),
              'The candidate changed, its check is not finished, or a check is missing.'),
    Condition('answer-exists', ('library.decisions.done',),
              'The decision has no answer yet.'),
    Condition('approval-answer', ('workitems.store._validate_transition',),
              'Only the person who was asked can answer.'),
    Condition('parts-done', ('workitems.store._recompute_parent_rollup',),
              'A part is not done yet.'),
    Condition('beta-check-passed', ('workitems.story_gate.after_done',),
              'The check on Beta did not pass, or a newer delivery replaced it.'),
    Condition('runs-on-beta', ('workitems.beta_deployment.apply_beta_deployment_to_work_item',),
              'The change does not run on Beta yet.'),
    Condition('is-parked', ('workitems.parking.resume', 'workitems.parking.unpark'),
              'The item is not stopped for a person, or a story check stopped it.'),
    Condition('check-ended', ('workitems.release_check.run_again',),
              'The check still runs, or it has a verdict.'),
    Condition('decision-can-close', ('library.decision_state.done_refusal',),
              'A decision that went back to the one who asked cannot be closed. '
              'Vertair itself closes a decision only when it stores the record of the answer.'),
)


# The types whose kind is their own (REQ-01). A story is a story by its type too.
_KIND_BY_TYPE = {'release': R, 'decision': D, 'approval': A, 'story': S}


def kind_of(item_type: Optional[str], parent_type: Optional[str]) -> str:
    """The kind of an item by REQ-01: a release, a decision, an approval and
    a story by their type, then a part when the direct parent is a story, and
    else a task. An unknown type follows the last two steps."""
    kind = _KIND_BY_TYPE.get(item_type)
    if kind is not None:
        return kind
    if parent_type == 'story':
        return P
    return T


# REQ-03. The origins are the values of write_gate.Origins, written out here
# so that this module loads without Django. A test compares the two.
_MAKER_BY_ORIGIN = {
    'admin-ui': PERSON,
    'external-api': PERSON,
    'direct': VERTAIR,
    'rollup': VERTAIR,
    'jira-webhook': OUTSIDE_TOOL,
}


def maker_of(origin: str) -> str:
    """The maker of a move by the origin of its write (REQ-03). The maker
    never comes from the actor. An unknown origin raises ValueError."""
    try:
        return _MAKER_BY_ORIGIN[origin]
    except (KeyError, TypeError):
        raise ValueError(f'unknown origin: {origin!r}') from None


def _leaves_fit(move: Move, old: Optional[str]) -> bool:
    if move.leaves in (ANY_STATUS, OPEN):
        # A status that the vocabulary does not know fits both groups, also
        # when the row has an exception (REQ-05).
        if old is None:
            return True
        if old in move.leaves_out:
            return False
        return move.leaves == ANY_STATUS or old not in ENDED
    return old is not None and old in move.leaves


def _to_fits(move: Move, new: Optional[str]) -> bool:
    return move.to == ANY_STATUS or move.to == new


def fitting_rows(kind: str, old: Optional[str], new: Optional[str], maker: Optional[str] = None, *,
                 moves=None) -> tuple:
    """The rows that fit a move of an item of `kind` from `old` to `new`.
    `old` and `new` are standard statuses; `old` is None for a status that
    the vocabulary does not know. Without a maker, the rows of every maker
    count. Reads the module's MOVES at each call when `moves` is None."""
    rows = MOVES if moves is None else moves
    return tuple(
        move for move in rows
        if kind in move.kinds
        and (maker is None or move.maker == maker)
        and _leaves_fit(move, old)
        and _to_fits(move, new)
    )


def conditions_of(move: Move, kind: str) -> tuple:
    """The names of the conditions of `move` for an item of `kind`: the
    row's conditions, then those of the kind."""
    return tuple(move.conditions) + tuple(move.kind_conditions.get(kind, ()))


def may_move(kind: str, old: Optional[str], new: Optional[str], maker: str) -> bool:
    """True when the two statuses are the same standard status, or when a
    row of this maker fits (REQ-05)."""
    return old == new or bool(fitting_rows(kind, old, new, maker))


def anyone_may_move(kind: str, old: Optional[str], new: Optional[str], maker: str) -> bool:
    """The earlier look: True when the two statuses are the same, or when a
    row of a person or of Vertair fits, or when `maker` is the outside tool
    and its row fits."""
    if old == new:
        return True
    if fitting_rows(kind, old, new, PERSON) or fitting_rows(kind, old, new, VERTAIR):
        return True
    return maker == OUTSIDE_TOOL and bool(fitting_rows(kind, old, new, OUTSIDE_TOOL))


_MAKER_WORDS = {PERSON: 'a person', VERTAIR: 'Vertair itself', OUTSIDE_TOOL: 'the outside tool'}

_KIND_WORDS = {
    S: 'a story',
    P: 'a part of a story',
    T: 'a task or a bug',
    R: 'a release',
    D: 'a decision',
    A: 'an approval',
}


def _item_words(item_type: Optional[str], kind: str) -> str:
    if kind == T:
        if item_type == 'bug':
            return 'a bug'
        if item_type == 'task':
            return 'a task'
        return 'an item without a path of its own'
    return _KIND_WORDS[kind]


def refusal_text(item_type: Optional[str], kind: str, old: Optional[str], new: Optional[str], maker: str) -> str:
    """The reason of a refused move (REQ-04). `old` and `new` are the
    statuses as they are stored."""
    return (f'This move is not allowed: {_MAKER_WORDS[maker]} cannot move '
            f'{_item_words(item_type, kind)} from "{old}" to "{new}".')


def _quoted(statuses, joiner: str) -> str:
    return joiner.join(f'"{status}"' for status in statuses)


def _join_items(words: list) -> str:
    if len(words) == 1:
        return words[0]
    return ', '.join(words[:-1]) + ' or ' + words[-1]


def _start_words(move: Move) -> str:
    if move.leaves in (ANY_STATUS, OPEN):
        text = 'any status' if move.leaves == ANY_STATUS else 'any open status'
        if move.leaves_out:
            text += ' except ' + _quoted(move.leaves_out, ' and ')
        return text
    return _quoted(move.leaves, ' or ')


def _target_words(move: Move) -> str:
    return 'any status' if move.to == ANY_STATUS else f'"{move.to}"'


def full_sentence(move: Move) -> str:
    """The full sentence of a row (REQ-12): maker, "moves", items, "from",
    start, "to", target, a full stop, and the row's sentence."""
    maker = _MAKER_WORDS[move.maker]
    maker = maker[0].upper() + maker[1:]
    if move.id == 'outside-tool':
        items = 'any item but an approval'
    else:
        # "A task or a bug" counts as two items, so that three kinds read
        # "a story, a part of a story, a task or a bug".
        words = []
        for kind in move.kinds:
            words.extend(('a task', 'a bug') if kind == T else (_KIND_WORDS[kind],))
        items = _join_items(words)
    return f'{maker} moves {items} from {_start_words(move)} to {_target_words(move)}. {move.sentence}'


def _table_faults() -> list:
    """The faults of the table's rows that need no import: a repeated id, an
    unknown kind, status or maker, and an unknown condition. Each fault is a
    sentence that names the row's id and the value."""
    faults = []
    known_conditions = {condition.name for condition in CONDITIONS}
    seen = set()
    for move in MOVES:
        if move.id in seen:
            faults.append(f'the id "{move.id}" stands on more than one row')
        seen.add(move.id)
        for kind in move.kinds:
            if kind not in KINDS:
                faults.append(f'the row "{move.id}" names the unknown kind "{kind}"')
        if isinstance(move.leaves, tuple):
            for status in move.leaves:
                if status not in STATUSES:
                    faults.append(f'the row "{move.id}" leaves the unknown status "{status}"')
        elif move.leaves not in (ANY_STATUS, OPEN):
            faults.append(f'the row "{move.id}" leaves the unknown status "{move.leaves}"')
        for status in move.leaves_out:
            if status not in STATUSES:
                faults.append(f'the row "{move.id}" leaves out the unknown status "{status}"')
        if move.to != ANY_STATUS and move.to not in STATUSES:
            faults.append(f'the row "{move.id}" moves to the unknown status "{move.to}"')
        if move.maker not in MAKERS:
            faults.append(f'the row "{move.id}" names the unknown maker "{move.maker}"')
        for kind, names in move.kind_conditions.items():
            if kind not in KINDS:
                faults.append(f'the row "{move.id}" names the unknown kind "{kind}" for its further conditions')
        for name in _named_conditions(move):
            if name not in known_conditions:
                faults.append(f'the row "{move.id}" names the unknown condition "{name}"')
    return faults


def _named_conditions(move: Move) -> tuple:
    """Every condition a row names: its own, then those of each kind."""
    names = list(move.conditions)
    for extra in move.kind_conditions.values():
        names.extend(extra)
    return tuple(names)


def _function_fault(dotted: str) -> Optional[str]:
    """None when the module of `dotted` imports and holds the function, or
    else what is wrong."""
    import importlib

    module_name, _, function_name = dotted.rpartition('.')
    if not module_name:
        return f'"{dotted}" names no module'
    try:
        module = importlib.import_module(module_name)
    except Exception as error:  # noqa: BLE001 — any failure of the import is a fault of the table
        return f'the module "{module_name}" of "{dotted}" cannot be imported: {error}'
    if not callable(getattr(module, function_name, None)):
        return f'the function "{function_name}" of "{dotted}" does not exist'
    return None


def check_table() -> None:
    """The check at the start (REQ-06). Raises ImproperlyConfigured when a
    row repeats an id, or names an unknown kind, status, maker or condition,
    or when a condition that a row names has a function whose module does not
    import or that does not exist there. The message names the row's id and
    the value, and for a function also the condition. Reads the module's
    MOVES and CONDITIONS at each call, and never the database."""
    from django.core.exceptions import ImproperlyConfigured

    faults = _table_faults()
    by_name = {condition.name: condition for condition in CONDITIONS}
    checked = {}
    for move in MOVES:
        for name in _named_conditions(move):
            condition = by_name.get(name)
            if condition is None:
                continue  # Already a fault above.
            for dotted in condition.functions:
                if dotted not in checked:
                    checked[dotted] = _function_fault(dotted)
                if checked[dotted] is not None:
                    faults.append(f'the row "{move.id}" names the condition "{name}", '
                                  f'and {checked[dotted]}')
    if faults:
        raise ImproperlyConfigured('The table of moves (workitems/moves.py) is wrong: ' + '; '.join(faults) + '.')

"""
Work-item paths REQ-01, REQ-03, REQ-04, REQ-05, REQ-06, REQ-07, REQ-11 and
REQ-12: the table of moves in `workitems/moves.py`, its functions, the check
at the start and the fingerprints of the conditions.

The expected table below is typed a second time from the specification and
is never read from the module. Nothing in Core calls the table yet, so these
tests need no database.
"""

from __future__ import annotations

import dataclasses

import pytest
from django.apps import apps
from django.core.exceptions import ImproperlyConfigured

from tests import work_item_move_fingerprints as fingerprints
from tests import work_item_scenarios
# The five modules of scenarios, imported as modules and not their test
# functions, so that pytest runs no scenario twice. Importing them fills
# `work_item_scenarios.SCENARIOS`.
from tests import test_work_item_moves_by_core as _scenarios_by_core  # noqa: F401
from tests import test_work_item_moves_by_core_acts as _scenarios_by_core_acts  # noqa: F401
from tests import test_work_item_moves_by_dispatcher as _scenarios_by_dispatcher  # noqa: F401
from tests import test_work_item_moves_by_hand as _scenarios_by_hand  # noqa: F401
from tests import test_work_item_moves_by_person as _scenarios_by_person  # noqa: F401
from workitems import acceptance, moves, status_vocabulary, write_gate

KIND_LETTERS = {'S': 'story', 'P': 'part', 'T': 'task', 'R': 'release', 'D': 'decision', 'A': 'approval'}

ANY = 'any status'
OPEN = 'open'
PERSON, VERTAIR, OUTSIDE = 'person', 'vertair', 'outside-tool'

# (id, kinds, leaves, leaves_out, to, maker, conditions, kind_conditions)
EXPECTED = (
    ('hand-task', 'T', ANY, (), ANY, PERSON, ('blockers-done', 'audit-verdict'), {}),
    ('hand-part', 'P', ANY, (), ANY, PERSON, ('blockers-done', 'audit-verdict'), {}),
    ('hand-story', 'S', ANY, (), ANY, PERSON,
     ('story-fields', 'blockers-done', 'accepted-by-person', 'audit-verdict'), {}),
    ('hand-release', 'R', ANY, (), ANY, PERSON, ('release-state', 'blockers-done'), {}),
    ('hand-decision', 'D', ANY, (), ANY, PERSON, ('blockers-done', 'decision-can-close'), {}),
    ('story-accepted', 'S', ('in-review',), (), 'done', PERSON, ('criteria-decided',), {}),
    ('story-rejected', 'S', ('in-review',), (), 'in-progress', PERSON, ('criteria-decided',), {}),
    ('release-requested', 'R', ('proposed',), (), 'in-progress', PERSON, (), {}),
    ('release-cancelled', 'R', ANY, (), 'cancelled', PERSON, ('release-state',), {}),
    ('release-approved', 'R', ('in-review',), (), 'done', PERSON, ('candidate-approvable',), {}),
    ('decision-marked-done', 'D', OPEN, (), 'done', PERSON, ('answer-exists', 'decision-can-close'), {}),
    ('approval-given', 'A', ('ready',), (), 'done', PERSON, ('approval-answer',), {}),
    ('approval-sent-back', 'A', ('ready',), (), 'cancelled', PERSON, ('approval-answer',), {}),
    ('work-resumed', 'SPT', ANY, (), 'ready', PERSON, ('is-parked', 'story-fields', 'blockers-done'), {}),
    ('check-run-again', 'S', ('done', 'cancelled', 'failed'), (), 'ready', PERSON,
     ('check-ended', 'blockers-done'), {}),
    ('draft-sent-back', 'T', ('done', 'needs-clarification', 'failed', 'cancelled'), (), 'ready', PERSON,
     ('blockers-done',), {}),
    ('draft-answered', 'T', OPEN, (), 'done', PERSON, (), {}),

    ('parts-finished', 'PT', ANY, (), 'done', VERTAIR, ('parts-done', 'audit-verdict'), {}),
    ('story-parts-finished', 'S', OPEN, ('in-review',), 'in-review', VERTAIR, ('parts-done',), {}),
    ('story-check-passed', 'S', OPEN, ('in-review',), 'in-review', VERTAIR, ('beta-check-passed',), {}),
    ('blockers-finished', 'SPTRD', ('waiting-on-dependency',), (), 'ready', VERTAIR, ('blockers-done',), {}),
    ('decision-answer-recorded', 'PT', ('proposed',), (), 'ready', VERTAIR, (), {}),
    ('part-on-beta', 'P', OPEN, (), 'done', VERTAIR, ('runs-on-beta',), {}),
    ('work-on-beta', 'ST', OPEN, (), 'in-review', VERTAIR, ('runs-on-beta', 'story-fields'), {}),
    ('candidate-built', 'R', ('in-progress',), (), 'in-review', VERTAIR, (), {}),
    ('candidate-refused', 'R', ('in-progress',), (), 'proposed', VERTAIR, (), {}),
    ('pass-refused', 'T', OPEN, (), 'cancelled', VERTAIR, (), {}),
    ('audit-passed', 'T', OPEN, (), 'done', VERTAIR, ('audit-verdict',), {}),
    ('pass-recorded', 'T', OPEN, (), 'done', VERTAIR, ('audit-verdict',), {}),
    ('split-refused', 'SPT', ANY, (), 'needs-clarification', VERTAIR, ('story-fields',), {}),
    ('split-off', 'PT', ('proposed', 'waiting-on-dependency'), (), 'ready', VERTAIR, ('blockers-done',), {}),

    ('work-started', 'SPT', ('ready',), (), 'in-progress', VERTAIR, (), {}),
    ('work-started-again', 'SPT', ANY, (), 'in-progress', VERTAIR, ('story-fields',), {}),
    ('agent-asks', 'SPT', ANY, (), 'needs-clarification', VERTAIR, ('story-fields',), {}),
    ('blocker-ended', 'SPTRD', ('ready', 'waiting-on-dependency'), (), 'needs-clarification', VERTAIR,
     ('story-fields',), {}),
    ('work-stuck', 'SPT', ANY, ('done', 'cancelled'), 'needs-clarification', VERTAIR, ('story-fields',), {}),
    ('corrections-go-on', 'SPT', ('needs-clarification',), (), 'in-progress', VERTAIR, ('is-parked',), {}),
    ('usage-limit', 'SPT', ANY, (), 'ready', VERTAIR, ('story-fields', 'blockers-done'), {}),
    ('work-failed', 'SPT', ANY, (), 'failed', VERTAIR, ('story-fields',), {}),
    ('work-stopped', 'SPT', ANY, (), 'cancelled', VERTAIR, (), {}),
    ('draft-finished', 'PT', ANY, ('done', 'cancelled'), 'done', VERTAIR, ('audit-verdict',), {}),
    ('decision-closed', 'D', ANY, (), 'done', VERTAIR, ('decision-can-close',), {}),
    ('decision-sent-back', 'D', OPEN, (), 'needs-clarification', VERTAIR, (), {}),
    ('decision-put-again', 'D', OPEN, (), 'cancelled', VERTAIR, (), {}),
    ('decision-answered', 'D', ('needs-clarification',), (), 'ready', VERTAIR, (), {}),
    ('correction-prepared', 'P', ('proposed',), (), 'ready', VERTAIR, ('blockers-done',), {}),
    ('check-prepared', 'S', ('proposed',), (), 'ready', VERTAIR, ('story-fields', 'blockers-done'), {}),
    ('check-finished', 'S', ANY, ('done',), 'done', VERTAIR,
     ('story-fields', 'accepted-by-person', 'audit-verdict'), {}),
    ('check-not-needed', 'S', ANY, ('done', 'cancelled'), 'cancelled', VERTAIR, (), {}),
    ('check-tried-again', 'S', ('failed', 'cancelled'), (), 'ready', VERTAIR, ('blockers-done',), {}),
    ('check-too-late', 'S', OPEN, (), 'failed', VERTAIR, ('story-fields',), {}),

    ('outside-tool', 'SPTRD', ANY, (), ANY, OUTSIDE, (), {}),
)

EXPECTED_CONDITIONS = (
    'story-fields', 'blockers-done', 'accepted-by-person', 'audit-verdict', 'release-state',
    'criteria-decided', 'candidate-approvable', 'answer-exists', 'approval-answer', 'parts-done',
    'beta-check-passed', 'runs-on-beta', 'is-parked', 'check-ended', 'decision-can-close',
)

EXPECTED_STARTS = (
    ('ST', ('proposed',)),
    ('P', ('proposed', 'waiting-on-dependency')),
    ('R', ('proposed',)),
    ('D', ('ready',)),
    ('A', ('ready',)),
)


def kinds(letters):
    return tuple(KIND_LETTERS[letter] for letter in letters)


def row(move_id):
    return next(move for move in moves.MOVES if move.id == move_id)


def test_the_table_has_52_rows_and_15_conditions_and_no_repeated_id():
    assert len(moves.MOVES) == 52
    assert len(moves.CONDITIONS) == 15
    ids = [move.id for move in moves.MOVES]
    assert len(ids) == len(set(ids))
    names = [condition.name for condition in moves.CONDITIONS]
    assert len(names) == len(set(names))


def test_the_table_is_the_table_of_the_specification():
    actual = tuple(
        (move.id, move.kinds, move.leaves, move.leaves_out, move.to, move.maker, move.conditions,
         move.kind_conditions)
        for move in moves.MOVES
    )
    expected = tuple(
        (move_id, kinds(letters), leaves, leaves_out, to, maker, conditions, kind_conditions)
        for move_id, letters, leaves, leaves_out, to, maker, conditions, kind_conditions in EXPECTED
    )
    assert [r[0] for r in actual] == [r[0] for r in expected]
    for got, want in zip(actual, expected):
        assert got == want, got[0]


def test_the_conditions_are_the_conditions_of_the_specification():
    assert tuple(condition.name for condition in moves.CONDITIONS) == EXPECTED_CONDITIONS
    by_name = {condition.name: condition for condition in moves.CONDITIONS}
    assert by_name['decision-can-close'].functions == ('library.decision_state.done_refusal',)
    assert by_name['blockers-done'].functions == (
        'workitems.store._validate_transition', 'workitems.store._unblock_dependents')
    assert by_name['is-parked'].functions == ('workitems.parking.resume', 'workitems.parking.unpark')
    for condition in moves.CONDITIONS:
        assert condition.functions and condition.sentence


def test_every_row_names_only_known_kinds_statuses_makers_and_conditions():
    names = {condition.name for condition in moves.CONDITIONS}
    for move in moves.MOVES:
        assert move.kinds and set(move.kinds) <= set(moves.KINDS), move.id
        assert move.maker in (moves.PERSON, moves.VERTAIR, moves.OUTSIDE_TOOL), move.id
        if isinstance(move.leaves, tuple):
            assert set(move.leaves) <= set(moves.STATUSES), move.id
            assert not move.leaves_out, move.id
        else:
            assert move.leaves in (moves.ANY_STATUS, moves.OPEN), move.id
        assert set(move.leaves_out) <= set(moves.STATUSES), move.id
        assert move.to == moves.ANY_STATUS or move.to in moves.STATUSES, move.id
        assert set(move.conditions) <= names, move.id
        for kind, extra in move.kind_conditions.items():
            assert kind in move.kinds, move.id
            assert set(extra) <= names, move.id
        assert move.sentence, move.id


def test_the_starts():
    assert tuple((start.kinds, start.statuses) for start in moves.STARTS) == tuple(
        (kinds(letters), statuses) for letters, statuses in EXPECTED_STARTS)


def test_the_constants_match_the_vocabulary():
    assert moves.KINDS == ('story', 'part', 'task', 'release', 'decision', 'approval')
    assert moves.STATUSES == status_vocabulary.MINIMUM_STATUSES
    assert moves.ENDED == status_vocabulary.TERMINAL_STATUSES
    assert (moves.PERSON, moves.VERTAIR, moves.OUTSIDE_TOOL) == ('person', 'vertair', 'outside-tool')
    assert (moves.ANY_STATUS, moves.OPEN) == ('any status', 'open')


@pytest.mark.parametrize('item_type, parent_type, kind', [
    ('release', None, 'release'),
    ('decision', 'story', 'decision'),
    ('approval', None, 'approval'),
    ('story', None, 'story'),
    ('story', 'story', 'story'),
    ('bug', 'story', 'part'),
    ('bug', None, 'task'),
    ('task', 'story', 'part'),
    ('task', 'task', 'task'),
    ('invented-type', None, 'task'),
    ('invented-type', 'story', 'part'),
    ('release', 'story', 'release'),
])
def test_kind_of(item_type, parent_type, kind):
    assert moves.kind_of(item_type, parent_type) == kind


@pytest.mark.parametrize('origin, maker', [
    (write_gate.Origins.ADMIN_UI, 'person'),
    (write_gate.Origins.EXTERNAL_API, 'person'),
    (write_gate.Origins.DIRECT, 'vertair'),
    (write_gate.Origins.ROLLUP, 'vertair'),
    (write_gate.Origins.JIRA_WEBHOOK, 'outside-tool'),
])
def test_maker_of_each_origin(origin, maker):
    assert moves.maker_of(origin) == maker


def test_maker_of_knows_every_origin():
    origins = {value for key, value in vars(write_gate.Origins).items() if key.isupper()}
    for origin in origins:
        moves.maker_of(origin)


@pytest.mark.parametrize('origin', ['no-such-origin', None, 'product-owner'])
def test_maker_of_an_unknown_origin_raises(origin):
    with pytest.raises(ValueError):
        moves.maker_of(origin)


def test_a_removed_status_fits_any_status_and_open():
    # `old` is None: the vocabulary does not know the item's status.
    ids = {move.id for move in moves.fitting_rows('task', None, 'ready', 'person')}
    assert 'hand-task' in ids
    ids = {move.id for move in moves.fitting_rows('part', None, 'done', 'vertair')}
    assert {'parts-finished', 'part-on-beta', 'draft-finished'} <= ids
    ids = {move.id for move in moves.fitting_rows('story', None, 'in-review', 'vertair')}
    assert {'story-parts-finished', 'story-check-passed', 'work-on-beta'} <= ids
    # A row that names statuses never fits an unknown status.
    assert 'work-started' not in {move.id for move in moves.fitting_rows('task', None, 'in-progress')}


def test_a_group_with_an_exception():
    def fits(move_id, old):
        return move_id in {move.id for move in moves.fitting_rows('story', old, 'in-review', 'vertair')}
    assert fits('story-parts-finished', 'in-progress')
    assert not fits('story-parts-finished', 'in-review')
    assert not fits('story-parts-finished', 'done')

    def stuck(old):
        return 'work-stuck' in {move.id for move in moves.fitting_rows('task', old, 'needs-clarification')}
    assert stuck('in-progress')
    assert stuck('failed')
    assert not stuck('done')
    assert not stuck('cancelled')
    assert stuck(None)


def test_fitting_rows_without_a_maker_counts_every_maker():
    ids = {move.id for move in moves.fitting_rows('release', 'in-progress', 'in-review')}
    assert {'hand-release', 'candidate-built', 'outside-tool'} <= ids
    assert 'candidate-built' not in {move.id for move in moves.fitting_rows('release', 'in-progress', 'in-review',
                                                                           'person')}


def test_fitting_rows_reads_the_table_at_each_call(monkeypatch):
    assert moves.may_move('release', 'in-progress', 'in-review', 'vertair')
    monkeypatch.setattr(moves, 'MOVES', tuple(move for move in moves.MOVES if move.id != 'candidate-built'))
    assert not moves.may_move('release', 'in-progress', 'in-review', 'vertair')
    only = (row('work-started'),)
    assert moves.fitting_rows('task', 'ready', 'in-progress', moves=only) == only


def test_conditions_of_adds_the_conditions_of_the_kind():
    move = dataclasses.replace(row('parts-finished'), kind_conditions={'task': ('blockers-done',)})
    assert moves.conditions_of(move, 'part') == ('parts-done', 'audit-verdict')
    assert moves.conditions_of(move, 'task') == ('parts-done', 'audit-verdict', 'blockers-done')


def test_may_move():
    assert moves.may_move('task', 'ready', 'ready', 'vertair')
    assert not moves.may_move('task', 'ready', 'assigned', 'vertair')
    assert moves.may_move('task', 'ready', 'assigned', 'person')
    assert moves.may_move('task', 'ready', 'in-progress', 'vertair')
    assert not moves.may_move('approval', 'ready', 'done', 'vertair')
    for old in moves.STATUSES:
        for new in moves.STATUSES:
            assert moves.may_move('task', old, new, 'person')
            assert moves.may_move('story', old, new, 'outside-tool')


def test_anyone_may_move_and_the_outside_tool():
    # Approval from "done" to "in-progress": no row fits, the outside tool's included.
    assert not moves.may_move('approval', 'done', 'in-progress', 'person')
    assert not moves.anyone_may_move('approval', 'done', 'in-progress', 'person')
    assert not moves.anyone_may_move('approval', 'done', 'in-progress', 'vertair')
    assert not moves.anyone_may_move('approval', 'done', 'in-progress', 'outside-tool')
    assert moves.anyone_may_move('decision', 'done', 'in-progress', 'outside-tool')
    # A row of a person fits whatever the maker.
    assert moves.anyone_may_move('task', 'ready', 'assigned', 'vertair')
    assert moves.anyone_may_move('approval', 'done', 'done', 'vertair')


@pytest.mark.parametrize('item_type, kind, maker, text', [
    ('task', 'task', 'vertair',
     'This move is not allowed: Vertair itself cannot move a task from "ready" to "assigned".'),
    ('bug', 'task', 'vertair',
     'This move is not allowed: Vertair itself cannot move a bug from "ready" to "assigned".'),
    ('invented-type', 'task', 'person',
     'This move is not allowed: a person cannot move an item without a path of its own from "ready" to "assigned".'),
    ('bug', 'part', 'vertair',
     'This move is not allowed: Vertair itself cannot move a part of a story from "ready" to "assigned".'),
    ('story', 'story', 'outside-tool',
     'This move is not allowed: the outside tool cannot move a story from "ready" to "assigned".'),
    ('release', 'release', 'vertair',
     'This move is not allowed: Vertair itself cannot move a release from "ready" to "assigned".'),
    ('decision', 'decision', 'vertair',
     'This move is not allowed: Vertair itself cannot move a decision from "ready" to "assigned".'),
    ('approval', 'approval', 'person',
     'This move is not allowed: a person cannot move an approval from "ready" to "assigned".'),
])
def test_refusal_text(item_type, kind, maker, text):
    assert moves.refusal_text(item_type, kind, 'ready', 'assigned', maker) == text


def test_refusal_text_shows_statuses_as_stored():
    assert moves.refusal_text('task', 'task', 'testing', 'assigned', 'vertair') == (
        'This move is not allowed: Vertair itself cannot move a task from "testing" to "assigned".')


def test_full_sentence_of_a_row_narrowed_to_a_part():
    narrowed = dataclasses.replace(row('blockers-finished'), kinds=('part',))
    assert moves.full_sentence(narrowed) == (
        'Vertair itself moves a part of a story from "waiting-on-dependency" to "ready". '
        'Every item that this one waited for is done.')


def test_full_sentence_names_every_kind_and_group():
    assert moves.full_sentence(row('blockers-finished')) == (
        'Vertair itself moves a story, a part of a story, a task, a bug, a release or a decision '
        'from "waiting-on-dependency" to "ready". Every item that this one waited for is done.')
    assert moves.full_sentence(row('work-stuck')).startswith(
        'Vertair itself moves a story, a part of a story, a task or a bug '
        'from any status except "done" and "cancelled" to "needs-clarification". ')
    assert moves.full_sentence(row('story-parts-finished')).startswith(
        'Vertair itself moves a story from any open status except "in-review" to "in-review". ')
    assert moves.full_sentence(row('hand-task')) == (
        'A person moves a task or a bug from any status to any status. '
        'A person can set any status of a task or a bug by hand.')
    assert moves.full_sentence(row('outside-tool')) == (
        'The outside tool moves any item but an approval from any status to any status. '
        'Where an outside tool records the status, Core follows that tool.')
    assert moves.full_sentence(row('split-off')).startswith(
        'Vertair itself moves a part of a story, a task or a bug '
        'from "proposed" or "waiting-on-dependency" to "ready". ')


# REQ-06 — the check at the start

def replaced(move_id, **changes):
    """The table with the row `move_id` changed."""
    return tuple(dataclasses.replace(move, **changes) if move.id == move_id else move for move in moves.MOVES)


def refusal(start=moves.check_table) -> str:
    with pytest.raises(ImproperlyConfigured) as raised:
        start()
    return str(raised.value)


def start_of_core():
    apps.get_app_config('workitems').ready()


def test_the_shipped_table_passes_the_check():
    assert moves.check_table() is None
    start_of_core()


def test_a_row_with_an_unknown_condition_stops_the_start_of_core(monkeypatch):
    monkeypatch.setattr(moves, 'MOVES', replaced('work-started', conditions=('no-such-condition',)))
    text = refusal(start_of_core)
    assert 'work-started' in text
    assert 'no-such-condition' in text


def test_a_condition_whose_function_is_taken_away_stops_the_start_of_core(monkeypatch):
    monkeypatch.delattr(acceptance, 'done_refusal')
    text = refusal(start_of_core)
    assert 'hand-story' in text
    assert 'accepted-by-person' in text
    assert 'workitems.acceptance.done_refusal' in text


def test_a_condition_whose_module_cannot_be_imported_stops_the_check(monkeypatch):
    monkeypatch.setattr(moves, 'CONDITIONS', moves.CONDITIONS + (
        moves.Condition('no-module', ('workitems.no_such_module.refusal',), 'Nothing.'),))
    monkeypatch.setattr(moves, 'MOVES', replaced('work-started', conditions=('no-module',)))
    text = refusal()
    assert 'work-started' in text
    assert 'no-module' in text
    assert 'workitems.no_such_module' in text


def test_a_repeated_id_stops_the_check(monkeypatch):
    monkeypatch.setattr(moves, 'MOVES', moves.MOVES + (dataclasses.replace(row('hand-task')),))
    assert '"hand-task"' in refusal()


@pytest.mark.parametrize('changes, value', [
    ({'kinds': ('task', 'epic')}, 'epic'),
    ({'leaves': ('ready', 'testing')}, 'testing'),
    ({'leaves': 'every status'}, 'every status'),
    ({'leaves': moves.ANY_STATUS, 'leaves_out': ('testing',)}, 'testing'),
    ({'to': 'testing'}, 'testing'),
    ({'maker': 'product-owner'}, 'product-owner'),
    ({'conditions': ('blockers-done', 'no-such-condition')}, 'no-such-condition'),
    ({'kind_conditions': {'task': ('no-such-condition',)}}, 'no-such-condition'),
    ({'kind_conditions': {'epic': ('story-fields',)}}, 'epic'),
])
def test_each_fault_of_a_row_stops_the_check(monkeypatch, changes, value):
    monkeypatch.setattr(moves, 'MOVES', replaced('work-started', **changes))
    text = refusal()
    assert '"work-started"' in text
    assert f'"{value}"' in text


# REQ-11 — a changed condition

def rows_naming(name) -> list:
    return [move for move in moves.MOVES
            if name in move.conditions or any(name in extra for extra in move.kind_conditions.values())]


def stale_fingerprints(values) -> list:
    """One message for each function of each condition whose code no longer
    has its value in `values`."""
    messages = []
    for condition in moves.CONDITIONS:
        for dotted in condition.functions:
            present = fingerprints.fingerprint(dotted)
            if values.get(dotted) == present:
                continue
            lines = [f'The code of {dotted}, a function of the condition "{condition.name}", changed.',
                     f'The condition says: {condition.sentence}',
                     'The rows that name it say:']
            lines += [f'  {move.id}: {moves.full_sentence(move)}' for move in rows_naming(condition.name)]
            lines += ['Read these sentences, correct them where needed, and renew the values with:',
                      f'  {fingerprints.COMMAND}']
            messages.append('\n'.join(lines))
    return messages


def test_the_code_of_every_condition_has_its_fingerprint():
    messages = stale_fingerprints(fingerprints.FINGERPRINTS)
    assert not messages, '\n\n'.join(messages)


def test_every_function_of_a_condition_has_a_fingerprint_and_no_other():
    assert set(fingerprints.FINGERPRINTS) == set(fingerprints.functions(moves.CONDITIONS))


def test_a_changed_fingerprint_names_the_sentences_and_the_command():
    values = dict(fingerprints.FINGERPRINTS, **{'workitems.acceptance.done_refusal': '0' * 64})
    messages = stale_fingerprints(values)
    assert len(messages) == 1
    message = messages[0]
    by_name = {condition.name: condition for condition in moves.CONDITIONS}
    assert 'workitems.acceptance.done_refusal' in message
    assert by_name['accepted-by-person'].sentence in message
    assert row('hand-story').sentence in message
    assert row('check-finished').sentence in message
    assert fingerprints.COMMAND in message


def test_the_fingerprint_of_a_missing_function_raises():
    with pytest.raises(LookupError):
        fingerprints.fingerprint('workitems.acceptance.no_such_function')
    with pytest.raises(LookupError):
        fingerprints.fingerprint('workitems.no_such_module.done_refusal')


# REQ-11 — no gap

def gaps(table, scenarios) -> tuple:
    """The gaps between a table of moves and the scenarios: first the pairs
    (row id, kind) of the table that no scenario shows, then the scenarios
    whose row does not exist or whose row does not name their kind. Each list
    keeps the order of its source and names each pair once."""
    named = {(move.id, kind) for move in table for kind in move.kinds}
    shown = set(scenarios)
    missing = list(dict.fromkeys(
        (move.id, kind) for move in table for kind in move.kinds if (move.id, kind) not in shown))
    unknown = list(dict.fromkeys(pair for pair in scenarios if tuple(pair) not in named))
    return missing, unknown


def assert_no_gap():
    """The check of "No gap", on the module's table as it is at the call."""
    missing, unknown = gaps(moves.MOVES, work_item_scenarios.SCENARIOS)
    lines = [f'  the row "{row_id}" has no scenario for the kind "{kind}"' for row_id, kind in missing]
    lines += [f'  a scenario shows the row "{row_id}" for the kind "{kind}", '
              'and the table has no such row or the row does not name that kind' for row_id, kind in unknown]
    assert not lines, 'The table of moves and its scenarios do not agree:\n' + '\n'.join(lines)


def test_every_row_and_kind_has_a_scenario_and_every_scenario_a_row():
    assert work_item_scenarios.SCENARIOS, 'no module of scenarios was imported'
    assert gaps(moves.MOVES, work_item_scenarios.SCENARIOS) == ([], [])
    assert_no_gap()


def test_gaps_finds_a_row_without_a_scenario():
    added = moves.Move('row-without-scenario', ('task', 'part'), ('ready',), 'done', moves.VERTAIR,
                       'A row that no scenario shows.')
    assert gaps(moves.MOVES + (added,), work_item_scenarios.SCENARIOS) == (
        [('row-without-scenario', 'task'), ('row-without-scenario', 'part')], [])


def test_gaps_finds_a_scenario_without_a_row():
    scenarios = list(work_item_scenarios.SCENARIOS) + [('no-such-row', 'task'), ('work-started', 'release')]
    assert gaps(moves.MOVES, scenarios) == ([], [('no-such-row', 'task'), ('work-started', 'release')])


def test_a_row_added_without_a_scenario_makes_the_run_fail(monkeypatch):
    added = moves.Move('row-without-scenario', ('task',), ('ready',), 'done', moves.VERTAIR,
                       'A row that no scenario shows.')
    monkeypatch.setattr(moves, 'MOVES', moves.MOVES + (added,))
    with pytest.raises(AssertionError) as raised:
        assert_no_gap()
    assert 'the row "row-without-scenario" has no scenario for the kind "task"' in str(raised.value)


def test_a_scenario_without_a_row_makes_the_run_fail(monkeypatch):
    monkeypatch.setattr(work_item_scenarios, 'SCENARIOS',
                        list(work_item_scenarios.SCENARIOS) + [('no-such-row', 'task')])
    with pytest.raises(AssertionError) as raised:
        assert_no_gap()
    assert 'a scenario shows the row "no-such-row" for the kind "task"' in str(raised.value)

"""
decision-status.md REQ-11, decisions from before the upgrade: the command
``manage.py send_back_answered_decisions [--apply <decision id>...]``, run
through Django's ``call_command`` over rows that Core's own store functions
wrote.

The seed holds one decision of each kind that REQ-11 names, and one whose
record task still runs.
"""

from __future__ import annotations

import uuid
from io import StringIO

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from library import decision_state
from tests.test_library_app_support import lib
from tests.test_library_decision_done import blocked_by, close, snapshot
from tests.test_library_decisions import re_present, read_decision, record_answer
from tests.test_library_work_item import new_decision, person, set_status, status_of
from workitems import store
from workitems.models import WorkItem, WorkItemHistory

__all__ = ['lib']

COMMAND = 'send_back_answered_decisions'


def run(*args) -> tuple[list[str], list[str]]:
    """The lines the command prints to stdout and to stderr."""
    out, err = StringIO(), StringIO()
    call_command(COMMAND, *args, stdout=out, stderr=err)
    return out.getvalue().splitlines(), err.getvalue().splitlines()


def refused_run(*args) -> tuple[list[str], list[str]]:
    """As ``run``, for a run that ends with an error."""
    out, err = StringIO(), StringIO()
    with pytest.raises(CommandError):
        call_command(COMMAND, *args, stdout=out, stderr=err)
    return out.getvalue().splitlines(), err.getvalue().splitlines()


def decision(question: str, answer: str | None = None, task_status: str = 'done') -> str:
    """A decision with one record task, asked with ``question``. With
    ``answer``, its assignee answered with that comment, which readied the
    record task, and the record task then moved to ``task_status``."""
    decision_id, [task] = new_decision()
    WorkItem.objects.filter(id=decision_id).update(display_name=question)
    if answer is not None:
        store.append_comment(decision_id, 'alice', answer)
        if task_status != 'ready':
            set_status(task, task_status)
    return decision_id


@pytest.fixture
def seed(lib):
    """One decision of each kind, by name, and Alice's client."""
    alice = person()
    kinds = {
        'closed': new_decision(status='done', task_statuses=('done',))[0],
        'unanswered': decision('Which port?'),
        'need_more_info': decision('Which store\nholds the record?', '4'),
        'settling': decision('Which queue?', '2. fits the budget\r\nand the team'),
        'recorded': decision('Which cache?', '1'),
        'own_answer': decision('How many containers?', 'Own answer: 2 containers at most'),
        're_presented': decision('Which region?', '4'),
        'running': decision('Which log?', '4', task_status='in-progress'),
    }
    record_answer(kinds['recorded'], chosen=1)
    re_present(kinds['re_presented'])
    return alice, kinds


def line(decision_id: str, question: str, answer: str) -> str:
    return f'{decision_id}\t{question}\t{answer}'


def test_req11_the_list_holds_the_two_answered_decisions_and_writes_nothing(seed):
    _alice, kinds = seed
    before = snapshot()

    out, err = run()

    assert out == [
        line(kinds['need_more_info'], 'Which store holds the record?', '4'),
        line(kinds['settling'], 'Which queue?', '2. fits the budget and the team'),
    ]
    assert err == []
    assert snapshot() == before


def test_req11_a_decision_whose_record_task_still_runs_is_not_listed_until_it_ends(seed):
    _alice, kinds = seed
    running = kinds['running']
    assert running not in ' '.join(run()[0])

    [task] = decision_state.record_tasks(running)
    set_status(str(task.id), 'done')

    assert line(running, 'Which log?', '4') in run()[0]


def test_req11_apply_sends_the_named_decision_back_and_its_item_still_waits(seed):
    alice, kinds = seed
    first, second = kinds['need_more_info'], kinds['settling']
    waiting = blocked_by(first, 'waiting-on-dependency')

    out, err = run('--apply', first)

    assert (out, err) == ([first], [])
    assert status_of(first) == 'needs-clarification'
    assert read_decision(alice, first)['outcome'] == 'with-the-asker'
    assert list(WorkItemHistory.objects.filter(work_item_id=first, field='status', new_value='needs-clarification')
                .values_list('old_value', 'actor')) == [('in-progress', 'upgrade:decision-status')]
    assert status_of(waiting) == 'waiting-on-dependency'
    # The second does not change, and its assignee closes it with "Mark done".
    assert status_of(second) == 'in-progress'
    assert read_decision(alice, second)['outcome'] == 'answer-taken'
    assert close(alice, second).status_code == 200
    assert status_of(second) == 'done'


def test_req11_a_second_run_prints_only_the_second_decision(seed):
    _alice, kinds = seed
    run('--apply', kinds['need_more_info'])

    out, _err = run()

    assert out == [line(kinds['settling'], 'Which queue?', '2. fits the budget and the team')]


@pytest.mark.parametrize('kind, reason', [
    ('closed', 'the decision is closed'),
    ('unanswered', 'the decision has no answer'),
    ('recorded', 'the decision has a record'),
    ('own_answer', 'the answer is an own answer'),
    ('re_presented', 'a later decision puts it again'),
    ('running', 'a record task of the decision has not ended as done'),
])
def test_req11_an_id_the_list_does_not_hold_is_refused_and_its_decision_does_not_change(seed, kind, reason):
    _alice, kinds = seed
    before = snapshot()

    out, err = refused_run('--apply', kinds[kind])

    assert out == []
    assert len(err) == 1 and err[0].startswith(f'{kinds[kind]}\t{reason}')
    assert snapshot() == before


def test_req11_a_decision_sent_back_once_is_refused_the_second_time(seed):
    _alice, kinds = seed
    first = kinds['need_more_info']
    run('--apply', first)
    before = snapshot()

    _out, err = refused_run('--apply', first)

    assert err == [f'{first}\tthe decision went back to the asker']
    assert snapshot() == before


def test_req11_text_that_is_no_uuid_and_an_unknown_id_are_refused_and_the_next_id_still_goes_back(seed):
    _alice, kinds = seed
    first, second = kinds['need_more_info'], kinds['settling']
    unknown = str(uuid.uuid4())

    out, err = refused_run('--apply', 'not-an-id', unknown, kinds['closed'], first)

    assert out == [first]
    assert err == ['not-an-id\tit is not a UUID', f'{unknown}\tno work item has this id',
                   f'{kinds["closed"]}\tthe decision is closed']
    assert status_of(first) == 'needs-clarification'
    assert status_of(second) == 'in-progress'


def test_req11_apply_needs_at_least_one_id(seed):
    with pytest.raises(CommandError):
        call_command(COMMAND, '--apply', stdout=StringIO(), stderr=StringIO())

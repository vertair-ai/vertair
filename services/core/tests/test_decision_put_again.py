"""
decision-status.md REQ-06: a decision that is put again is cancelled by
itself, and the new decision takes over its ``blocks`` links, in the
transaction that writes the new decision's ``records`` link
(``store._create_link_core``). Both paths: the library's put
(``POST /api/decisions``) and the store's commands that the gateway sends for
an agent (``create``, ``createLink``).
"""

from __future__ import annotations

import threading
import uuid

import pytest

from tests.decision_support import send
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import committed_lib, csrf, lib
from tests.test_library_decision_put import (
    MORE_INFO_BLOCK, affects_links, counts, full_read, manager, open_blockers, pm_agents, put, put_body,
    put_decision, route,
)
from tests.test_library_decisions import listed
from tests.test_library_work_item import PROJECT, new_item, person, status_of
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from workitems import store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents']

AGENT_ACTOR = 'pm-drafting-agent'


# ------------------------------------------------------------------ helpers

def went_back_by_session(session, *, affects=None) -> str:
    """A decision put through the library whose answer settled nothing: its
    option 2 has a mark, and the answer names it."""
    earlier = put_decision(session, block=MORE_INFO_BLOCK, settlesNothing=[2],
                           **({'affects': affects} if affects else {}))
    store.append_comment(earlier, 'alice', '2. Need more info')
    assert status_of(earlier) == 'needs-clarification'
    return earlier


def agent_decision(*, re_presents: str | None = None, marks=None, parent: str | None = None) -> str:
    """A decision as the gateway writes it for an agent: the decision, its
    record task, then the ``records`` link, each as a command."""
    decision = str(uuid.uuid4())
    lines = [f'Question key: {uuid.uuid4()}'] + ([f'Re-presents: {re_presents}'] if re_presents else [])
    fields = {'settlesNothing': marks} if marks is not None else {}
    if parent:
        fields['parentId'] = parent
    send({'command': 'create', 'actor': AGENT_ACTOR, 'input': {
        'id': decision, 'project': PROJECT, 'type': 'task', 'status': 'ready', 'displayName': 'Which store?',
        'assigneeUser': 'alice', 'description': '\n'.join([*lines, MORE_INFO_BLOCK]), **fields}})
    task = str(uuid.uuid4())
    send({'command': 'create', 'actor': AGENT_ACTOR, 'input': {
        'id': task, 'project': PROJECT, 'type': 'task', 'status': 'proposed',
        'displayName': 'Record the answer: Which store?', 'assigneeAgentId': 'backend-agent'}})
    send({'command': 'createLink', 'actor': AGENT_ACTOR, 'fromWorkItemId': task, 'toWorkItemId': decision,
          'linkType': store.RECORDS_LINK_TYPE})
    return decision


def went_back_by_agent(*, parent: str | None = None) -> str:
    earlier = agent_decision(marks=[2], parent=parent)
    store.append_comment(earlier, 'alice', '2. Need more info')
    assert status_of(earlier) == 'needs-clarification'
    return earlier


def block(decision: str, item: str) -> None:
    store.create_link(decision, item, 'blocks', actor='tester')


def events(event_type: str) -> list[dict]:
    return [row.payload for row in OutboxEvent.objects.filter(event_type=event_type).order_by('created_at')]


def blockers_are_not_cancelled(item: str) -> bool:
    """ScrumMaster sends an item with a ``cancelled`` blocker to a person
    (``clarify``, admission.js); it reads the blockers as ``open_blockers``."""
    ids = {link['from_work_item_id'] for link in full_read(item)['links']
           if link['link_type'] == 'blocks' and link['to_work_item_id'] == item}
    return all(full_read(blocker)['status'] != 'cancelled' for blocker in ids)


def moves_to_ready(item: str) -> int:
    return WorkItemHistory.objects.filter(work_item_id=item, field='status', new_value='ready').count()


def described_decision(earlier: str) -> str:
    """A decision whose marker lines name ``earlier``, with no ``records``
    link yet."""
    later = str(uuid.uuid4())
    store.create_work_item({'id': later, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'displayName': 'Which store?', 'assigneeUser': 'alice',
                            'description': f'Question key: {uuid.uuid4()}\nRe-presents: {earlier}\n{MORE_INFO_BLOCK}'},
                           actor=AGENT_ACTOR)
    return later


# --------------------------------------------------- the step, on both paths

@pytest.mark.parametrize('path', ['library', 'agent'])
def test_req06_a_decision_that_went_back_is_cancelled_and_its_blocked_items_move(lib, pm_agents, path):
    alice = person()
    session = manager()
    ready, waiting = new_item(status='ready'), new_item(status='waiting-on-dependency')
    earlier = went_back_by_session(session) if path == 'library' else went_back_by_agent()
    block(earlier, ready)
    block(earlier, waiting)

    if path == 'library':
        later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)
    else:
        later = agent_decision(re_presents=earlier)

    assert status_of(earlier) == 'cancelled'
    assert affects_links(earlier) == []
    assert affects_links(later) == [(ready, 'blocks'), (waiting, 'blocks')]
    assert (status_of(ready), status_of(waiting)) == ('ready', 'waiting-on-dependency')
    assert (open_blockers(ready), open_blockers(waiting)) == ([later], [later])
    assert blockers_are_not_cancelled(ready) and blockers_are_not_cancelled(waiting)
    assert earlier not in [entry['id'] for entry in listed(alice, '?state=open')]
    readied_before = moves_to_ready(waiting)

    # Closing the new one starts each item once.
    if path == 'library':
        assert route(alice, later, 'answer', {'option': 1}).status_code == 200
        assert route(alice, later, 'done', {}).status_code == 200
    else:
        store.append_comment(later, 'alice', '1')
        store.transition_status(later, 'done', actor='alice', origin=write_gate.Origins.ADMIN_UI)
    assert status_of(later) == 'done'
    assert (status_of(ready), status_of(waiting)) == ('ready', 'ready')
    assert moves_to_ready(waiting) == readied_before + 1
    assert (open_blockers(ready), open_blockers(waiting)) == ([], [])


def test_req06_the_actor_is_the_one_who_put_again_and_the_origin_is_rollup(lib, pm_agents):
    person()
    session = manager()
    target = new_item(status='ready')
    earlier = went_back_by_session(session)
    block(earlier, target)
    links_before = len(events('work_item.link_created'))
    removals_before = len(events('work_item.record_deleted'))

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    [cancel] = [row for row in events('work_item.status_changed')
                if row['id'] == earlier and row['status'] == 'cancelled']
    assert cancel['origin'] == write_gate.Origins.ROLLUP
    created = events('work_item.link_created')[links_before:]
    assert [(row['fromWorkItemId'], row['toWorkItemId'], row['origin'])
            for row in created if row['linkType'] == 'blocks'] == [(later, target, write_gate.Origins.ROLLUP)]
    # The put's own links carry no origin, as before.
    assert all('origin' not in row for row in created if row['linkType'] != 'blocks')
    [removed] = events('work_item.record_deleted')[removals_before:]
    assert (removed['workItemId'], removed['toWorkItemId'], removed['origin'], removed['deletedBy']) == (
        earlier, target, write_gate.Origins.ROLLUP, 'manager')
    [cancelled] = WorkItemHistory.objects.filter(work_item_id=earlier, field='status', new_value='cancelled')
    assert cancelled.actor == 'manager'
    assert set(WorkItemHistory.objects.filter(work_item_id=target, field='work_item_link')
               .exclude(actor='tester').values_list('actor', flat=True)) == {'manager'}


def test_req06_the_older_form_is_put_again_too(lib, pm_agents):
    """Open, answered, without marks, without a record and without an own
    answer: its asker says with the put that it is still open."""
    person()
    session = manager()
    target = new_item(status='waiting-on-dependency')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, affects={'id': target})
    store.append_comment(earlier, 'alice', '2. Need more info')
    assert status_of(earlier) == 'in-progress'

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    assert status_of(earlier) == 'cancelled'
    assert (affects_links(later), affects_links(earlier)) == ([(target, 'blocks')], [])
    assert status_of(target) == 'waiting-on-dependency'


def test_req06_an_agents_put_again_of_an_own_answer_moves_nothing(lib, pm_agents):
    """The gateway has no refusal of its own, so the step alone decides."""
    person()
    target = new_item(status='ready')
    earlier = agent_decision()
    block(earlier, target)
    store.append_comment(earlier, 'alice', 'Own answer: keep both')

    later = agent_decision(re_presents=earlier)

    assert status_of(earlier) == 'in-progress'
    assert (affects_links(earlier), affects_links(later)) == ([(target, 'blocks')], [])


def test_req06_a_put_again_that_names_affects_blocks_that_item_and_the_first_ones(lib, pm_agents):
    person()
    session = manager()
    ready, waiting, named = new_item(status='ready'), new_item(status='waiting-on-dependency'), new_item()
    earlier = went_back_by_session(session)
    block(earlier, ready)
    block(earlier, waiting)

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier, affects={'id': named})

    assert affects_links(later) == [(ready, 'blocks'), (waiting, 'blocks'), (named, 'blocks')]
    assert affects_links(earlier) == []
    assert status_of(earlier) == 'cancelled'


def test_req06_a_deleted_blocked_item_stays_behind_and_a_relates_to_link_is_copied(lib, pm_agents):
    person()
    session = manager()
    live, gone, related = new_item(status='ready'), new_item(status='ready'), new_item()
    earlier = went_back_by_session(session)
    block(earlier, live)
    block(earlier, gone)
    store.create_link(earlier, related, 'relates-to', actor='tester')
    store.mark_work_item_deleted(gone, actor='tester')

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    assert affects_links(later) == [(live, 'blocks'), (related, 'relates-to')]
    assert WorkItemLink.objects.filter(from_work_item_id=earlier, to_work_item_id=gone).exists()
    assert status_of(earlier) == 'cancelled'


def test_req06_a_link_the_new_decision_has_already_is_not_doubled(lib, pm_agents):
    person()
    target = new_item(status='ready')
    earlier = went_back_by_agent()
    block(earlier, target)
    later = described_decision(earlier)
    block(later, target)
    task = new_item(assigneeAgentId='backend-agent')

    store.create_link(task, later, store.RECORDS_LINK_TYPE, actor=AGENT_ACTOR)

    assert (affects_links(later), affects_links(earlier)) == ([(target, 'blocks')], [])
    assert status_of(earlier) == 'cancelled'


# -------------------------------------------------------------- the rollup

def test_req06_a_step_whose_other_children_are_done_becomes_done(lib, pm_agents):
    person()
    step = new_item(status='in-progress')
    done_child = new_item(status='in-progress', parentId=step)
    earlier = went_back_by_agent(parent=step)
    store.transition_status(done_child, 'done', actor='tester')
    assert status_of(step) == 'in-progress'

    later = agent_decision(re_presents=earlier, parent=step)
    assert status_of(earlier) == 'cancelled'
    store.append_comment(later, 'alice', '1')
    store.transition_status(later, 'done', actor='alice', origin=write_gate.Origins.ADMIN_UI)

    assert status_of(step) == 'done'


def test_req06_a_step_whose_only_child_was_put_again_moves_nothing(lib, pm_agents):
    person()
    step = new_item(status='in-progress')
    earlier = went_back_by_agent(parent=step)

    agent_decision(re_presents=earlier)  # the new one is not the step's child

    assert status_of(earlier) == 'cancelled'
    assert status_of(step) == 'in-progress'


def test_req06_a_decision_a_person_cancelled_still_holds_its_step(lib, pm_agents):
    person()
    step = new_item(status='in-progress')
    done_child = new_item(status='in-progress', parentId=step)
    decision = agent_decision(parent=step)
    store.transition_status(decision, 'cancelled', actor='tester')
    store.transition_status(done_child, 'done', actor='tester')
    assert status_of(step) == 'in-progress'


# ------------------------------------------------------- what is not moved

def test_req06_a_closed_earlier_decision_keeps_its_status(lib, pm_agents):
    alice = person()
    session = manager()
    target = new_item(status='ready')
    earlier = put_decision(session, block=MORE_INFO_BLOCK, affects={'id': target})
    assert route(alice, earlier, 'answer', {'option': 1}).status_code == 200
    assert route(alice, earlier, 'done', {}).status_code == 200

    later = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    assert status_of(earlier) == 'done'
    assert affects_links(earlier) == [(target, 'blocks')]
    # Decision Affects REQ-02's copy is unchanged: the new one blocks too.
    assert affects_links(later) == [(target, 'blocks')]


def test_req06_a_second_put_again_with_another_id_creates_a_decision_that_blocks_nothing(lib, pm_agents):
    person()
    session = manager()
    target = new_item(status='ready')
    earlier = went_back_by_session(session, affects={'id': target})
    first = put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)

    second = put(session, put_body(block=MORE_INFO_BLOCK, rePresents=earlier))

    assert second.status_code == 201, second.content
    assert affects_links(second.json()['id']) == []
    assert affects_links(first) == [(target, 'blocks')]
    assert (status_of(earlier), status_of(first)) == ('cancelled', 'ready')


def test_req06_an_earlier_decision_of_another_project_moves_nothing_on_the_agents_path(lib, pm_agents):
    person()
    target = new_item(status='ready')
    earlier = went_back_by_agent()
    block(earlier, target)
    WorkItem.objects.filter(id=earlier).update(project='another-project')

    agent_decision(re_presents=earlier)

    WorkItem.objects.filter(id=earlier).update(project=PROJECT)
    assert status_of(earlier) == 'needs-clarification'
    assert affects_links(earlier) == [(target, 'blocks')]


def test_req06_a_decision_that_names_itself_moves_nothing(lib, pm_agents):
    person()
    decision = str(uuid.uuid4())
    store.create_work_item({'id': decision, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'displayName': 'Which store?', 'assigneeUser': 'alice',
                            'description': f'Question key: {uuid.uuid4()}\nRe-presents: {decision}\n{MORE_INFO_BLOCK}'},
                           actor=AGENT_ACTOR)
    store.create_link(new_item(assigneeAgentId='backend-agent'), decision, store.RECORDS_LINK_TYPE, actor=AGENT_ACTOR)
    assert status_of(decision) == 'ready'


def test_req06_an_error_at_the_cancel_leaves_no_new_decision_and_no_moved_link(lib, pm_agents, monkeypatch):
    person()
    session = manager()
    target = new_item(status='ready')
    earlier = went_back_by_session(session, affects={'id': target})
    before = counts()
    real = store._apply_status_change

    def failing(item, new_status, *args, **kwargs):
        if new_status == 'cancelled':
            raise RuntimeError('injected at the cancel')
        return real(item, new_status, *args, **kwargs)

    monkeypatch.setattr(store, '_apply_status_change', failing)
    body = put_body(block=MORE_INFO_BLOCK, rePresents=earlier)
    with pytest.raises(RuntimeError, match='injected at the cancel'):  # the test client raises it again
        put(session, body)

    assert counts() == before
    assert not WorkItem.all_objects.filter(id=body['id']).exists()
    assert affects_links(earlier) == [(target, 'blocks')]
    assert status_of(earlier) == 'needs-clarification'


def test_req06_a_repeat_of_the_accepted_put_answers_200_and_moves_nothing(lib, pm_agents):
    person()
    session = manager()
    target = new_item(status='ready')
    earlier = went_back_by_session(session, affects={'id': target})
    body = put_body(block=MORE_INFO_BLOCK, rePresents=earlier)
    first = put(session, body)
    assert first.status_code == 201, first.content
    before = counts()

    again = put(session, body)

    assert again.status_code == 200, again.content
    assert again.json() == first.json()
    assert counts() == before
    assert affects_links(body['id']) == [(target, 'blocks')]


# ------------------------------- an answer that names no option, put early

UNSETTLED_ANSWER = 'Which one is cheaper?'


def record_task_of(decision: str) -> str:
    [task] = WorkItemLink.objects.filter(to_work_item_id=decision, link_type=store.RECORDS_LINK_TYPE) \
        .values_list('from_work_item_id', flat=True)
    return str(task)


def answered_without_an_option(path: str, session, target: str) -> str:
    """A decision with a mark on option 2 that blocks ``target``, whose
    assignee answered with a comment that names no option. It stays open,
    and its record task has not judged the answer yet."""
    if path == 'library':
        earlier = put_decision(session, block=MORE_INFO_BLOCK, settlesNothing=[2], affects={'id': target})
    else:
        earlier = agent_decision(marks=[2])
        block(earlier, target)
    store.append_comment(earlier, 'alice', UNSETTLED_ANSWER)
    assert status_of(earlier) == 'ready'
    assert status_of(record_task_of(earlier)) not in ('done', 'cancelled', 'failed')
    return earlier


def put_again(path: str, session, earlier: str) -> str:
    if path == 'library':
        return put_decision(session, block=MORE_INFO_BLOCK, rePresents=earlier)
    return agent_decision(re_presents=earlier)


def late_send_back(decision: str):
    """The record task's send-back, as test_work_item_moves_by_core sends it:
    the command, with the status the record task read before the put."""
    return send({'command': 'transitionStatus', 'actor': 'backend-agent', 'workItemId': str(decision),
                 'status': 'needs-clarification', 'expectedStatus': 'ready'})


@pytest.mark.parametrize('path', ['library', 'agent'])
def test_req06_a_decision_with_marks_whose_answer_names_no_option_is_put_again_too(lib, pm_agents, path):
    """Its asker says with the put that it is still open, though its record
    task still runs."""
    person()
    session = manager()
    target = new_item(status='waiting-on-dependency')
    earlier = answered_without_an_option(path, session, target)

    later = put_again(path, session, earlier)

    assert status_of(earlier) == 'cancelled'
    assert status_of(record_task_of(earlier)) not in ('done', 'cancelled', 'failed')
    assert (affects_links(earlier), affects_links(later)) == ([], [(target, 'blocks')])
    blockers = {str(blocker) for blocker in WorkItemLink.objects.filter(
        to_work_item_id=target, link_type='blocks').values_list('from_work_item_id', flat=True)}
    assert blockers == {later}
    assert open_blockers(target) == [later]
    assert blockers_are_not_cancelled(target)


@pytest.mark.parametrize('path', ['library', 'agent'])
def test_req06_the_late_send_back_of_its_record_task_is_refused_and_the_new_close_frees_the_item(
        lib, pm_agents, path):
    alice = person()
    session = manager()
    target = new_item(status='waiting-on-dependency')
    earlier = answered_without_an_option(path, session, target)
    later = put_again(path, session, earlier)
    readied_before = moves_to_ready(target)

    with pytest.raises(store.ExpectedStatusMismatchError):
        late_send_back(earlier)

    assert status_of(earlier) == 'cancelled'
    assert affects_links(earlier) == []
    assert open_blockers(target) == [later]
    assert status_of(target) == 'waiting-on-dependency'

    # The close of the new one starts the item once.
    if path == 'library':
        assert route(alice, later, 'answer', {'option': 1}).status_code == 200
        assert route(alice, later, 'done', {}).status_code == 200
    else:
        store.append_comment(later, 'alice', '1')
        store.transition_status(later, 'done', actor='alice', origin=write_gate.Origins.ADMIN_UI)
    assert status_of(later) == 'done'
    assert status_of(target) == 'ready'
    assert moves_to_ready(target) == readied_before + 1
    assert open_blockers(target) == []
    assert status_of(earlier) == 'cancelled'


def test_req06_a_decision_with_marks_whose_answer_names_an_option_without_a_mark_moves_nothing(
        lib, pm_agents, monkeypatch):
    """The gateway has no refusal of its own, so the step alone decides: the
    answer names option 1, which has no mark, so it settles the decision."""
    person()
    target = new_item(status='ready')
    earlier = agent_decision(marks=[2])
    block(earlier, target)
    store.append_comment(earlier, 'alice', '1. The cheaper one')
    assert status_of(earlier) == 'in-progress'
    ran = []
    real = store._take_over_re_presented

    def counting(new_id, actor):
        ran.append(str(new_id))
        real(new_id, actor)

    monkeypatch.setattr(store, '_take_over_re_presented', counting)

    later = agent_decision(re_presents=earlier)

    assert ran == [later]
    assert status_of(earlier) == 'in-progress'
    assert (affects_links(earlier), affects_links(later)) == ([(target, 'blocks')], [])
    assert status_of(target) == 'ready'


# ---------------------------------------------------------------- the locks

def test_req06_a_put_again_by_a_session_and_by_an_agent_at_once_end_without_a_deadlock(
        committed_lib, pm_agents, monkeypatch):
    """Two real connections. The session's put holds the lock of the decision
    numbers and the earlier decision's row until PostgreSQL reports the
    agent's ``records`` link waiting; both then end, and only the first takes
    over the links."""
    person()
    session = manager()
    token = csrf(session)
    target = new_item(status='ready')
    earlier = went_back_by_session(session, affects={'id': target})
    agents_later = described_decision(earlier)
    agents_task = new_item(assigneeAgentId='backend-agent')
    body = put_body(block=MORE_INFO_BLOCK, rePresents=earlier)
    held, release = threading.Event(), threading.Event()
    real = store._take_over_re_presented

    def holding(new_id, actor):
        real(new_id, actor)
        if str(new_id) == body['id']:
            held.set()
            assert release.wait(15)

    monkeypatch.setattr(store, '_take_over_re_presented', holding)
    first = in_thread(lambda: put(session, body, token=token))
    assert held.wait(15)
    second = in_thread(lambda: store.create_link(agents_task, agents_later, store.RECORDS_LINK_TYPE,
                                                 actor=AGENT_ACTOR))
    wait_for_a_blocked_backend()
    release.set()

    assert finish(*first).status_code == 201
    finish(*second)
    assert status_of(earlier) == 'cancelled'
    assert affects_links(body['id']) == [(target, 'blocks')]
    assert affects_links(agents_later) == []
    assert affects_links(earlier) == []

"""
Release Candidate Verdict REQ-04 (the verdict is on the release), REQ-05 (the
rule that it adds to the approval) and REQ-06's act that runs the check again.

The check is created as ScrumMaster creates it, its verdict is recorded as the
verifier records it, and every act of a person goes through its route.
"""

from __future__ import annotations

import threading
import uuid

import pytest

from tests.test_library_app_support import csrf
from tests.test_release_approval import (
    act, approve, assert_refused, create_check, entry, in_review, post, read, stored, url,
)
from tests.test_release_cut import at_the_same_time, delete
from tests.test_expected_status import _sessions_waiting_on_a_lock
from tests.test_story_acceptance_read import alice  # noqa: F401 - a fixture
from tests.test_story_gate import QE, finish, gate, record  # noqa: F401 - gate is a fixture
from tests.test_subtask_completion import CANDIDATE, PROJECT, STORY_DETAIL, history, make, move, status
from tests.wait_support import wait_for
from workitems import acceptance, project_config, release_check, store
from workitems.models import (
    AcceptanceEntry, AcceptanceRecord, WorkItem, WorkItemComment, WorkItemReleaseDetail,
)

TEXTS = ['The site loads.', 'No page shows an error.', 'The old links work.', 'The data is kept.', 'It is fast.']
DEFINITION = '\n'.join(f'- {text}' for text in TEXTS)
CRITERIA = [f'Release: {text}' for text in TEXTS]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def report(*failing):
    """The verifier's report in which only the criteria at these positions
    fail."""
    return [{'criterion': text, 'verdict': 'fail' if at in failing else 'pass', 'proof': f'proof {at}'}
            for at, text in enumerate(CRITERIA)]


def checked(verdict=None, qe_report=None, *, at=None):
    """A release at `in-review` and its check: `done` with this verdict, or
    without one at the status ``at``."""
    release = in_review('Spring', 1, definitionOfDone=DEFINITION)
    check = create_check(release)
    if verdict is not None:
        finish(check, verdict, report() if qe_report is None else qe_report)
    elif at is not None and at != 'in-progress':
        move(check, at)
    return release, check


def entries(risks=None):
    return [entry(text, **({'acceptedRisk': risks[at]} if risks and at in risks else {}))
            for at, text in enumerate(CRITERIA)]


def seen(client, release):
    """What the approval sends of the check that the read showed."""
    check = read(client, release)['check'] or {'id': None, 'verdictAt': None}
    return {'checkId': check['id'], 'verdictAt': check['verdictAt']}


def approve_seen(client, release, risks=None, **changed):
    return approve(client, release, **{'entries': entries(risks), **seen(client, release), **changed})


def verdict_comments(release):
    return [body for body in WorkItemComment.objects.filter(work_item_id=release, author='system')
            .order_by('created_at', 'id').values_list('body', flat=True) if 'Verdict: ' in body]


# ---------------------------------------------------------------------------
# REQ-04: the verdict is on the release
# ---------------------------------------------------------------------------

def test_req04_a_pass_is_one_comment_on_the_release_and_moves_nothing(alice):  # noqa: F811
    release, check = checked('pass')

    [body] = verdict_comments(release)
    assert str(check) in body and 'Verdict: pass' in body
    assert f'Candidate: {CANDIDATE}' in body and 'Build: build-7' in body
    assert not any(text in body for text in CRITERIA)
    assert status(release) == 'in-review'


def test_req04_a_fail_lists_each_criterion_that_did_not_pass(alice):  # noqa: F811
    release, check = checked()
    items = WorkItem.objects.count()
    rows = report(1)
    rows[2] = {'criterion': CRITERIA[2], 'verdict': 'ambiguous', 'readings': ['All links', 'Only the menu']}
    rows[3] = {'criterion': CRITERIA[3], 'verdict': 'unverifiable', 'proof': 'A copy of the data'}

    finish(check, 'fail', rows)

    [body] = verdict_comments(release)
    assert 'Verdict: fail' in body
    assert [line for line in body.splitlines() if line.startswith('- ')] == [
        f'- fail: {CRITERIA[1]}', f'- ambiguous: {CRITERIA[2]}', f'- unverifiable: {CRITERIA[3]}']
    assert status(release) == 'in-review' and WorkItem.objects.count() == items, 'a fail creates no work item'


def test_req04_the_read_shows_the_check_and_each_criterions_verdict_and_proof(alice):  # noqa: F811
    rows = report(1)
    rows[2] = {'criterion': CRITERIA[2], 'verdict': 'ambiguous', 'readings': ['All links', 'Only the menu']}
    rows[3] = {'criterion': CRITERIA[3], 'verdict': 'unverifiable', 'proof': 'A copy of the data'}
    release, check = checked('fail', rows)

    shown = read(alice, release)

    found = acceptance.read_check(check, PROJECT)
    assert shown['check'] == {'id': str(check), 'status': 'done', 'verdict': 'fail',
                              'verdictAt': acceptance.timestamp(found.verdict_at)}
    assert [(row['verdict'], row['proof'], row['needs'], row['readings']) for row in shown['criteria']] == [
        ('pass', 'proof 0', None, None), ('fail', 'proof 1', None, None),
        ('ambiguous', None, None, ['All links', 'Only the menu']), ('unverifiable', None, 'A copy of the data', None),
        ('pass', 'proof 4', None, None)]
    assert shown['canApprove'] and not shown['canCheck']


@pytest.mark.parametrize('at,can_approve,can_check,says', [
    ('ready', False, False, '`ready`'), ('in-progress', False, False, '`in-progress`'),
    ('needs-clarification', False, False, '`needs-clarification`'),
    ('failed', True, True, None), ('cancelled', True, True, None), ('done', True, True, None)])
def test_req04_the_read_offers_what_the_checks_status_allows(alice, at, can_approve, can_check, says):  # noqa: F811
    release, check = checked(at=at)
    if at == 'ready':
        assert status(check) == 'ready'
    shown = read(alice, release)
    assert (shown['check']['status'], shown['check']['verdict'], shown['check']['verdictAt']) == (at, None, None)
    assert (shown['canApprove'], shown['canCheck']) == (can_approve, can_check)
    assert shown['reason'] is None if says is None else says in shown['reason']


def test_req04_a_second_move_to_done_adds_no_comment(alice):  # noqa: F811
    release, check = checked('pass')
    move(check, 'done')
    move(check, 'in-progress', 'done')
    assert len(verdict_comments(release)) == 1


def test_req04_a_second_run_with_the_same_verdict_adds_its_own_comment(alice):  # noqa: F811
    release, check = checked('fail', report(1))
    move(check, 'ready', 'in-progress')
    assert read(alice, release)['check']['verdict'] is None, 'the first verdict belongs to an earlier run'
    finish(check, 'fail', report(1))
    assert len(verdict_comments(release)) == 2


def test_req04_a_check_that_is_done_without_a_verdict_writes_nothing(alice):  # noqa: F811
    release, _ = checked(at='done')
    assert verdict_comments(release) == []


def test_req04_a_check_that_a_person_made_writes_nothing_on_the_release(alice):  # noqa: F811
    release = in_review('Spring', 1, definitionOfDone=DEFINITION)
    made = store.create_work_item({
        'id': uuid.uuid4(), 'project': PROJECT, 'type': 'story', 'displayName': f'Verify release: {release}', 'status': 'in-progress',
        'assigneeAgentId': QE, 'storyDetail': STORY_DETAIL}, actor='a-person').id
    store.create_link(made, release, 'verifies', actor='a-person')

    finish(made, 'pass', report())

    assert verdict_comments(release) == []
    assert read(alice, release)['check'] is None
    assert approve(alice, release, entries=entries(), checkId=str(made)).status_code == 409


def test_req04_another_item_that_ends_does_not_announce_the_checks_verdict(alice):  # noqa: F811
    release, check = checked()
    record(check, 'pass', report())
    made = make('Verify release', type_='task', status='in-progress')
    store.create_link(made, release, 'verifies', actor='a-person')
    move(made, 'done')
    assert verdict_comments(release) == [], 'the check itself still runs'


# ---------------------------------------------------------------------------
# REQ-05: the rows of the table, from the top
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('at', ['ready', 'in-progress', 'needs-clarification'])
def test_req05_row1_a_running_check_refuses_the_approval(alice, at):  # noqa: F811
    release, check = checked(at=at)
    # A value that is recorded before the check ends decides nothing yet.
    record(check, 'pass', report())
    assert_refused(approve_seen(alice, release), stored(), 409, 'VERDICT_REFUSED', 'is running')


def test_req05_row2_a_pass_allows_the_approval(alice):  # noqa: F811
    release, check = checked('pass')
    assert approve_seen(alice, release).status_code == 200
    [saved] = AcceptanceRecord.objects.all()
    assert (saved.check_item_id, saved.verdict, saved.verdict_at) == (
        check, 'pass', acceptance.read_check(check, PROJECT).verdict_at)
    assert set(AcceptanceEntry.objects.values_list('verifier_verdict', flat=True)) == {'pass'}


def test_req05_row3_a_failing_criterion_without_a_risk_is_named(alice):  # noqa: F811
    release, _ = checked('fail', report(1, 3))
    before = stored()

    neither = approve_seen(alice, release)
    assert_refused(neither, before, 409, 'VERDICT_REFUSED')
    assert [text for text in CRITERIA if text in neither.json()['message']] == [CRITERIA[1], CRITERIA[3]]

    first_only = approve_seen(alice, release, {1: 'We fix it next week.'})
    assert_refused(first_only, before, 409, 'VERDICT_REFUSED')
    assert [text for text in CRITERIA if text in first_only.json()['message']] == [CRITERIA[3]]

    assert approve_seen(alice, release, {1: 'We fix it next week.', 3: 'No data is kept yet.'}).status_code == 200
    assert list(AcceptanceEntry.objects.order_by('position').values_list('verifier_verdict', 'accepted_risk')) == [
        ('pass', None), ('fail', 'We fix it next week.'), ('pass', None), ('fail', 'No data is kept yet.'),
        ('pass', None)]
    assert AcceptanceRecord.objects.get().verdict == 'fail'


@pytest.mark.parametrize('risks', [{0: 'A risk', 2: 'A risk'}, {1: '  \n'}])
def test_req05_row3_a_risk_on_another_criterion_or_a_blank_one_does_not_count(alice, risks):  # noqa: F811
    release, _ = checked('fail', report(1))
    assert_refused(approve_seen(alice, release, risks), stored(), 409, 'VERDICT_REFUSED', CRITERIA[1])


def test_req05_row3_an_unsettled_criterion_needs_no_risk_and_may_have_one(alice):  # noqa: F811
    rows = report(1)
    rows[2]['verdict'], rows[3]['verdict'] = 'ambiguous', 'unverifiable'
    release, _ = checked('fail', rows)
    assert approve_seen(alice, release, {1: 'Known.', 3: 'Not checked.'}).status_code == 200


@pytest.mark.parametrize('unreadable', [
    'not a list', [], [{'criterion': CRITERIA[1]}], report(),
    [*report(1), {'criterion': 'Release: Something else.', 'verdict': 'fail', 'proof': 'x'}]])
def test_req05_row3_every_criterion_needs_a_risk_when_the_report_does_not_say_which_failed(
        alice, unreadable):  # noqa: F811
    release, _ = checked('fail', unreadable)
    every = dict.fromkeys(range(5), 'Accepted.')
    assert_refused(approve_seen(alice, release, {**every, 4: None}), stored(), 409, 'VERDICT_REFUSED', CRITERIA[4])
    assert approve_seen(alice, release, every).status_code == 200


@pytest.mark.parametrize('at', ['done', 'failed', 'cancelled'])
def test_req05_row4_a_check_that_ended_with_no_verdict_allows_the_approval(alice, at):  # noqa: F811
    release, check = checked(at=at)
    assert approve_seen(alice, release).status_code == 200
    [saved] = AcceptanceRecord.objects.all()
    assert (saved.check_item_id, saved.verdict, saved.verdict_at) == (check, None, None)


def test_req05_row4_a_verdict_of_an_earlier_run_is_no_verdict(alice):  # noqa: F811
    release, check = checked('fail', report(1))
    move(check, 'ready', 'failed')
    assert approve_seen(alice, release).status_code == 200
    assert AcceptanceRecord.objects.get().verdict is None


def test_req05_a_verdict_of_a_check_that_then_failed_still_counts(alice):  # noqa: F811
    """The table asks only whether the verdict counts, whichever end the
    check has."""
    release, check = checked()
    record(check, 'fail', report(1))
    move(check, 'failed')
    assert_refused(approve_seen(alice, release), stored(), 409, 'VERDICT_REFUSED', CRITERIA[1])


def test_req05_a_custom_status_counts_as_the_status_it_stands_for(alice):  # noqa: F811
    for name, baseline in (('testing', 'in-progress'), ('verified', 'done')):
        project_config.declare_custom_status(PROJECT, name, baseline)
    release, check = checked()

    move(check, 'testing')
    assert_refused(approve_seen(alice, release), stored(), 409, 'VERDICT_REFUSED', '`testing`')

    record(check, 'pass', report())
    move(check, 'verified')
    assert len(verdict_comments(release)) == 1 and approve_seen(alice, release).status_code == 200


def test_req05_row5_a_release_without_criteria_needs_no_check(alice):  # noqa: F811
    release = in_review()
    assert approve(alice, release).status_code == 200
    saved = AcceptanceRecord.objects.get()
    assert (saved.check_item_id, saved.verdict, saved.verdict_at) == (None, None, None)


def test_req05_row6_criteria_without_a_check_refuse_the_approval(alice):  # noqa: F811
    release = in_review(definitionOfDone=DEFINITION)
    assert_refused(approve_seen(alice, release), stored(), 409, 'VERDICT_REFUSED', 'has not started')


def test_req05_row6_a_deleted_check_refuses_the_approval_until_it_is_restored(alice):  # noqa: F811
    release, check = checked('pass')
    delete(check)
    assert_refused(approve_seen(alice, release), stored(), 409, 'VERDICT_REFUSED', 'has not started')
    WorkItem.all_objects.filter(id=check).update(deleted_at=None)
    assert approve_seen(alice, release).status_code == 200


def test_req05_a_verdict_that_arrives_after_the_read_is_a_conflict(alice):  # noqa: F811
    release, check = checked()
    shown = seen(alice, release)
    finish(check, 'fail', report(1))
    assert_refused(approve(alice, release, entries=entries({1: 'Known.'}), **shown), stored(), 409, 'CHECK_CHANGED')


@pytest.mark.parametrize('changed', [
    {'checkId': None}, {'checkId': 'another'}, {'verdictAt': None}, {'verdictAt': '2026-01-01T00:00:00.000000Z'}])
def test_req05_the_approval_names_the_check_and_the_time_that_the_person_saw(alice, changed):  # noqa: F811
    release, _ = checked('pass')
    assert_refused(approve_seen(alice, release, **changed), stored(), 409, 'CHECK_CHANGED')


# ---------------------------------------------------------------------------
# REQ-06: the act that runs the check again
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('at', ['done', 'failed', 'cancelled'])
def test_req06_the_act_moves_the_same_check_to_ready_once(alice, at):  # noqa: F811
    release, check = checked(at=at)

    answer = act(alice, release, 'check', status=at)

    assert answer.status_code == 200, answer.content
    assert answer.json()['check'] == {'id': str(check), 'status': 'ready', 'verdict': None, 'verdictAt': None}
    assert not answer.json()['canCheck'] and answer.json()['status'] == 'in-review'
    assert history(check)[-1] == (at, 'ready', 'alice')
    assert_refused(act(alice, release, 'check', status=at), stored(), 409, 'STATUS_CHANGED')

    move(check, 'in-progress')
    finish(check, 'pass', report())
    assert len(verdict_comments(release)) == 1 and approve_seen(alice, release).status_code == 200


@pytest.mark.parametrize('verdict', ['pass', 'fail'])
def test_req06_a_check_with_a_verdict_does_not_run_again(alice, verdict):  # noqa: F811
    release, _ = checked(verdict, report(1))
    assert_refused(act(alice, release, 'check', status='done'), stored(), 409, 'HAS_VERDICT')


def test_req06_a_running_check_does_not_run_again(alice):  # noqa: F811
    release, _ = checked()
    assert_refused(act(alice, release, 'check', status='in-progress'), stored(), 409, 'CHECK_RUNNING')


def test_req06_a_release_without_a_check_has_none_to_run(alice):  # noqa: F811
    for release in (in_review(definitionOfDone=DEFINITION), in_review('No criteria')):
        assert_refused(act(alice, release, 'check', status='failed'), stored(), 409, 'NO_CHECK')
        assert not read(alice, release)['canCheck']


@pytest.mark.parametrize('to', ['cancelled', 'in-progress'])
def test_req06_a_check_runs_again_only_while_the_release_is_in_review(alice, to):  # noqa: F811
    release, _ = checked(at='failed')
    move(release, to)
    assert_refused(act(alice, release, 'check', status='failed'), stored(), 409, 'NOT_IN_REVIEW')
    assert not read(alice, release)['canCheck']


def test_req06_an_unknown_release_or_body_is_refused(alice):  # noqa: F811
    release, check = checked(at='failed')
    before = stored()
    assert_refused(act(alice, check, 'check', status='failed'), before, 404)
    assert_refused(act(alice, release, 'check'), before, 400, 'invalid body')


# ---------------------------------------------------------------------------
# The lock order, on two connections
# ---------------------------------------------------------------------------

def held_after(monkeypatch, name, module, first, second):
    """Runs ``first``, holds it right after its first call of ``module.name``
    and starts ``second``. When ``second`` waits for a lock or has finished,
    ``first`` goes on. Returns the two answers."""
    real, reached, go = getattr(module, name), threading.Event(), threading.Event()
    answers, threads = at_the_same_time(first, second)

    def holding(*args, **kwargs):
        found = real(*args, **kwargs)
        if threading.current_thread() is threads[0] and not reached.is_set():
            reached.set()
            assert go.wait(20)
        return found

    monkeypatch.setattr(module, name, holding)
    threads[0].start()
    assert reached.wait(20)
    threads[1].start()
    wait_for(lambda: _sessions_waiting_on_a_lock() == 1 or not threads[1].is_alive(), timeout_s=20,
             expected='the second to wait or to finish', observed=_sessions_waiting_on_a_lock)
    go.set()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()
    assert sorted(answers) == [0, 1], 'one of the two raised, for example of a deadlock'
    return answers[0], answers[1]


def test_req06_the_act_and_a_verdict_at_once_do_not_deadlock(alice, monkeypatch):  # noqa: F811
    """The verdict holds the check and has yet to write on the release."""
    release, check = checked(at='failed')
    record(check, 'pass', report())
    token = csrf(alice)

    _, answer = held_after(
        monkeypatch, 'current', release_check, lambda: move(check, 'done'),
        lambda: post(alice, url(release, 'check'), {'status': 'failed'}, token=token))

    assert answer.status_code == 409 and answer.json()['error'] == 'STATUS_CHANGED'
    assert status(check) == 'done' and len(verdict_comments(release)) == 1


def test_req06_of_two_acts_at_once_one_moves_the_check(alice, monkeypatch):  # noqa: F811
    release, check = checked(at='failed')
    token = csrf(alice)
    again = lambda: post(alice, url(release, 'check'), {'status': 'failed'}, token=token)  # noqa: E731

    first, second = held_after(monkeypatch, 'current', release_check, again, again)

    assert (first.status_code, second.status_code) == (200, 409)
    assert [row for row in history(check) if row[1] == 'ready'] == [
        ('proposed', 'ready', 'scrummaster'), ('failed', 'ready', 'alice')]


def test_req06_the_act_never_moves_the_check_of_an_earlier_candidate(alice, monkeypatch):  # noqa: F811
    release, check = checked(at='failed')
    token = csrf(alice)

    answer, _ = held_after(
        monkeypatch, '_detail', release_check,
        lambda: post(alice, url(release, 'check'), {'status': 'failed'}, token=token),
        lambda: WorkItemReleaseDetail.objects.filter(work_item_id=release).update(candidate_sha='d' * 40))

    assert answer.status_code == 409 and answer.json()['error'] == 'CHECK_CHANGED'
    assert status(check) == 'failed'


def test_req05_an_approval_and_the_act_at_once_do_not_deadlock(alice, monkeypatch):  # noqa: F811
    """The approval holds the release and has yet to refer to the check."""
    release, check = checked(at='failed')
    body, token = seen(alice, release), csrf(alice)

    first, second = held_after(
        monkeypatch, 'current', release_check, lambda: approve(alice, release, entries=entries(), **body),
        lambda: post(alice, url(release, 'check'), {'status': 'failed'}, token=token))

    assert first.status_code == 200, first.content
    assert second.status_code == 409 and second.json()['error'] == 'NOT_IN_REVIEW'
    assert status(release) == 'done' and status(check) == 'failed'


def test_req05_an_approval_and_a_verdict_at_once_do_not_deadlock(alice, monkeypatch):  # noqa: F811
    """The verdict's comment refers to the release that the approval holds, and
    the approval's record refers to the check that the verdict holds."""
    release, check = checked(at='failed')
    record(check, 'pass', report())
    body = seen(alice, release)

    first, _ = held_after(monkeypatch, 'current', release_check,
                          lambda: approve(alice, release, entries=entries(), **body), lambda: move(check, 'done'))

    assert first.status_code == 200, first.content
    assert (status(release), status(check)) == ('done', 'done') and len(verdict_comments(release)) == 1
    assert AcceptanceRecord.objects.get().verdict == 'pass'

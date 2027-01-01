"""
Work-item paths REQ-11: the scenarios of the rows of a person that an act of
its own makes, other than by hand (track T6).

Each scenario prepares its item with the status set directly in the
database, starts the real act that the row's sentence names, and finds the
move in the item's history with the maker of a person. The maker comes from
the origin of the move's event, never from the actor.
"""

from __future__ import annotations

import pytest
from django.db import transaction

from library import reshape_accept
from tests.acceptance_support import accept
from tests.test_library_app_support import lib  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_approvals import APPROVE, DOC, asked, send_back
from tests.test_library_approvals import answer as answer_approval
from tests.test_library_approvals import setup as approval_setup
from tests.test_library_decision_done import close
from tests.test_library_decision_put import pm_agents  # noqa: F401 - a pytest fixture, used by name
from tests.test_library_decisions import record_answer
from tests.test_library_prd_review import FINISH, REQUESTER, SEND_BACK, STOPS, draft, post_review
from tests.test_library_work_item import PROJECT, new_decision, person, status_of
from tests.test_parking import marker, park
from tests.test_release_approval import approve_as, create_check, in_review
from tests.test_release_verdict import DEFINITION
from tests.test_reshape_accept_checks import drafted, library, session, the_manager  # noqa: F401 - fixtures
from tests.test_story_gate import gate  # noqa: F401 - a pytest fixture, used by name
from tests.work_item_scenarios import assert_moved, new_item, shows
from workitems import acceptance, parking, release_approval, release_check, store
from workitems.models import AcceptanceEntry, WorkItem

STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': '- The list is sorted\n- The total is shown',
                'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'o'}


def story_in_review():
    """A story with two criteria that has just come to `in-review`. The
    acceptance reads the newest status row, so the story comes there by a
    move of Vertair from `in-progress`, as a delivery brings it."""
    story = new_item('story', 'in-progress', storyDetail=STORY_DETAIL)
    store.transition_status(story, 'in-review', actor='tester')
    return story


# ---------------------------------------------------------------------------
# story-accepted, story-rejected: acceptance.accept_story
# ---------------------------------------------------------------------------

@shows('story-accepted', 'story')
def test_a_person_accepts_every_criterion_and_the_story_is_done(clean_db):
    story = story_in_review()

    accept(story, person='alice')

    assert_moved(story, 'story-accepted', 'in-review', 'done')


@shows('story-rejected', 'story')
def test_a_person_rejects_a_criterion_and_the_story_goes_back_to_work(clean_db):
    story = story_in_review()
    first, second = acceptance.story_criteria(WorkItem.objects.get(id=story))

    acceptance.accept_story(
        story, person='alice', review_id=str(acceptance.newest_status_row(story).id),
        check_id=None, verdict_at=None, deployment_id=None,
        entries=acceptance.validate_entries([
            {'criterion': first, 'decision': AcceptanceEntry.ACCEPTED},
            {'criterion': second, 'decision': AcceptanceEntry.REJECTED, 'note': 'The total is missing.'}]))

    assert_moved(story, 'story-rejected', 'in-review', 'in-progress')


# ---------------------------------------------------------------------------
# release-requested, release-cancelled, release-approved: release_approval
# ---------------------------------------------------------------------------

@shows('release-requested', 'release')
def test_a_person_requests_the_release(clean_db):
    release = new_item('release', 'proposed', project=PROJECT)

    release_approval.request(release, status='proposed', person='alice')

    assert_moved(release, 'release-requested', 'proposed', 'in-progress')


@shows('release-cancelled', 'release')
def test_a_person_cancels_the_release_before_it_is_merged(clean_db):
    release = new_item('release', 'in-progress', project=PROJECT)

    release_approval.cancel(release, status='in-progress', person='alice')

    assert_moved(release, 'release-cancelled', 'in-progress', 'cancelled')


@shows('release-approved', 'release')
def test_a_person_approves_the_release_candidate(clean_db):
    # The candidate's detail comes only from a real cut and report.
    release = in_review()

    approve_as(release, 'alice')

    assert_moved(release, 'release-approved', 'in-review', 'done')


# ---------------------------------------------------------------------------
# decision-marked-done: the route `done` of library/decisions.py
# ---------------------------------------------------------------------------

@shows('decision-marked-done', 'decision')
def test_the_person_who_answered_marks_the_decision_done(lib):
    alice = person()
    decision, _ = new_decision(status='ready')
    record_answer(decision)
    before = status_of(decision)
    assert before not in ('done', 'cancelled', 'failed')

    response = close(alice, decision)

    assert response.status_code == 200, response.content
    assert_moved(decision, 'decision-marked-done', before, 'done')


# ---------------------------------------------------------------------------
# approval-given, approval-sent-back: the answer of library/approvals.py
# ---------------------------------------------------------------------------

@shows('approval-given', 'approval')
def test_the_person_approves_the_document(lib):
    alice, session, documents = approval_setup(lib)
    item = str(asked(session, documents[DOC]).work_item_id)
    WorkItem.objects.filter(pk=item).update(status='ready')

    response = answer_approval(alice, item, APPROVE)

    assert response.status_code == 200, response.content
    assert_moved(item, 'approval-given', 'ready', 'done')


@shows('approval-sent-back', 'approval')
def test_the_person_sends_the_document_back(lib):
    alice, session, documents = approval_setup(lib)
    item = str(asked(session, documents[DOC]).work_item_id)
    WorkItem.objects.filter(pk=item).update(status='ready')

    response = answer_approval(alice, item, send_back())

    assert response.status_code == 200, response.content
    assert_moved(item, 'approval-sent-back', 'ready', 'cancelled')


# ---------------------------------------------------------------------------
# work-resumed: parking.resume, after parking.park
# ---------------------------------------------------------------------------

@shows('work-resumed', 'story', 'part', 'task')
@pytest.mark.parametrize('kind', ['story', 'part', 'task'])
def test_a_person_resumes_work_that_vertair_stopped(db, kind):
    item = new_item(kind, 'needs-clarification', project=PROJECT,
                    **({'storyDetail': STORY_DETAIL} if kind == 'story' else {}))
    park(item)
    assert marker(item) is not None

    with transaction.atomic():
        parking.resume(WorkItem.objects.select_for_update().get(pk=item), username='alice')

    assert_moved(item, 'work-resumed', 'needs-clarification', 'ready')


# ---------------------------------------------------------------------------
# check-run-again: release_check.run_again, for a check at `failed`
# ---------------------------------------------------------------------------

@shows('check-run-again', 'story')
def test_a_person_runs_the_check_of_a_release_again(gate):
    release = in_review('Spring', 1, definitionOfDone=DEFINITION)
    check = create_check(release, at='ready', assignee=None)
    WorkItem.objects.filter(pk=check).update(status='failed')

    release_check.run_again(release, status='failed', person='alice')

    assert_moved(check, 'check-run-again', 'failed', 'ready')


# ---------------------------------------------------------------------------
# draft-sent-back, draft-answered: library/prd_reviews.py, library/reshape_accept.py
# ---------------------------------------------------------------------------
# The review task exists only after the drafting task reached its stop
# through the store, so `draft` and `drafted` prepare both as the present
# tests do.

@shows('draft-sent-back', 'task')
@pytest.mark.parametrize('stop', STOPS)
def test_a_person_sends_a_draft_back_and_its_agent_works_on_it_again(lib, pm_agents, stop):
    ada = person(REQUESTER)
    _, task, review, _ = draft(stop)

    response = post_review(ada, review, SEND_BACK)

    assert response.status_code == 200, response.content
    assert_moved(task, 'draft-sent-back', stop, 'ready')
    assert_moved(review, 'draft-answered', 'ready', 'done')


@shows('draft-answered', 'task')
def test_a_person_finishes_the_review_of_a_draft(lib, pm_agents):
    ada = person(REQUESTER)
    _, _, review, _ = draft('done')

    response = post_review(ada, review, FINISH)

    assert response.status_code == 200, response.content
    assert_moved(review, 'draft-answered', 'ready', 'done')


@shows('draft-answered', 'task')
def test_a_person_accepts_a_reshaped_draft_and_its_review_is_done(lib, library, session):
    drafted_request = drafted(lib, session, library)

    assert reshape_accept.accept(drafted_request['review'], the_manager()) is None

    assert_moved(drafted_request['review'], 'draft-answered', 'ready', 'done')

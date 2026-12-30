"""
Reshape Features REQ-07 and REQ-08, row 1: ``reshape`` in ``prdReview`` of
``GET /api/work-items/<id>``, and the action ``accept`` of
``POST /api/work-items/<id>/review``, through Core's real HTTP routes and
real session middleware.

The request, its draft and its review task are made as in
``test_reshape_accept_checks``: the request through its route, the draft
imported to ``main`` and linked to the step item, and the review task that
Core creates when the drafting task stops. Rows 2 to 12 of REQ-08 are proved
in the tests of ``reshape_accept``; here the route is proved to hand
``accept`` over to it, before any transaction or lock is open.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from library import reshape_accept
from library.prd_reviews import send_back_comment
from tests.jira_fixture import permissive_jira
from tests.test_feature_requests import FOLDER, PAY_TABLE, _make_library, key, refunds
from tests.test_library_app_support import committed_lib, lib
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_prd_review import REQUESTER, post_review, snapshot
from tests.test_library_prd_review import draft as prd_draft
from tests.test_library_prd_review import refused as refused_review
from tests.test_library_work_item import PROJECT, person, read_item
from tests.test_reshape_accept_checks import (
    BANK, CARDS, FEATURES, MERGED, drafted, imported, library, session, state, the_manager,
)
from tests.test_reshape_accept_commit import full_result_of_a_merge, merged_cells, on_main
from tests.test_reshape_accept_writes import BANK_TEXT, BILLING_NUMBERED, CARDS_TEXT, split
from workitems import project_config
from workitems.models import WorkItem, WorkItemComment

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents', 'library', 'session']

ACCEPT = {'action': 'accept'}
BILLING_PATH = f'{FOLDER}/{FEATURES}/billing.md'
NOT_JUDGED = {'unnumbered': [], 'leftOut': [], 'mayAccept': False, 'problem': None}


# ------------------------------------------------------------------ helpers

def shown(document: Artifact) -> str:
    """The path the library shows for a library file: ``<repo>/<path>``."""
    return document.path.removeprefix('git/')


def document_feature(document: Artifact, name: str) -> dict:
    return {'key': key(document), 'name': name, 'document': {'id': key(document), 'path': shown(document)}}


def reshape_of(client, review_id) -> dict | None:
    response = read_item(client, review_id)
    assert response.status_code == 200, response.content
    return response.json()['prdReview']['reshape']


def judged(body: dict) -> dict:
    return {name: body[name] for name in NOT_JUDGED}


def accept_refused(client, review_id, status: int, code: str, body=None) -> str:
    """The route's refusal of ``accept``, after proving that it changed
    nothing. Returns its sentence."""
    before = state()
    response = post_review(client, review_id, ACCEPT if body is None else body)
    assert response.status_code == status, response.content
    answer = response.json()
    assert answer['error'] == code, answer
    assert answer['message']
    assert state() == before
    return answer['message']


def typed_already(draft) -> None:
    """The new document has a type already, so ``judge`` refuses row 7."""
    [new] = draft['documents']
    Artifact.objects.filter(id=new.id).update(document_type_id=FEATURE_TYPE)


# ------------------------------------------------------------ REQ-07: read

def test_req07_a_merge_of_a_document_feature_and_a_row_without_one_gives_the_exact_body(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])

    assert reshape_of(session, draft['review']) == {
        'action': 'merge',
        'features': [document_feature(library['billing'], 'Billing'),
                     {'key': refunds(library), 'name': 'Refunds', 'document': None}],
        'unnumbered': [{'id': key(library['billing']), 'path': f'{PROJECT}/{BILLING_PATH}'}],
        'leftOut': [],
        'mayAccept': True,
        'problem': None,
    }


def test_req07_a_split_lists_its_one_feature_and_its_left_out_requirement_without_a_passage(
        lib, library, session):  # noqa: F811
    draft = split(lib, session, library)

    assert reshape_of(session, draft['review']) == {
        'action': 'split',
        'features': [document_feature(library['billing'], 'Billing')],
        'unnumbered': [],
        'leftOut': [{'specification': f'{PROJECT}/{BILLING_PATH}', 'requirement': 'REQ-02',
                     'reason': 'Nobody retries.', 'passage': None}],
        'mayAccept': True,
        'problem': None,
    }


def test_req07_a_left_out_requirement_with_a_passage_carries_it(lib, library, session):  # noqa: F811
    imported(lib, {f'{FEATURES}/billing.md': BILLING_NUMBERED}, 'numbered')
    cards = CARDS_TEXT.replace('Nobody retries. PRD: None', 'Nobody retries. PRD: "Retries were removed."')
    assert cards != CARDS_TEXT
    draft = drafted(lib, session, library, {CARDS: cards, BANK: BANK_TEXT}, action='split',
                    features=[key(library['billing'])], text='Cards apart from bank transfers.')

    body = reshape_of(session, draft['review'])

    assert body['leftOut'] == [{'specification': f'{PROJECT}/{BILLING_PATH}', 'requirement': 'REQ-02',
                                'reason': 'Nobody retries.', 'passage': 'Retries were removed.'}]
    assert (body['mayAccept'], body['problem']) == (True, None)


def test_req07_two_documents_that_leave_out_one_requirement_are_both_listed_and_both_checked(
        lib, library, session):  # noqa: F811
    """REQ-06 and REQ-07: the PRD still holds the passage of the second
    document's row only. Both rows are listed, and the draft is refused."""
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\nA retry runs each night.\n\n' + PAY_TABLE,
                   f'{FEATURES}/billing.md': BILLING_NUMBERED}, 'numbered')
    cards = CARDS_TEXT.replace('Nobody retries. PRD: None', 'Nobody retries. PRD: "A retry runs each night."')
    bank = BANK_TEXT + '| [billing.md](billing.md) | REQ-02 | Left out | No bank retry. PRD: "Retries were removed." |\n'
    assert cards != CARDS_TEXT
    draft = drafted(lib, session, library, {CARDS: cards, BANK: bank}, action='split',
                    features=[key(library['billing'])], text='Cards apart from bank transfers.')

    body = reshape_of(session, draft['review'])

    left_out = {'specification': f'{PROJECT}/{BILLING_PATH}', 'requirement': 'REQ-02'}
    assert body['leftOut'] == [{**left_out, 'reason': 'No bank retry.', 'passage': 'Retries were removed.'},
                               {**left_out, 'reason': 'Nobody retries.', 'passage': 'A retry runs each night.'}]
    assert body['mayAccept'] is False
    message = accept_refused(session, draft['review'], 409, 'PRD_REQUIREMENT_LEFT_OUT')
    assert 'A retry runs each night.' in message
    assert body['problem'] == message


def test_req07_old_specifications_without_numbered_requirements_are_unnumbered(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)

    body = reshape_of(session, draft['review'])

    assert body['features'] == [document_feature(library['billing'], 'Billing'),
                                document_feature(library['invoices'], 'Invoices')]
    assert body['unnumbered'] == [{'id': key(library['billing']), 'path': shown(library['billing'])},
                                  {'id': key(library['invoices']), 'path': shown(library['invoices'])}]
    assert body['leftOut'] == []


def test_req07_a_refusal_gives_its_sentence_in_problem_and_may_accept_false(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    typed_already(draft)

    review = read_item(session, draft['review']).json()['prdReview']

    assert review['mayAct'] is True
    assert review['reshape']['mayAccept'] is False
    problem = review['reshape']['problem']
    assert problem.startswith('The draft is not complete.')
    assert f'{PROJECT}/{FOLDER}/{MERGED} has the type {FEATURE_TYPE} already' in problem


def test_req07_the_write_gate_answers_first_in_the_read_as_in_the_acceptance(
        lib, library, session, permissive_jira):  # noqa: F811
    """Row 5 stands before row 6: a draft that would pass is not accepted
    in a project whose work items are kept in Jira, and the read says so
    with the gate's sentence. ``unnumbered`` and ``leftOut`` still come
    from the judgement."""
    draft = drafted(lib, session, library)
    project_config.set_mode(PROJECT, 'jira')

    body = reshape_of(session, draft['review'])

    assert body['mayAccept'] is False
    assert 'accepting a feature draft' in body['problem']
    assert body['problem'] == reshape_accept.gate_refusal(PROJECT).sentence
    assert body['unnumbered'] == [{'id': key(library['billing']), 'path': shown(library['billing'])},
                                  {'id': key(library['invoices']), 'path': shown(library['invoices'])}]
    assert body['leftOut'] == []
    assert permissive_jira.received == []

    project_config.set_mode(PROJECT, 'local')

    assert reshape_accept.gate_refusal(PROJECT) is None
    body = reshape_of(session, draft['review'])
    assert (body['mayAccept'], body['problem']) == (True, None)
    response = post_review(session, draft['review'], ACCEPT)
    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'done'


def test_req07_another_reader_may_not_accept_and_still_sees_the_problem(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    typed_already(draft)

    review = read_item(person('bea'), draft['review']).json()['prdReview']

    assert review['mayAct'] is False
    assert review['reshape']['mayAccept'] is False
    assert review['reshape']['problem'] == reshape_of(session, draft['review'])['problem']
    assert review['reshape']['problem'].startswith('The draft is not complete.')


def test_req07_another_reader_of_a_draft_without_a_problem_may_not_accept(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    body = reshape_of(person('bea'), draft['review'])
    assert (body['mayAccept'], body['problem']) == (False, None)


def test_req07_a_draft_that_stopped_with_a_question_is_not_judged(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, stop='needs-clarification')

    review = read_item(session, draft['review']).json()['prdReview']

    assert review['mayAct'] is True
    assert review['reshape']['features'] == [document_feature(library['billing'], 'Billing'),
                                             document_feature(library['invoices'], 'Invoices')]
    assert judged(review['reshape']) == NOT_JUDGED


def test_req07_a_closed_review_shows_no_problem(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    typed_already(draft)
    WorkItem.objects.filter(id=draft['review']).update(status='done')

    assert judged(reshape_of(session, draft['review'])) == NOT_JUDGED


def test_req07_after_an_acceptance_the_features_still_have_their_names(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    assert reshape_accept.accept(draft['review'], the_manager()) is None

    body = reshape_of(session, draft['review'])

    # The row of Refunds names the new document now, so its key is not
    # listed any more, and its name comes from the key.
    assert body['features'] == [document_feature(library['billing'], 'Billing'),
                                {'key': refunds(library), 'name': 'refunds', 'document': None}]
    assert judged(body) == NOT_JUDGED


def test_req07_the_review_of_a_prd_draft_has_reshape_null(lib, pm_agents):  # noqa: F811
    ada = person(REQUESTER)
    _, _, review_id, _ = prd_draft('done')
    assert reshape_of(ada, review_id) is None


# ------------------------------------------------------- REQ-08: the route

def test_req08_accept_of_a_merge_through_the_route(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    before = on_main()

    response = post_review(session, draft['review'], ACCEPT)

    assert response.status_code == 200, response.content
    assert (response.json()['id'], response.json()['status']) == (draft['review'], 'done')
    full_result_of_a_merge(draft, library, [library['billing'], library['invoices']])
    assert on_main() == merged_cells(before)


def test_req08_a_second_accept_answers_200_and_writes_nothing(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    assert post_review(session, draft['review'], ACCEPT).status_code == 200
    before = state()

    response = post_review(session, draft['review'], ACCEPT)

    assert response.status_code == 200, response.content
    assert response.json()['status'] == 'done'
    assert state() == before


def test_req07_accept_on_the_review_of_a_prd_draft_answers_400(lib, pm_agents):  # noqa: F811
    ada = person(REQUESTER)
    _, _, review_id, _ = prd_draft('done')
    status = WorkItem.objects.get(id=review_id).status
    before = snapshot()

    body = refused_review(post_review(ada, review_id, ACCEPT), before, 400, 'INVALID_REQUEST')

    assert 'feature draft' in body['message']
    assert WorkItem.objects.get(id=review_id).status == status


@pytest.mark.parametrize('item_id', [str(uuid.uuid4()), 'not-an-id'])
def test_req08_row01_an_unknown_or_malformed_id_answers_404(lib, library, session, item_id):  # noqa: F811
    accept_refused(session, item_id, 404, 'NOT_A_REVIEW_TASK')


def test_req08_row01_a_person_who_is_not_the_assignee_answers_403(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    accept_refused(person('bea'), draft['review'], 403, 'NOT_THE_ASSIGNEE')


@pytest.mark.parametrize('body', [{'action': 'accept', 'text': 'Looks good.'}, {'action': 'accept', 'id': 'x'}])
def test_req08_row01_unknown_keys_answer_400(lib, library, session, body):  # noqa: F811
    draft = drafted(lib, session, library)
    message = accept_refused(session, draft['review'], 400, 'INVALID_REQUEST', body)
    assert 'unknown keys' in message


def test_req08_a_refusal_of_judge_through_the_route_answers_its_code_and_writes_nothing(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    typed_already(draft)
    message = accept_refused(session, draft['review'], 409, 'DRAFT_INCOMPLETE')
    assert message == reshape_of(session, draft['review'])['problem']


def test_req07_send_back_of_a_feature_draft_reopens_the_drafting_task(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    text = 'Keep the invoices apart.'

    response = post_review(session, draft['review'], {'action': 'send-back', 'text': text})

    assert response.status_code == 200, response.content
    assert WorkItem.objects.get(id=draft['task']).status == 'ready'
    assert WorkItem.objects.get(id=draft['review']).status == 'done'
    assert list(WorkItemComment.objects.filter(work_item_id=draft['task']).values_list('author', 'body')) \
        == [('manager', send_back_comment('manager', [{'id': key(new), 'path': shown(new)}], text))]
    assert Artifact.objects.get(id=new.id).document_type_id is None


def test_req07_finish_of_a_feature_draft_closes_the_review_and_changes_no_document(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    main_before = on_main()

    response = post_review(session, draft['review'], {'action': 'finish'})

    assert response.status_code == 200, response.content
    assert WorkItem.objects.get(id=draft['review']).status == 'done'
    assert WorkItem.objects.get(id=draft['task']).status == 'done'
    assert Artifact.objects.get(id=new.id).document_type_id is None
    assert not ArtifactSupersession.objects.filter(superseding_id=new.id).exists()
    assert on_main() == main_before


def test_req08_accept_starts_with_no_transaction_and_no_lock_open(committed_lib, pm_agents, monkeypatch):  # noqa: F811
    """Real transactions: under ``db`` every test runs inside one."""
    library = _make_library(committed_lib)  # noqa: F811
    session = manager()  # noqa: F811
    draft = drafted(committed_lib, session, library)
    seen = []

    with CaptureQueriesContext(connection) as captured:
        def stand_in(review_id, caller):
            seen.append({'review': str(review_id), 'caller': caller.username,
                         'atomic': connection.in_atomic_block,
                         'statements': [query['sql'] for query in captured.captured_queries]})

        monkeypatch.setattr(reshape_accept, 'accept', stand_in)
        response = post_review(session, draft['review'], ACCEPT)

    assert response.status_code == 200, response.content
    [call] = seen
    assert (call['review'], call['caller'], call['atomic']) == (draft['review'], 'manager', False)
    locks = [sql for sql in call['statements']
             if 'pg_advisory_lock' in sql or 'FOR UPDATE' in sql or 'FOR NO KEY UPDATE' in sql]
    assert locks == [], call['statements']

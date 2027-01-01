"""
Decision and Approval Types REQ-11 (the key ``approval`` of the single read),
REQ-09 (the refusals of the modal's change and link routes), REQ-10 (the
empty agent list of a decision's choices) and REQ-13 (the "Decisions" list
shows no approval), through Core's real HTTP routes and session middleware,
against a real library repository.

The approvals are asked for through ``POST /api/approvals``, with the
helpers of ``test_library_approvals``.
"""

from __future__ import annotations

import io
import os
import uuid
from unittest import mock

import pytest
from django.core.management import call_command

from library import approvals, documents, work_item_changes
from library.work_item_choices import work_item_choices
from tests.test_library_app_support import lib
from tests.test_library_approvals import APPROVE, ASKER, ASSIGNEE, DOC, answer, asked, send_back, setup, tree_of
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item
from tests.test_library_work_item_changes import CHANGE_PERMISSION, change
from tests.test_library_work_item_links import (
    ADD_LINK_PERMISSION, REMOVE_LINK_PERMISSION, _grant, add, delete_link, link_between,
)
from workitems import approvals as approval_writes
from workitems import registry, store, write_gate
from workitems.models import WorkItem, WorkItemApproval, WorkItemHistory, WorkItemLink

__all__ = ['lib']

KEYS = {'document', 'documentExists', 'version', 'allows', 'doesNotAllow', 'requestedBy', 'requestedAt', 'state',
        'mayApprove', 'maySendBack', 'answeredBy', 'answeredAt', 'sentence'}


def card(client, item_id) -> dict:
    """The key ``approval`` of the single read; an approval has no choices."""
    response = read_item(client, str(item_id))
    assert response.status_code == 200, response.content
    body = response.json()
    assert body['choices'] is None
    assert set(body['approval']) == KEYS
    return body['approval']


def may(client, item_id) -> tuple[str, bool, bool]:
    shown = card(client, item_id)
    return shown['state'], shown['mayApprove'], shown['maySendBack']


def snapshot(item_id) -> tuple:
    item = WorkItem.all_objects.get(id=item_id)
    row = WorkItemApproval.objects.get(work_item_id=item_id)
    return (item.status, item.updated_at, item.assignee_user_id, item.assignee_agent_id,
            row.outcome, row.answered_by, WorkItemHistory.objects.filter(work_item_id=item_id).count(),
            set(WorkItemLink.objects.values_list('id', flat=True)))


# --------------------------------------------------------- REQ-11 the read

def test_req11_an_open_approval_gives_its_record_and_only_the_assignee_may_answer(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])

    shown = card(alice, row.work_item_id)

    assert shown == {
        'document': {'id': str(docs[DOC].id), 'path': f'{PROJECT}/{DOC}'},
        'documentExists': True,
        'version': {'commit': row.commit, 'sha256': row.sha256},
        'allows': 'Building the billing feature',
        'doesNotAllow': 'Releasing it',
        'requestedBy': ASKER,
        'requestedAt': row.requested_at.isoformat(),
        'state': 'open',
        'mayApprove': True,
        'maySendBack': True,
        'answeredBy': None,
        'answeredAt': None,
        'sentence': None,
    }
    assert may(session, row.work_item_id) == ('open', False, False)
    assert may(person('bob'), row.work_item_id) == ('open', False, False)


def test_req11_a_changed_document_may_only_be_sent_back_by_the_assignee(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    (tree_of(lib) / DOC).write_bytes(b'# A\n\nEdited after the request.\n')

    assert may(alice, row.work_item_id) == ('changed', False, True)
    assert may(session, row.work_item_id) == ('changed', False, False)
    assert card(alice, row.work_item_id)['documentExists'] is True


def test_req11_a_removed_document_is_changed_and_does_not_exist(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    os.remove(tree_of(lib) / DOC)

    shown = card(alice, row.work_item_id)

    assert (shown['state'], shown['documentExists'], shown['mayApprove'], shown['maySendBack']) == (
        'changed', False, False, True)


def test_req11_an_approved_approval_gives_its_answer_and_a_later_edit_does_not_alter_it(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    assert answer(alice, str(row.work_item_id), APPROVE).status_code == 200
    row.refresh_from_db()
    (tree_of(lib) / DOC).write_bytes(b'# A\n\nEdited after the answer.\n')

    with mock.patch.object(approvals, 'has_changed', side_effect=AssertionError('computed')):
        shown = card(alice, row.work_item_id)
        assert may(session, row.work_item_id) == ('approved', False, False)

    assert (shown['state'], shown['mayApprove'], shown['maySendBack']) == ('approved', False, False)
    assert (shown['answeredBy'], shown['answeredAt'], shown['sentence']) == (
        ASSIGNEE, row.answered_at.isoformat(), None)


def test_req11_a_sent_back_approval_gives_its_sentence(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    assert answer(alice, str(row.work_item_id), send_back('The table of costs is missing.')).status_code == 200
    row.refresh_from_db()

    for client in (alice, session):
        shown = card(client, row.work_item_id)
        assert (shown['state'], shown['mayApprove'], shown['maySendBack'], shown['answeredBy'],
                shown['answeredAt'], shown['sentence']) == (
            'sent-back', False, False, ASSIGNEE, row.answered_at.isoformat(), 'The table of costs is missing.')


@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_req11_an_item_closed_without_an_outcome_is_closed(lib, status):
    """§4, Migration: a closed item without an outcome was not approved. The
    store refuses the move, so the row is written as an earlier release
    could have left it."""
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    WorkItem.objects.filter(id=row.work_item_id).update(status=status)

    with mock.patch.object(approvals, 'has_changed', side_effect=AssertionError('computed')):
        assert may(alice, row.work_item_id) == ('closed', False, False)
        assert may(session, row.work_item_id) == ('closed', False, False)


def test_req11_an_item_that_is_not_an_approval_has_a_null_approval_and_its_choices(lib):
    alice = person(ASSIGNEE)
    task = new_item(assigneeUser=ASSIGNEE)
    body = read_item(alice, task).json()
    assert body['approval'] is None
    assert body['choices'] is not None


def test_req11_a_list_of_50_approvals_reads_no_file_and_holds_no_approval_key(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    for _ in range(49):
        approval_writes.create(
            item_id=uuid.uuid4(), project=PROJECT, assignee=ASSIGNEE, title='Approve it',
            artifact_id=docs[DOC].id, document_path=row.document_path, commit=row.commit, sha256=row.sha256,
            allows='This', does_not_allow='That', actor=ASKER, origin=write_gate.Origins.ADMIN_UI)
    assert WorkItemApproval.objects.count() == 50

    refusal = AssertionError('the list read opened a document')
    with mock.patch.object(documents, 'read_bytes', side_effect=refusal), \
            mock.patch.object(approvals, 'main_bytes', side_effect=refusal), \
            mock.patch.object(approvals, 'has_changed', side_effect=refusal), \
            mock.patch.object(approvals, 'document_exists', side_effect=refusal):
        response = session.get('/api/work-items', {'type': 'approval'})

    assert response.status_code == 200, response.content
    listed = response.json()
    assert len(listed) == 50
    assert not any('approval' in entry for entry in listed)


# ------------------------------------------- REQ-09 the modal's routes refuse

def _refused_is_approval(response) -> None:
    assert response.status_code == 409, response.content
    assert response.json() == {'error': 'IS_APPROVAL',
                               'message': 'This is an approval. Its assignee approves it or sends it back.'}


@pytest.mark.parametrize('closed', [False, True])
def test_req09_the_change_route_refuses_an_approval_open_or_closed(lib, closed):
    alice, session, docs = setup(lib)
    person('bob')
    row = asked(session, docs[DOC])
    if closed:
        assert answer(alice, str(row.work_item_id), APPROVE).status_code == 200
    _grant(ASSIGNEE, CHANGE_PERMISSION)
    before = snapshot(row.work_item_id)

    for fields in ({'status': 'done'}, {'status': 'cancelled'}, {'status': 'ready'},
                   {'assigneeUser': None}, {'assigneeUser': 'bob'}):
        _refused_is_approval(change(alice, str(row.work_item_id), **fields))

    assert snapshot(row.work_item_id) == before
    assert callable(work_item_changes.check_not_approval)


def test_req09_the_link_routes_refuse_at_the_approval_and_another_item_may_link_to_it(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    _grant(ASSIGNEE, ADD_LINK_PERMISSION, REMOVE_LINK_PERMISSION)
    task = new_item(assigneeUser=ASSIGNEE)
    existing = link_between(task, str(row.work_item_id))
    before = snapshot(row.work_item_id)

    _refused_is_approval(add(alice, str(row.work_item_id), task, 'relates-to'))
    _refused_is_approval(delete_link(alice, str(row.work_item_id), existing))
    assert snapshot(row.work_item_id) == before

    # From the other item's modal, a link to the approval is added and removed.
    response = add(alice, task, str(row.work_item_id), 'relates-to')
    assert response.status_code == 200, response.content
    added = WorkItemLink.objects.get(from_work_item_id=task, to_work_item_id=row.work_item_id,
                                     link_type='relates-to')
    assert delete_link(alice, task, str(added.id)).status_code == 200
    assert WorkItem.objects.get(id=row.work_item_id).status == 'ready'


# ------------------------------------------------- REQ-10 a decision's agents

def test_req10_a_decision_offers_no_agent_and_other_types_keep_theirs(lib):
    assert work_item_choices(PROJECT, store.DECISION_TYPE)['agents'] == []
    for item_type in ('task', 'subtask', 'story'):
        assert work_item_choices(PROJECT, item_type)['agents'] == registry.get_installed_project_agents(PROJECT)


# --------------------------------------- REQ-13 the "Decisions" list is kept

def test_req13_the_decisions_list_is_the_same_before_and_after_typing_and_never_an_approval(lib):
    alice, session, docs = setup(lib)
    decision, _tasks = new_decision(assignee=ASSIGNEE)
    asked(session, docs[DOC])
    # As before migration 0028: the decision still has the type `task`.
    WorkItem.objects.filter(id=decision).update(type='task')

    def listed():
        response = alice.get('/api/decisions', {'state': 'all'})
        assert response.status_code == 200, response.content
        return response.json()

    before = listed()
    call_command('type_decisions', stdout=io.StringIO())
    assert WorkItem.objects.get(id=decision).type == store.DECISION_TYPE
    after = listed()

    assert [entry['id'] for entry in before] == [entry['id'] for entry in after] == [decision]
    assert not WorkItem.objects.filter(id__in=[entry['id'] for entry in after], type='approval').exists()

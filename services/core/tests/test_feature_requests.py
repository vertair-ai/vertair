"""
Reshape Features REQ-01 to REQ-03: ``POST /api/feature-requests`` through
Core's real HTTP routes, session middleware and CSRF check, against the real
assignment check, write gate and a project's library repository whose files
are read from ``main``, and, for the requests that arrive at the same
moment, two real database connections.

The features, their state and their PRDs are those of the Features view
(``library.features``); these tests make them as its own tests do.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth.models import Group
from django.test import Client

from artifacts.definition_steps import (
    DRAFTS_LINK_TYPE, FEATURE_STEP_IRI, FEATURE_STEP_NAME_PREFIX, PRD_STEP_IRI, REVIEWS_LINK_TYPE,
)
from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactSupersession
from library import feature_requests, gitrepo
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib, person as library_person
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_document_projects import NAMED, OTHER, SHELF
from tests.test_v82_audit_story_support import ADJUDICATING, BARE_PROJECT, DRAFTING
from workitems import assignment, project_config, registry, store
from workitems.models import WorkItem, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents']

URL = '/api/feature-requests'
FOLDER = 'strategy'
NO_TEXT = 'The person gave no further text.'

PAY_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Billing | Required | [billing.md](features/billing.md) |\n'
    '| Invoices | Required | [invoices.md](features/invoices.md) |\n'
    '| Refunds | Optional | to be drafted |\n'
)
SHIP_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Tracking | Required | [tracking.md](features/tracking.md) |\n'
)


# ------------------------------------------------------------------ helpers

def record(path: str) -> Artifact:
    return Artifact.objects.get(file=f'git/{PROJECT}/{FOLDER}/{path}')


def typed(path: str, document_type: str, *, prd: Artifact | None = None, status: str | None = None) -> Artifact:
    Artifact.objects.filter(file=f'git/{PROJECT}/{FOLDER}/{path}').update(
        document_type_id=document_type, governing_prd=prd, status=status)
    return record(path)


def _make_library(env) -> dict:
    """Two PRDs with a readable capability table, one without; three planned
    specifications and one planned row of a table; a specification of the
    PRD without a table, and one without a PRD."""
    import_into(env, PROJECT, {
        'prds/pay/PRD.md': ('# Payments\n\n' + PAY_TABLE).encode(),
        'prds/pay/features/billing.md': b'# Feature Specification: Billing\n',
        'prds/pay/features/invoices.md': b'# Feature Specification: Invoices\n',
        'prds/ship/PRD.md': ('# Shipping\n\n' + SHIP_TABLE).encode(),
        'prds/ship/features/tracking.md': b'# Feature Specification: Tracking\n',
        'prds/know/PRD.md': b'# Knowing\n\nNo table here.\n',
        'prds/know/features/recall.md': b'# Feature Specification: Recall\n',
        'loose/features/lone.md': b'# Feature Specification: Lone\n',
    }, folder=FOLDER)
    pay = typed('prds/pay/PRD.md', PRD_TYPE)
    ship = typed('prds/ship/PRD.md', PRD_TYPE)
    know = typed('prds/know/PRD.md', PRD_TYPE)
    return {
        'pay': pay, 'ship': ship, 'know': know,
        'billing': typed('prds/pay/features/billing.md', FEATURE_TYPE, prd=pay, status='Draft'),
        'invoices': typed('prds/pay/features/invoices.md', FEATURE_TYPE, prd=pay, status='Draft'),
        'tracking': typed('prds/ship/features/tracking.md', FEATURE_TYPE, prd=ship, status='Draft'),
        'recall': typed('prds/know/features/recall.md', FEATURE_TYPE, prd=know, status='Draft'),
        'lone': typed('loose/features/lone.md', FEATURE_TYPE, status='Draft'),
    }


@pytest.fixture
def library(lib, pm_agents):  # noqa: F811
    return _make_library(lib)


def key(document: Artifact) -> str:
    return str(document.id)


def refunds(library) -> str:
    """The key of the planned row without a document."""
    return f'{library["pay"].id}:refunds'


def request_body(library, **changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'action': 'merge',
            'features': [key(library['billing']), key(library['invoices'])], 'text': 'One page for both.',
            **changes}
    return {name: value for name, value in body.items() if value is not ...}


def other_merge(library, **changes) -> dict:
    """A second merge, which shares Billing with ``request_body``'s."""
    return request_body(library, **{'features': [key(library['billing']), refunds(library)],
                                    'text': 'Refunds beside billing.', **changes})


def ask(client: Client, body, *, token: str | None = None):
    return client.post(URL, data=body if isinstance(body, bytes) else json.dumps(body),
                       content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def counts() -> tuple[int, int, int]:
    return WorkItem.all_objects.count(), WorkItemLink.objects.count(), WorkItemHistory.objects.count()


def library_state() -> tuple:
    """Every record, and ``main``'s commit with the working tree's state."""
    repo = gitrepo.Repo(PROJECT)
    return (sorted(Artifact.objects.values_list('file', 'document_type', 'status', 'governing_prd', 'updated_at')),
            repo.git('rev-parse', 'HEAD').stdout, repo.git('status', '--porcelain', work_tree=True).stdout)


def refused(response, status: int, error: str) -> str:
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    return response.json()['message']


def nothing_written(before) -> None:
    assert counts() == before


# ----------------------------------------------------------------- REQ-01

def test_req01_a_merge_creates_one_step_item_one_ready_drafting_task_and_one_drafts_link(library):
    session = manager()
    body = request_body(library)
    before = library_state()

    response = ask(session, body)

    assert response.status_code == 201, response.content
    assert counts()[:2] == (2, 1)
    task = WorkItem.objects.get(pk=body['id'])
    step = task.parent
    assert response.json() == {'stepItem': str(step.id), 'draftingTask': body['id']}
    assert (step.type, step.display_name, step.status, step.parent_id, step.assignee_agent_id, step.project) == (
        FEATURE_STEP_IRI, '4 Draft feature docs: Merge Billing + Invoices', 'proposed', None, None, PROJECT)
    assert (task.type, task.display_name, task.status, task.assignee_agent_id, task.assignee_user_id,
            task.project) == (
        'task', 'Draft Feature Specification: Merge Billing + Invoices', 'ready', DRAFTING, None, PROJECT)
    [link] = WorkItemLink.objects.all()
    assert (link.from_work_item_id, link.to_work_item_id, link.link_type) == (task.id, step.id, DRAFTS_LINK_TYPE)
    assert set(WorkItemHistory.objects.values_list('actor', flat=True)) == {'manager'}
    assert library_state() == before


def test_req01_a_title_over_120_characters_is_cut_and_ends_with_an_ellipsis(lib, pm_agents):  # noqa: F811
    library = _make_library(lib)
    long_name = 'Very long name ' * 12
    # A later import changes the file on main; the record stays.
    import_into(lib, PROJECT, {'prds/pay/features/billing.md': f'# Feature Specification: {long_name}\n'.encode()},
                folder=FOLDER, name='longer')
    body = request_body(library)
    assert ask(manager(), body).status_code == 201
    title = WorkItem.objects.get(pk=body['id']).display_name.removeprefix('Draft Feature Specification: ')
    assert len(title) == 120 and title.endswith('\u2026')
    assert title.startswith('Merge Very long name')


def test_req01_a_repeat_answers_200_with_the_same_items_whatever_their_statuses_and_writes_nothing(library):
    session = manager()
    body = request_body(library)
    first = ask(session, body).json()
    store.transition_status(first['draftingTask'], 'in-progress', actor='tester')
    before = counts()

    again = ask(session, {**body, 'features': list(reversed(body['features']))})

    assert again.status_code == 200, again.content
    assert again.json() == first
    nothing_written(before)


def test_req01_an_empty_merge_text_equals_the_sentence_that_the_description_holds(library):
    session = manager()
    body = request_body(library, text='')
    first = ask(session, body)
    assert first.status_code == 201
    assert WorkItem.objects.get(pk=body['id']).description.endswith('\n\n' + NO_TEXT)
    assert ask(session, {**body, 'text': NO_TEXT}).status_code == 200
    assert ask(session, body).status_code == 200


def test_req01_a_repeat_is_found_before_the_refusals_of_the_project_the_person_and_the_features(
        library, permissive_jira):
    session = manager()
    body = request_body(library)
    first = ask(session, body).json()
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    again = ask(session, body)
    assert again.status_code == 200, again.content
    assert again.json() == first
    nothing_written(before)


@pytest.mark.parametrize('change', ['text', 'features', 'project'])
def test_req01_the_same_id_with_other_values_answers_409_id_in_use(library, change):
    session = manager()
    body = request_body(library)
    ask(session, body)
    other = {'text': {'text': 'Something else.'},
             'features': {'features': [key(library['billing']), refunds(library)]},
             'project': {'project': BARE_PROJECT}}[change]
    before = counts()
    refused(ask(session, {**body, **other}), 409, 'ID_IN_USE')
    nothing_written(before)


def test_req01_the_same_body_by_another_person_answers_409_id_in_use(library):
    body = request_body(library)
    ask(manager(), body)
    before = counts()
    refused(ask(manager('second'), body), 409, 'ID_IN_USE')
    nothing_written(before)


def test_req01_the_id_of_another_work_item_or_of_a_prd_request_answers_409_id_in_use(library):
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'a task'},
                           actor='manager')
    before = counts()
    refused(ask(manager(), request_body(library, id=item_id)), 409, 'ID_IN_USE')
    nothing_written(before)


@pytest.mark.parametrize('deleted', ['draftingTask', 'stepItem'])
def test_req01_the_id_of_a_deleted_task_or_of_a_task_whose_step_item_is_deleted_answers_409(library, deleted):
    session = manager()
    body = request_body(library)
    first = ask(session, body).json()
    store.mark_work_item_deleted(first[deleted], actor='admin')
    before = counts()
    assert 'deleted' in refused(ask(session, body), 409, 'ID_IN_USE')
    nothing_written(before)


# ----------------------------------------------------------------- REQ-02

@pytest.mark.parametrize('change', [
    {'id': ...}, {'id': 'malformed'}, {'id': 7}, {'project': ...}, {'project': ''}, {'project': 7},
    {'action': ...}, {'action': 'join'}, {'features': ...}, {'features': 'billing'}, {'features': []},
    {'features': ['one']}, {'features': ['one', 'one']}, {'features': ['one', 7]}, {'features': ['one', 'a b']},
    {'text': ...}, {'text': None}, {'text': 'a\0b'}, {'actor': 'alice'}, {'stepItem': str(uuid.uuid4())},
])
def test_req02_row_3_a_body_that_breaks_the_table_answers_400(library, change):
    before = counts()
    refused(ask(manager(), request_body(library, **change)), 400, 'INVALID_REQUEST')
    nothing_written(before)


@pytest.mark.parametrize('features', [None, 'one'])
def test_req02_row_3_a_split_answers_400_with_the_sentence_and_creates_no_work_item(library, features):
    """Core knows only the merge: ``split`` is refused as every other
    action, with one feature or with the two of a merge."""
    change = {'action': 'split'}
    if features is not None:
        change['features'] = [key(library['billing'])]
    body = request_body(library, **change)
    before = counts()
    message = refused(ask(manager(), body), 400, 'INVALID_REQUEST')
    assert message == 'The key action must be merge.'
    nothing_written(before)
    assert not WorkItem.all_objects.filter(pk=body['id']).exists()


@pytest.mark.parametrize('text', ['', ' \n'])
def test_req02_row_3_a_merge_with_an_empty_or_blank_text_is_accepted(library, text):
    body = request_body(library, text=text)
    assert ask(manager(), body).status_code == 201
    assert WorkItem.objects.get(pk=body['id']).description.endswith('\n\n' + NO_TEXT)


@pytest.mark.parametrize('body', [b'', b'not json', b'[]', b'null'])
def test_req02_row_3_a_body_that_is_no_object_answers_400(library, body):
    before = counts()
    refused(ask(manager(), body), 400, 'INVALID_REQUEST')
    nothing_written(before)


def test_req02_row_1_no_session_answers_401_with_login_and_an_agent_403(library):
    before = counts()
    response = ask(Client(), request_body(library), token='')
    assert response.status_code == 401
    assert response.json()['login']
    token = issue(AGENT).token
    assert Client().post(URL, data=json.dumps(request_body(library)), content_type='application/json',
                         headers=bearer(token)).status_code == 403
    nothing_written(before)


def test_req02_row_2_a_person_who_may_not_add_work_items_answers_403_and_names_the_request(library):
    before = counts()
    message = refused(ask(library_person('alice'), request_body(library)), 403, 'MAY_NOT_REQUEST')
    assert 'merge' in message and 'workitems.add_workitem' in message
    nothing_written(before)


def test_req02_row_2_comes_before_row_3(library):
    refused(ask(library_person('alice'), b'not json'), 403, 'MAY_NOT_REQUEST')


def test_req02_row_5_an_unknown_project_answers_400(library):
    before = counts()
    refused(ask(manager(), request_body(library, project='unheard-of')), 400, 'UNKNOWN_PROJECT')
    nothing_written(before)


def test_req02_row_6_a_person_who_cannot_be_assigned_answers_409_with_the_request_in_the_sentence(library):
    session = manager()
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    body = request_body(library)
    before = counts()
    message = refused(ask(session, body), 409, 'REQUESTER_NOT_ASSIGNABLE')
    assert message.startswith('You cannot be assigned a work item, so you cannot request a merge.')
    nothing_written(before)


def test_req02_row_6_a_project_without_the_drafting_agent_answers_409_agent_not_enabled(library):
    before = counts()
    message = refused(ask(manager(), request_body(library, project=BARE_PROJECT)), 409, 'AGENT_NOT_ENABLED')
    assert DRAFTING in message and 'merge' in message
    nothing_written(before)


def test_req02_row_6_a_project_whose_gate_does_not_record_answers_409_with_the_gates_code(
        library, permissive_jira):
    session = manager()
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    message = refused(ask(session, request_body(library)), 409, 'WRITE_GATE_REJECTED')
    assert 'requesting a merge' in message
    nothing_written(before)
    assert permissive_jira.received == []


def test_req02_row_7_an_unknown_key_answers_409_and_names_it_before_a_replaced_feature(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['billing'], actor='tester')
    unknown = str(uuid.uuid4())
    before = counts()
    message = refused(ask(manager(), request_body(library, features=[key(library['billing']), unknown])),
                      409, 'UNKNOWN_FEATURE')
    assert unknown in message
    nothing_written(before)


def test_req02_row_8_a_replaced_feature_answers_409_before_one_that_is_not_planned(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['invoices'], actor='tester')
    Artifact.objects.filter(pk=library['billing'].pk).update(status='In Progress')
    before = counts()
    message = refused(ask(manager(), request_body(library)), 409, 'FEATURE_REPLACED')
    assert 'Invoices' in message
    nothing_written(before)


@pytest.mark.parametrize('status,named', [('In Progress', 'In Progress'), ('Delivered', 'Delivered'),
                                          (None, 'It has no stories, and its document has no status.')])
def test_req02_row_9_a_feature_that_is_not_planned_answers_409_and_names_its_state(library, status, named):
    Artifact.objects.filter(pk=library['invoices'].pk).update(status=status)
    before = counts()
    message = refused(ask(manager(), request_body(library)), 409, 'FEATURE_NOT_PLANNED')
    assert 'Invoices' in message and named in message
    nothing_written(before)


def test_req02_row_10_a_feature_without_a_prd_answers_409(library):
    before = counts()
    message = refused(ask(manager(), request_body(library, features=[key(library['lone']), key(library['billing'])])),
                      409, 'FEATURE_WITHOUT_PRD')
    assert 'Lone' in message
    nothing_written(before)


def test_req02_row_11_features_of_two_prds_answer_409_and_name_the_prds(library):
    before = counts()
    message = refused(ask(manager(), request_body(
        library, features=[key(library['billing']), key(library['tracking'])])), 409, 'FEATURES_OF_TWO_PRDS')
    assert 'Payments' in message and 'Shipping' in message
    nothing_written(before)


def test_req02_row_12_a_prd_whose_table_cannot_be_read_answers_409_and_names_it(lib, library):  # noqa: F811
    # A second planned feature of the PRD without a table, so that a merge
    # can name two.
    import_into(lib, PROJECT, {'prds/know/features/memory.md': b'# Feature Specification: Memory\n'},
                folder=FOLDER, name='memory')
    memory = typed('prds/know/features/memory.md', FEATURE_TYPE, prd=library['know'], status='Draft')
    before = counts()
    message = refused(ask(manager(), request_body(library, features=[key(library['recall']), key(memory)])), 409,
                      'PRD_NOT_READABLE')
    assert 'Knowing' in message
    nothing_written(before)


def test_req02_row_13_a_feature_in_another_open_request_answers_409_with_its_drafting_task(library):
    session = manager()
    first = ask(session, request_body(library)).json()
    before = counts()
    response = ask(session, other_merge(library))
    message = refused(response, 409, 'FEATURE_IN_REQUEST')
    assert 'Billing' in message and first['draftingTask'] in message
    assert response.json()['draftingTask'] == first['draftingTask']
    nothing_written(before)


def test_req02_a_stopped_request_frees_its_features_unless_its_review_task_is_open(library):
    session = manager()
    first = ask(session, request_body(library)).json()
    # The status is set directly: the review task that a stop creates is
    # another track's, and this test makes its own.
    WorkItem.objects.filter(pk=first['draftingTask']).update(status='cancelled')
    review = str(uuid.uuid4())
    store.create_work_item({'id': review, 'project': PROJECT, 'type': 'task', 'displayName': 'review'},
                           actor='tester')
    store.create_link(review, first['draftingTask'], REVIEWS_LINK_TYPE, actor='tester')
    refused(ask(session, other_merge(library)), 409, 'FEATURE_IN_REQUEST')
    WorkItem.objects.filter(pk=review).update(status='done')
    assert ask(session, other_merge(library)).status_code == 201


def test_req02_a_deleted_request_frees_its_features(library):
    session = manager()
    first = ask(session, request_body(library)).json()
    store.mark_work_item_deleted(first['stepItem'], actor='admin')
    assert ask(session, other_merge(library)).status_code == 201


def test_req02_feature_refusals_gives_every_unknown_key_then_every_replaced_one_then_every_one_not_planned(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['billing'], actor='tester')
    Artifact.objects.filter(pk=library['invoices'].pk).update(status='Delivered')
    unknown = str(uuid.uuid4())
    found = feature_requests.feature_refusals(
        PROJECT, [key(library['invoices']), key(library['billing']), unknown, refunds(library)])
    assert [(r.key, r.code) for r in found] == [
        (unknown, 'UNKNOWN_FEATURE'), (key(library['billing']), 'FEATURE_REPLACED'),
        (key(library['invoices']), 'FEATURE_NOT_PLANNED')]
    assert all(r.message for r in found)


# -------------------------------------------------------------- REQ-03

def test_req03_the_description_holds_the_block_then_the_text_as_it_was_written(library):
    text = 'Line one.\n\n- Feature: ' + key(library['tracking']) + ' | elsewhere.md\nRequest: split\n'
    body = request_body(library, features=[key(library['billing']), refunds(library)], text=text)
    assert ask(manager(), body).status_code == 201
    pay = library['pay']
    assert WorkItem.objects.get(pk=body['id']).description == (
        'Produced type: Feature Specification\n'
        'Request: merge\n'
        f'Folder: {PROJECT}/{FOLDER}/prds/pay/features\n'
        f'Governing PRD: {pay.id} | {PROJECT}/{FOLDER}/prds/pay/PRD.md\n'
        f'- Feature: {key(library["billing"])} | {PROJECT}/{FOLDER}/prds/pay/features/billing.md\n'
        f'- Feature: {refunds(library)} | no document\n'
        '\n' + text)


def test_req03_a_round_trip_gives_the_same_action_prd_and_features_and_the_text_adds_no_feature(library):
    text = '- Feature: ' + key(library['tracking']) + ' | elsewhere.md'
    body = request_body(library, text=text)
    first = ask(manager(), body).json()
    request = feature_requests.reshape_request(WorkItem.objects.get(pk=body['id']))
    assert request is not None
    assert (request.action, request.prd_id, request.prd_path, request.folder) == (
        'merge', str(library['pay'].id), f'{PROJECT}/{FOLDER}/prds/pay/PRD.md', f'{PROJECT}/{FOLDER}/prds/pay/features')
    assert [(f.key, f.path) for f in request.features] == [
        (key(library['billing']), f'{PROJECT}/{FOLDER}/prds/pay/features/billing.md'),
        (key(library['invoices']), f'{PROJECT}/{FOLDER}/prds/pay/features/invoices.md')]
    assert (str(request.step.id), request.title, request.text) == (
        first['stepItem'], 'Merge Billing + Invoices', text)


def test_req03_a_drafting_task_under_a_versions_step_item_or_a_prd_step_item_is_no_request(library):
    session = manager()
    body = request_body(library)
    ask(session, body)
    task = WorkItem.objects.get(pk=body['id'])
    step = task.parent
    assert feature_requests.reshape_request(task) is not None
    version = str(uuid.uuid4())
    store.create_work_item({'id': version, 'project': PROJECT, 'type': 'version', 'displayName': 'v1'},
                           actor='tester')
    WorkItem.objects.filter(pk=step.pk).update(parent_id=version)
    assert feature_requests.reshape_request(WorkItem.objects.get(pk=task.pk)) is None
    WorkItem.objects.filter(pk=step.pk).update(parent_id=None, type=PRD_STEP_IRI)
    assert feature_requests.reshape_request(WorkItem.objects.get(pk=task.pk)) is None


def test_req03_a_description_whose_block_cannot_be_read_is_no_request(library):
    body = request_body(library)
    ask(manager(), body)
    task = WorkItem.objects.get(pk=body['id'])
    for broken in ('', task.description.replace('Request: merge', 'Request: join'),
                   task.description.replace('Request: merge', 'Request: split'),
                   task.description.replace('Produced type: Feature Specification\n', ''),
                   task.description.replace('\n- Feature', '\n\n- Feature', 1)):
        task.description = broken
        assert feature_requests.reshape_request(task) is None
    assert FEATURE_STEP_NAME_PREFIX == '4 Draft feature docs: '


# -------------------------------------------------- at the same moment

def _held_at_the_link(monkeypatch):
    """``store.create_link`` that holds the first request, inside its
    transaction and its locks, until ``commit`` is set."""
    created, commit = threading.Event(), threading.Event()
    real = store.create_link

    def held_link(*args, **kwargs):
        if not created.is_set():
            created.set()
            assert commit.wait(15)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_link', held_link)
    return created, commit


def test_req02_two_equal_requests_at_the_same_moment_give_one_task_and_both_answers_have_its_id(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    """Two real connections. The first request holds its uncommitted rows at
    the link, with the PRD's row locked, until PostgreSQL reports the second
    one waiting on that lock."""
    library = _make_library(committed_lib)
    session = manager()
    token = csrf(session)
    body = request_body(library)
    created, commit = _held_at_the_link(monkeypatch)
    first = in_thread(lambda: ask(session, body, token=token))
    assert created.wait(15)
    second = in_thread(lambda: ask(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert one.json()['draftingTask'] == body['id']
    assert counts()[:2] == (2, 1)
    assert WorkItem.objects.filter(status='ready', assignee_agent_id=DRAFTING).count() == 1


def test_req02_two_different_requests_at_the_same_moment_that_share_a_feature_give_one_task(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    library = _make_library(committed_lib)
    session = manager()
    token = csrf(session)
    merge, other = request_body(library), other_merge(library)
    created, commit = _held_at_the_link(monkeypatch)
    first = in_thread(lambda: ask(session, merge, token=token))
    assert created.wait(15)
    second = in_thread(lambda: ask(session, other, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert one.status_code == 201, one.content
    refused(two, 409, 'FEATURE_IN_REQUEST')
    assert two.json()['draftingTask'] == merge['id']
    assert counts()[:2] == (2, 1)


# ------------------------------------------- Shared Library REQ-09

SHELF_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Alpha | Required | [alpha.md](features/alpha.md) |\n'
    '| Beta | Required | [beta.md](features/beta.md) |\n'
    '| Gamma | Optional | to be drafted |\n'
    '| Delta | Optional | to be drafted |\n'
)


def shelf_record(path: str) -> Artifact:
    return Artifact.objects.get(file=f'git/{SHELF}/{FOLDER}/{path}')


def shelf_typed(path: str, document_type: str, *, prd: Artifact | None = None, projects=(),
                status: str | None = None) -> Artifact:
    Artifact.objects.filter(file=f'git/{SHELF}/{FOLDER}/{path}').update(
        document_type_id=document_type, governing_prd=prd, projects=list(projects), status=status)
    return shelf_record(path)


@pytest.fixture
def shared_registry(settings, tmp_path):
    """The registry fixture of ``test_document_projects`` with the agents
    that a request to merge needs: the two projects NAMED and OTHER, and
    BARE_PROJECT without the drafting agent; read again as at a restart, and
    the present one restored after the test."""
    agents = ['refinement-agent', 'backend-agent', DRAFTING, ADJUDICATING]
    path = tmp_path / 'projects-shared-merge.json'
    path.write_text(json.dumps({'projects': [
        {'name': NAMED, 'jiraProjectKey': 'AT', 'agents': agents},
        {'name': OTHER, 'jiraProjectKey': 'BO', 'agents': agents},
        {'name': BARE_PROJECT, 'jiraProjectKey': 'BP', 'agents': ['refinement-agent', 'backend-agent']},
    ]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def make_shelf(env) -> dict:
    """The one library SHELF, which no project is named after. A PRD of
    OTHER and NAMED, in that order, whose table names Alpha of NAMED and
    Beta of OTHER and has the planned rows Gamma and Delta; a specification
    of the PRD without a project."""
    import_into(env, SHELF, {
        'shared/PRD.md': ('# Both\n\n' + SHELF_TABLE).encode(),
        'shared/features/alpha.md': b'# Feature Specification: Alpha\n',
        'shared/features/beta.md': b'# Feature Specification: Beta\n',
        'shared/features/loose.md': b'# Feature Specification: Loose\n',
    }, folder=FOLDER)
    prd = shelf_typed('shared/PRD.md', PRD_TYPE, projects=[OTHER, NAMED])
    return {
        'prd': prd,
        'alpha': shelf_typed('shared/features/alpha.md', FEATURE_TYPE, prd=prd, projects=[NAMED], status='Draft'),
        'beta': shelf_typed('shared/features/beta.md', FEATURE_TYPE, prd=prd, projects=[OTHER], status='Draft'),
        'loose': shelf_typed('shared/features/loose.md', FEATURE_TYPE, prd=prd, status='Draft'),
    }


@pytest.fixture
def shelf(lib, shared_registry):  # noqa: F811
    return make_shelf(lib)


def row(shelf, name: str) -> str:
    return f'{shelf["prd"].id}:{name}'


def shelf_body(shelf, features, project: str = NAMED) -> dict:
    return {'id': str(uuid.uuid4()), 'project': project, 'action': 'merge', 'features': features,
            'text': 'One page.'}


def test_shared_req09_features_of_two_projects_answer_400_with_both_names_and_nothing_is_created(shelf):
    before = counts()
    message = refused(ask(manager(), shelf_body(shelf, [key(shelf['alpha']), key(shelf['beta'])])), 400,
                      'FEATURES_OF_TWO_PROJECTS')
    assert NAMED in message and OTHER in message and 'Beta' in message
    nothing_written(before)


def test_shared_req09_a_planned_row_of_a_shared_prd_belongs_to_each_of_its_projects(shelf):
    session = manager()
    for project in (NAMED, OTHER):
        response = ask(session, shelf_body(shelf, [row(shelf, 'gamma'), row(shelf, 'delta')], project))
        assert response.status_code == 201, response.content
        step = WorkItem.objects.get(id=response.json()['stepItem'])
        assert step.project == project


def test_shared_req09_a_planned_row_merges_with_a_specification_of_the_project_of_the_request(shelf):
    alice = manager()
    response = ask(alice, shelf_body(shelf, [key(shelf['alpha']), row(shelf, 'gamma')]))
    assert response.status_code == 201, response.content
    refused(ask(alice, shelf_body(shelf, [key(shelf['beta']), row(shelf, 'delta')])), 400,
            'FEATURES_OF_TWO_PROJECTS')


def test_shared_req09_a_specification_without_a_project_is_refused_and_the_prds_projects_are_named(shelf):
    before = counts()
    message = refused(ask(manager(), shelf_body(shelf, [key(shelf['alpha']), key(shelf['loose'])])), 400,
                      'FEATURES_OF_TWO_PROJECTS')
    assert 'Loose' in message and 'missing' in message
    assert f'{OTHER}, {NAMED}' in message
    nothing_written(before)


def test_shared_req09_a_key_that_no_project_has_keeps_409_unknown_feature_and_stands_first(shelf):
    unknown = str(uuid.uuid4())
    before = counts()
    message = refused(ask(manager(), shelf_body(shelf, [key(shelf['beta']), unknown])), 409, 'UNKNOWN_FEATURE')
    assert unknown in message
    nothing_written(before)


def test_shared_req09_the_project_checks_stand_before_the_features(shelf):
    """Row 6 (``AGENT_NOT_ENABLED``) still answers before any feature is
    looked at."""
    before = counts()
    refused(ask(manager(), shelf_body(shelf, [key(shelf['alpha']), key(shelf['beta'])], BARE_PROJECT)), 409,
            'AGENT_NOT_ENABLED')
    nothing_written(before)


def test_shared_req09_feature_refusals_orders_the_new_code_after_unknown_and_gives_its_status(shelf):
    ArtifactSupersession.objects.create(superseding=shelf['loose'], superseded=shelf['alpha'], actor='tester')
    unknown = str(uuid.uuid4())
    found = feature_requests.feature_refusals(NAMED, [key(shelf['alpha']), key(shelf['beta']), unknown])
    assert [(r.key, r.code, r.status) for r in found] == [
        (unknown, 'UNKNOWN_FEATURE', 409), (key(shelf['beta']), 'FEATURES_OF_TWO_PROJECTS', 400),
        (key(shelf['alpha']), 'FEATURE_REPLACED', 409)]
    assert found[1].refused().response.status_code == 400

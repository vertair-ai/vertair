"""
Reshape Features REQ-08, rows 2 to 12, and the order of its locks:
``library.reshape_accept.accept`` against the real assignment check, write
gate, row locks and a project's library repository whose files are read
from ``main``.

The request is made through ``POST /api/feature-requests``
(``library.feature_requests``), and its review task is the one Core creates
when the drafting task stops (``workitems.prd_review``). The draft is
imported to ``main`` and linked to the step item, as the drafting agent
links it. A draft that passes every check is accepted: ``accept`` ends
normally and its review task is done (the writes are proved in
``test_reshape_accept_writes``). The test of the lock order stops the
acceptance where its writes begin. Every refusal is proved to change no document, no
metadata, no link, no task and not ``main``.
"""

from __future__ import annotations

import json
import os
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext

from artifacts.definition_steps import REVIEWS_LINK_TYPE
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from library import feature_requests, gitrepo, reshape_accept
from library.prd_reviews import Refused
from tests.jira_fixture import permissive_jira
from tests.test_feature_requests import (
    FOLDER, NAMED, OTHER, PAY_TABLE, SHELF, _make_library, ask, key, record, refunds, request_body, row,
    shared_registry, shelf, shelf_body, shelf_record,
)
from tests.test_library_app_support import committed_lib, git, lib
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from tests.test_v82_audit_story_support import DRAFTING
from workitems import project_config, store
from workitems.models import (
    WorkItem, WorkItemArtifactLink, WorkItemComment, WorkItemHistory, WorkItemLink, WorkItemSpecificationLink,
)

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents', 'shared_registry', 'shelf']

FEATURES = 'prds/pay/features'
MERGED = f'{FEATURES}/payments.md'
MERGED_TEXT = '# Feature Specification: Payments\n\nBilling and invoices on one page.\n'
CARDS = f'{FEATURES}/refunds-cards.md'
CREDITS_ROW = '| Credits | Optional | to be drafted |\n'


# ------------------------------------------------------------------ helpers

@pytest.fixture
def library(lib, pm_agents):  # noqa: F811
    return _make_library(lib)


@pytest.fixture
def session(library):
    return manager()


def the_manager():
    return get_user_model().objects.get(username='manager')


def credits(library) -> str:
    """The key of the planned row ``CREDITS_ROW`` without a document."""
    return f'{library["pay"].id}:credits'


def move(item_id, *statuses):
    for status in statuses:
        store.transition_status(item_id, status, actor='scrummaster')


def imported(env, files: dict[str, str], name: str) -> None:
    """A later import of these files to ``main``. The library's working copy
    stays where it was, so it is behind ``main`` afterwards."""
    import_into(env, PROJECT, {path: text.encode() for path, text in files.items()}, folder=FOLDER, name=name)


def requested(session, library, **changes) -> tuple[str, str]:
    """A request made through its route. Returns (drafting task id, step
    item id)."""
    body = request_body(library, **changes)
    response = ask(session, body)
    assert response.status_code == 201, response.content
    return body['id'], response.json()['stepItem']


def drafted(env, session, library, documents=None, *, stop='done', **changes) -> dict:
    """A request whose drafting agent imported ``documents`` to ``main``,
    linked them to the step item and stopped at ``stop``; and its review
    task."""
    documents = {MERGED: MERGED_TEXT} if documents is None else documents
    task_id, step_id = requested(session, library, **changes)
    move(task_id, 'in-progress')
    if documents:
        imported(env, documents, f'draft-{uuid.uuid4().hex[:8]}')
    linked = []
    for path in documents:
        artifact = record(path)
        store.add_artifact_link(step_id, artifact.id, actor=DRAFTING)
        linked.append(artifact)
    move(task_id, stop)
    [review_id] = WorkItemLink.objects.filter(to_work_item_id=task_id, link_type=REVIEWS_LINK_TYPE) \
        .values_list('from_work_item_id', flat=True)
    return {'task': task_id, 'step': step_id, 'review': str(review_id), 'documents': linked}


def state(repo_name: str = PROJECT) -> tuple:
    """Every document's record and metadata, every link, task, comment and
    history row, ``main``'s commit and the working copy's state of the
    library ``repo_name``."""
    repo = gitrepo.Repo(repo_name)
    rows = (
        Artifact.objects.values_list('id', 'file', 'document_type', 'status', 'governing_prd', 'updated_at'),
        ArtifactSupersession.objects.values_list('superseding', 'superseded'),
        WorkItem.all_objects.values_list('id', 'status', 'assignee_user', 'deleted_at', 'updated_at'),
        WorkItemLink.objects.values_list('from_work_item', 'to_work_item', 'link_type'),
        WorkItemArtifactLink.objects.values_list('work_item', 'artifact', 'position'),
        WorkItemSpecificationLink.objects.values_list('work_item', 'artifact'),
        WorkItemComment.objects.values_list('id'),
        WorkItemHistory.objects.values_list('id'),
    )
    return (tuple(sorted(map(repr, query)) for query in rows),
            repo.rev(gitrepo.MAIN_BRANCH), repo.git('status', '--porcelain', work_tree=True).stdout)


def refused(review_id, status: int, code: str, repo_name: str = PROJECT) -> str:
    """The refusal of ``accept``, after proving that it changed nothing in
    the library ``repo_name``. Returns its sentence."""
    before = state(repo_name)
    with pytest.raises(Refused) as caught:
        reshape_accept.accept(review_id, the_manager())
    response = caught.value.response
    assert response.status_code == status, response.content
    body = json.loads(response.content)
    assert body['error'] == code, body
    assert body['message']
    assert state(repo_name) == before
    return body['message']


def passes(review_id) -> None:
    """Every check passes: the acceptance ends normally, and its review task
    is done."""
    assert reshape_accept.accept(review_id, the_manager()) is None
    assert WorkItem.objects.get(id=review_id).status == 'done'


# ------------------------------------------------------------- rows 2 to 5

def test_row02_an_earlier_acceptance_that_finished_returns_and_writes_nothing(lib, library, session):
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    Artifact.objects.filter(id=new.id).update(document_type_id=FEATURE_TYPE)
    for old in (library['billing'], library['invoices']):
        ArtifactSupersession.objects.create(superseding_id=new.id, superseded_id=old.id, actor='manager')
    move(draft['review'], 'done')
    before = state()

    assert reshape_accept.accept(draft['review'], the_manager()) is None

    assert state() == before


def test_row02_without_old_documents_a_new_document_of_the_type_counts_as_accepted(lib, library, session):
    # A second planned row without a document, so that a merge can name two.
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE + CREDITS_ROW}, 'credits')
    draft = drafted(lib, session, library, features=[refunds(library), credits(library)])
    Artifact.objects.filter(id__in=[d.id for d in draft['documents']]).update(document_type_id=FEATURE_TYPE)
    move(draft['review'], 'done')
    before = state()
    assert reshape_accept.accept(draft['review'], the_manager()) is None
    assert state() == before


def test_row03_a_review_closed_without_an_acceptance_is_refused(lib, library, session):
    draft = drafted(lib, session, library)
    move(draft['review'], 'done')
    message = refused(draft['review'], 409, 'REVIEW_CLOSED')
    assert 'closed' in message


def test_row04_a_drafting_task_that_runs_again_is_refused(lib, library, session):
    draft = drafted(lib, session, library)
    move(draft['task'], 'ready')
    message = refused(draft['review'], 409, 'DRAFT_RUNNING')
    assert 'still working' in message


def test_row05_the_write_gate_refuses_in_jira_mode(lib, library, session, permissive_jira):  # noqa: F811
    draft = drafted(lib, session, library)
    project_config.set_mode(PROJECT, 'jira')
    message = refused(draft['review'], 409, 'WRITE_GATE_REJECTED')
    assert 'accepting a feature draft' in message
    assert permissive_jira.received == []


def test_row01_part_another_person_than_the_assignee_is_refused_under_the_locks(lib, library, session):
    draft = drafted(lib, session, library)
    WorkItem.objects.filter(id=draft['review']).update(
        assignee_user=get_user_model().objects.create_user('bea', 'bea@example.com', 'pw-123456'))
    refused(draft['review'], 403, 'NOT_THE_ASSIGNEE')


# ----------------------------------------------------------- rows 6 to 12

def test_row06_a_drafting_task_that_stopped_without_a_finished_draft_is_refused(lib, library, session):
    draft = drafted(lib, session, library, stop='failed')
    message = refused(draft['review'], 409, 'DRAFT_NOT_DONE')
    assert 'failed' in message


def test_row07_every_document_that_breaks_the_rule_is_named(lib, library, session):
    draft = drafted(lib, session, library, {MERGED: MERGED_TEXT, 'loose/features/notes.txt': 'Notes\n'})
    message = refused(draft['review'], 409, 'DRAFT_INCOMPLETE')
    assert 'exactly one new document' in message and 'links 2' in message
    assert f'{PROJECT}/{FOLDER}/loose/features/notes.txt is not in the folder' in message
    assert 'does not end in .md' in message


def test_row07_a_merge_that_links_two_documents_is_refused(lib, library, session):
    """Two documents that each break no other rule: a merge has exactly
    one new document."""
    draft = drafted(lib, session, library, {MERGED: MERGED_TEXT, CARDS: '# Cards\n'})
    message = refused(draft['review'], 409, 'DRAFT_INCOMPLETE')
    assert message == ('The draft is not complete. '
                       'A merge needs exactly one new document, and the step item links 2.')


def test_row07_a_document_that_has_a_type_already_is_named(lib, library, session):
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    Artifact.objects.filter(id=new.id).update(document_type_id=FEATURE_TYPE)
    message = refused(draft['review'], 409, 'DRAFT_INCOMPLETE')
    assert f'{PROJECT}/{FOLDER}/{MERGED} has the type {FEATURE_TYPE} already' in message


def test_row07_a_file_name_that_a_link_of_the_capability_table_cannot_hold_is_named(lib, library, session):
    spaced = f'{FEATURES}/new pay.md'
    draft = drafted(lib, session, library, {spaced: MERGED_TEXT})
    message = refused(draft['review'], 409, 'DRAFT_INCOMPLETE')
    assert f'{PROJECT}/{FOLDER}/{spaced}' in message
    assert "cannot stand in a link of the PRD's capability table" in message


def test_row08_a_merge_whose_one_feature_was_started_after_the_request_names_it_and_in_progress(
        lib, library, session):
    draft = drafted(lib, session, library)
    Artifact.objects.filter(id=library['billing'].id).update(status='In Progress')
    message = refused(draft['review'], 409, 'FEATURE_NOT_PLANNED')
    assert 'Billing' in message and 'in progress' in message.lower()
    assert 'Invoices' not in message


def test_row08_every_failing_feature_is_named_and_the_first_code_of_the_row_answers(lib, library, session):
    draft = drafted(lib, session, library)
    Artifact.objects.filter(id=library['billing'].id).update(status='In Progress')
    ArtifactSupersession.objects.create(superseding_id=library['tracking'].id,
                                        superseded_id=library['invoices'].id, actor='tester')
    message = refused(draft['review'], 409, 'FEATURE_REPLACED')
    assert 'Invoices' in message and 'replaced' in message
    assert 'Billing' in message and 'In Progress' in message


def test_row08_a_feature_of_another_prd_now(lib, library, session):
    draft = drafted(lib, session, library)
    Artifact.objects.filter(id=library['invoices'].id).update(governing_prd=library['ship'])
    message = refused(draft['review'], 409, 'FEATURES_OF_TWO_PRDS')
    assert 'Invoices' in message and 'Planned' in message and 'prds/ship/PRD.md' in message


def test_row08_a_row_without_a_document_that_is_gone_is_unknown(lib, library, session):
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE.replace(
        '| Refunds | Optional | to be drafted |\n', '')}, 'no-refunds')
    message = refused(draft['review'], 409, 'UNKNOWN_FEATURE')
    assert refunds(library) in message


def test_row08_the_row_of_an_interrupted_acceptance_is_not_gone(lib, library, session):
    """After an interrupted acceptance the row names the new document, so
    the feature's key is unknown to the Features view, and it is not
    gone."""
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE.replace(
        '[billing.md](features/billing.md)', '[Payments](features/payments.md)').replace(
        '| Refunds | Optional | to be drafted |\n', '| Refunds | Optional | [Payments](features/payments.md) |\n')},
        'interrupted')
    passes(draft['review'])


def test_row09_a_prd_whose_capability_table_cannot_be_read_is_refused(lib, library, session):
    draft = drafted(lib, session, library)
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\nThe table is gone.\n'}, 'no-table')
    message = refused(draft['review'], 409, 'PRD_NOT_READABLE')
    assert f'{PROJECT}/{FOLDER}/prds/pay/PRD.md' in message


def working_copy(path: str, text: str) -> None:
    target = os.path.join(gitrepo.Repo(PROJECT).work_dir, FOLDER, path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'w', encoding='utf-8') as fh:
        fh.write(text)


def test_row10_an_edit_in_the_working_copy_that_is_not_merged_is_named(lib, library, session):
    draft = drafted(lib, session, library)
    working_copy(MERGED, MERGED_TEXT + 'An edit that was saved and not merged.\n')
    working_copy('prds/pay/PRD.md', '# Payments, edited\n\n' + PAY_TABLE)
    message = refused(draft['review'], 409, 'UNMERGED_EDITS')
    assert f'{PROJECT}/{FOLDER}/{MERGED}' in message
    assert f'{PROJECT}/{FOLDER}/prds/pay/PRD.md' in message


def test_row10_a_working_copy_that_is_only_behind_main_holds_no_edit(lib, library, session):
    draft = drafted(lib, session, library)
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\nA newer intro.\n\n' + PAY_TABLE}, 'newer-prd')
    passes(draft['review'])


def test_row10_a_file_equal_to_main_holds_no_edit_while_work_is_behind(lib, library, session):
    draft = drafted(lib, session, library)
    working_copy(MERGED, MERGED_TEXT)
    passes(draft['review'])


def committed_on_main(message: str, *, removed=(), written=None) -> None:
    """A commit on ``main`` of the project's repository, made after the
    request, that removes the files ``removed`` and writes the bytes of
    ``written``. Paths are in the library's folder."""
    main = gitrepo.Repo(PROJECT).main_dir
    for path in removed:
        git(main, 'rm', '-q', f'{FOLDER}/{path}')
    for path, content in (written or {}).items():
        with open(os.path.join(main, FOLDER, path), 'wb') as fh:
            fh.write(content)
        git(main, 'add', f'{FOLDER}/{path}')
    git(main, 'commit', '-q', '-m', message)


def test_row11_an_old_specification_removed_from_main_is_refused_and_named(lib, library, session):
    draft = drafted(lib, session, library)
    committed_on_main('remove billing', removed=[f'{FEATURES}/billing.md'])
    message = refused(draft['review'], 409, 'REQUIREMENTS_NOT_LISTED')
    assert f'{PROJECT}/{FOLDER}/{FEATURES}/billing.md' in message
    assert 'cannot be read from main' in message
    assert 'invoices.md' not in message


def test_row11_an_old_specification_that_is_not_utf8_text_on_main_is_refused_and_named(lib, library, session):
    draft = drafted(lib, session, library)
    committed_on_main('invoices not text', written={f'{FEATURES}/invoices.md': b'# Invoices \xff\xfe\n'})
    message = refused(draft['review'], 409, 'REQUIREMENTS_NOT_LISTED')
    assert f'{PROJECT}/{FOLDER}/{FEATURES}/invoices.md' in message
    assert 'cannot be read from main' in message
    assert 'billing.md' not in message


def test_row11_a_list_that_breaks_a_rule_of_req05_is_refused(lib, library, session):
    imported(lib, {f'{FEATURES}/billing.md': '# Feature Specification: Billing\n\n## REQ-01 Charge\n\n'
                                             '## REQ-02 Retry\n'}, 'numbered')
    draft = drafted(lib, session, library)
    message = refused(draft['review'], 409, 'REQUIREMENTS_NOT_LISTED')
    assert 'REQ-01, REQ-02' in message and f'{FOLDER}/{FEATURES}/billing.md' in message
    assert f'{FOLDER}/{MERGED} has no section' in message


def test_row12_a_rule_of_req06_is_refused(lib, library, session):
    imported(lib, {
        'prds/pay/PRD.md': '# Payments\n\n- AC-1 A payment takes one step.\n\n' + PAY_TABLE,
        f'{FEATURES}/billing.md': '# Feature Specification: Billing\n\n| Supports | AC-1 |\n| --- | --- |\n',
    }, 'claims')
    draft = drafted(lib, session, library)
    message = refused(draft['review'], 409, 'PRD_REQUIREMENT_LEFT_OUT')
    assert 'AC-01' in message and f'{FOLDER}/{FEATURES}/billing.md' in message


def test_a_draft_that_passes_every_check_is_accepted(lib, library, session):
    draft = drafted(lib, session, library)
    # The read of a review task calls ``judge`` without the locks. It is
    # called before the acceptance, which gives the new document its type.
    task = WorkItem.objects.get(id=draft['task'])
    judgement = reshape_accept.judge(task, feature_requests.reshape_request(task))
    assert judgement.refusal is None
    assert judgement.comparison.problems == []
    assert [d.id for d in judgement.documents] == [d.id for d in draft['documents']]
    passes(draft['review'])


# ------------------------------------------------------------------ locks

class WritesBegin(Exception):
    """Raised where the writes of REQ-09 begin, so that the statements that
    a test reads are the checks' only."""


def test_the_locks_are_taken_in_the_order_of_req08(lib, library, session, monkeypatch):
    draft = drafted(lib, session, library)
    story_id = str(uuid.uuid4())
    store.create_work_item({'id': story_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Pay by card',
                            'specificationLink': {'artifactId': key(library['billing']),
                                                  'requirementId': 'REQ-1'}}, actor='tester')
    caller = the_manager()

    def writes_begin(passed, caller):
        raise WritesBegin()

    monkeypatch.setattr(reshape_accept, '_write', writes_begin)
    with CaptureQueriesContext(connection) as captured:
        with pytest.raises(WritesBegin):
            reshape_accept.accept(draft['review'], caller)

    statements = [query['sql'] for query in captured.captured_queries]

    def first(predicate) -> int:
        return next(index for index, sql in enumerate(statements) if predicate(sql))

    def names(sql, item_id) -> bool:
        return str(item_id) in sql or uuid.UUID(str(item_id)).hex in sql

    library_lock = first(lambda sql: 'pg_advisory_lock' in sql)
    transaction = first(lambda sql: sql.startswith('SAVEPOINT') or sql == 'BEGIN')
    locks = [index for index, sql in enumerate(statements) if 'FOR UPDATE' in sql or 'FOR NO KEY UPDATE' in sql]
    drafting = first(lambda sql: 'FOR UPDATE' in sql and names(sql, draft['task']))
    review = first(lambda sql: 'FOR UPDATE' in sql and names(sql, draft['review']))
    stories = first(lambda sql: 'FOR UPDATE' in sql and 'work_item_specification_link' in sql)
    documents = [index for index, sql in enumerate(statements) if 'FOR NO KEY UPDATE' in sql]
    assert library_lock < transaction < drafting < review < stories < documents[0], statements
    assert len(documents) == 1, 'one call of lock_records for the PRD, the old and the new documents'
    [new] = draft['documents']
    for document in (library['pay'], library['billing'], library['invoices'], new):
        assert names(statements[documents[0]], document.id)
    assert locks[0] == drafting


# ------------------------------------------- Shared Library REQ-09

SHELF_MERGED = 'shared/features/alpha-gamma.md'
SHELF_MERGED_TEXT = '# Feature Specification: Alpha and Gamma\n\nAlpha and Gamma on one page.\n'


def shelf_drafted(env, shelf, features, documents=None, project: str = NAMED) -> dict:
    """``drafted`` in the library SHELF: a request of ``project`` through
    its route, whose drafting agent imported ``documents`` to ``main``,
    linked them to the step item and finished; and its review task."""
    documents = {SHELF_MERGED: SHELF_MERGED_TEXT} if documents is None else documents
    body = shelf_body(shelf, features, project)
    response = ask(manager(), body)
    assert response.status_code == 201, response.content
    task_id, step_id = body['id'], response.json()['stepItem']
    move(task_id, 'in-progress')
    import_into(env, SHELF, {path: text.encode() for path, text in documents.items()}, folder=FOLDER,
                name=f'draft-{uuid.uuid4().hex[:8]}')
    linked = []
    for path in documents:
        artifact = shelf_record(path)
        store.add_artifact_link(step_id, artifact.id, actor=DRAFTING)
        linked.append(artifact)
    move(task_id, 'done')
    [review_id] = WorkItemLink.objects.filter(to_work_item_id=task_id, link_type=REVIEWS_LINK_TYPE) \
        .values_list('from_work_item_id', flat=True)
    return {'task': task_id, 'step': step_id, 'review': str(review_id), 'documents': linked}


def test_shared_req09_a_feature_that_changed_its_project_while_the_draft_was_written_is_refused_409(lib, shelf):
    draft = shelf_drafted(lib, shelf, [key(shelf['alpha']), row(shelf, 'gamma')])
    Artifact.objects.filter(id=shelf['alpha'].id).update(projects=[OTHER])
    message = refused(draft['review'], 409, 'FEATURES_OF_TWO_PROJECTS', SHELF)
    assert 'Alpha' in message and NAMED in message and OTHER in message


def test_shared_req09_the_new_code_stands_after_unknown_feature_in_feature_codes():
    codes = reshape_accept.FEATURE_CODES
    assert codes.index('UNKNOWN_FEATURE') + 1 == codes.index('FEATURES_OF_TWO_PROJECTS')
    assert codes == ('FEATURE_REPLACED', 'UNKNOWN_FEATURE', 'FEATURES_OF_TWO_PROJECTS', 'FEATURE_NOT_PLANNED',
                     'FEATURES_OF_TWO_PRDS')

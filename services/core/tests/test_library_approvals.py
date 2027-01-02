"""
Decision and Approval Types REQ-04, REQ-05 and REQ-08: the version of a
document and when it has changed, ``POST /api/approvals`` and
``POST /api/work-items/<id>/approval``, through Core's real HTTP routes,
session middleware and CSRF check, against a real library repository, the
real assignment check and write gate, and, for the requests at one moment,
two real database connections.

The key ``approval`` of the single read is another track's, so these tests
check the HTTP status and the stored row, not that key.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import threading
import time
import uuid
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.core.management import call_command
from django.test import Client
from django.utils import timezone

from artifacts.models import PRD_TYPE, SOURCE_GIT, Artifact
from library import approvals, gitrepo
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, git, issue, lib, merge, save
from tests.test_library_work_item import PROJECT, new_item, person
from tests.test_library_work_item_comment import WAIT_S, finish, in_thread
from workitems import project_config, registry
from workitems.models import WorkItem, WorkItemApproval, WorkItemHistory

__all__ = ['lib', 'committed_lib', 'permissive_jira']

DOC = 'strategy/a.md'
OTHER = 'strategy/b.md'
A = b'# A\n\n| Status | Draft |\n\nThe first version.\n'
B = b'# B\n\nAnother document.\n'
ASKER = 'manager'
ASSIGNEE = 'alice'


# ------------------------------------------------------------------ helpers

def import_into(env, files: dict[str, bytes], *, repo: str = PROJECT) -> dict[str, Artifact]:
    """``library_import --folder strategy/ --repo <repo>`` over these files.
    The repository belongs to the project of its name. Returns each file's
    record, by its path in the repository."""
    source = Path(env.tmp) / f'source-{repo}'
    for relative, content in files.items():
        path = source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    call_command('library_import', '--folder', 'strategy/', '--from', str(source), '--repo', repo,
                 stdout=io.StringIO())
    return {f'strategy/{relative}': Artifact.objects.get(file=f'git/{repo}/strategy/{relative}')
            for relative in files}


def main_of(env, repo: str = PROJECT) -> Path:
    return env.root / 'git' / repo


def tree_of(env, repo: str = PROJECT) -> Path:
    return env.work / repo


def host_commit(env, path: str, content: bytes | None, *, repo: str = PROJECT) -> str:
    """A commit made directly on ``main`` (``git commit`` on the host); a
    content of None removes the file."""
    directory = main_of(env, repo)
    if content is None:
        git(directory, 'rm', '-q', path)
    else:
        (directory / path).parent.mkdir(parents=True, exist_ok=True)
        (directory / path).write_bytes(content)
        git(directory, 'add', path)
    git(directory, 'commit', '-q', '-m', 'host edit')
    return git(directory, 'rev-parse', 'main')


def manager(username: str = ASKER) -> Client:
    """A person who may also add work items, as a managing session is."""
    client = person(username)
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename='add_workitem', content_type__app_label='workitems'))
    return client


def ask_body(document: Artifact | str, **changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'assignee': ASSIGNEE,
            'document': str(getattr(document, 'id', document)), 'title': 'Approve the billing PRD',
            'allows': 'Building the billing feature', 'doesNotAllow': 'Releasing it', **changes}
    return {key: value for key, value in body.items() if value is not ...}


def ask(client: Client, body, *, token: str | None = None):
    return client.post('/api/approvals', data=body if isinstance(body, bytes) else json.dumps(body),
                       content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def answer(client: Client, item_id: str, body, *, token: str | None = None):
    return client.post(f'/api/work-items/{item_id}/approval',
                       data=body if isinstance(body, bytes) else json.dumps(body), content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


APPROVE = {'action': 'approve'}


def send_back(text='The table of costs is missing.') -> dict:
    return {'action': 'send-back', 'text': text}


def refused(response, status: int, error: str) -> str:
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    return response.json()['message']


def counts() -> tuple[int, int, int]:
    return WorkItem.all_objects.count(), WorkItemApproval.objects.count(), WorkItemHistory.objects.count()


def setup(env) -> tuple[Client, Client, dict[str, Artifact]]:
    """The assignee, the asker and the two documents, merged on ``main``."""
    alice = person(ASSIGNEE)
    session = manager()
    return alice, session, import_into(env, {'a.md': A, 'b.md': B})


def asked(session: Client, document: Artifact, **changes) -> WorkItemApproval:
    response = ask(session, ask_body(document, **changes))
    assert response.status_code == 201, response.content
    return WorkItemApproval.objects.get(work_item_id=response.json()['id'])


def sha(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def state_of(item_id) -> tuple:
    row = WorkItemApproval.objects.get(work_item_id=item_id)
    return (row.outcome, row.answered_by, row.answered_at, row.sentence, WorkItem.all_objects.get(id=item_id).status,
            WorkItemHistory.objects.filter(work_item_id=item_id).count())


# -------------------------------------------------------- REQ-04 the version

def test_req04_the_version_is_the_last_commit_on_main_that_changed_the_file_and_its_sha256(lib):
    _, session, docs = setup(lib)
    commit = git(main_of(lib), 'log', '-1', '--format=%H', 'main', '--', DOC)
    host_commit(lib, OTHER, B + b'later\n')  # main moves on, the document's last commit does not
    git(tree_of(lib), 'merge', '-q', '--ff-only', 'main')

    row = asked(session, docs[DOC])

    assert (row.commit, row.sha256, row.document_path) == (commit, sha(A), f'{PROJECT}/{DOC}')
    assert approvals.version(docs[DOC]) == (commit, sha(A))
    assert (approvals.has_changed(row), approvals.document_exists(row)) == (False, True)


def test_req04_the_bytes_on_main_are_read_without_a_change_of_line_ends(lib):
    person(ASSIGNEE)
    session = manager()
    crlf = b'# C\r\n\r\nWindows line ends.\r\n'
    docs = import_into(lib, {'c.md': crlf})
    assert approvals.main_bytes(gitrepo.Repo(PROJECT), 'strategy/c.md') == crlf
    assert asked(session, docs['strategy/c.md']).sha256 == sha(crlf)


def damage(env, path: str) -> None:
    """Remove the object that holds ``path``'s content from ``main``'s repository."""
    name = git(main_of(env), 'rev-parse', f'main:{path}')
    os.remove(main_of(env) / '.git' / 'objects' / name[:2] / name[2:])


def test_req04_a_directory_or_a_missing_path_is_no_file_on_main_and_a_failed_git_raises(lib):
    setup(lib)
    repo = gitrepo.Repo(PROJECT)
    assert approvals.main_bytes(repo, 'strategy') is None
    assert approvals.main_bytes(repo, 'strategy/none.md') is None
    assert approvals.main_bytes(repo, f'{DOC}/below.md') is None
    damage(lib, DOC)
    with pytest.raises(gitrepo.GitError):
        approvals.main_bytes(repo, DOC)


def test_a_git_that_fails_answers_500_to_a_request_and_to_approve_and_writes_nothing(lib):
    alice, session, docs = setup(lib)
    approval = asked(session, docs[DOC])
    before, state = counts(), state_of(approval.work_item_id)
    damage(lib, DOC)
    for client in (alice, session):
        client.raise_request_exception = False
    assert ask(session, ask_body(docs[DOC])).status_code == 500
    assert answer(alice, approval.work_item_id, {'action': 'approve'}).status_code == 500
    assert counts() == before
    assert state_of(approval.work_item_id) == state


def test_req04_a_saved_edit_counts_before_it_is_merged_and_an_undone_edit_no_longer_counts(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    ref = f'git/{PROJECT}/{DOC}'
    token = csrf(alice)

    etag = alice.get(f'/api/documents/{ref}')['ETag']
    assert save(alice, ref, A + b'edited\n', etag, token=token).status_code == 200
    assert approvals.has_changed(row) is True

    etag = alice.get(f'/api/documents/{ref}')['ETag']
    assert save(alice, ref, A, etag, token=token).status_code == 200
    assert approvals.has_changed(row) is False


def test_req04_other_bytes_on_main_count(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    host_commit(lib, DOC, A + b'on main only\n')
    assert approvals.has_changed(row) is True


def test_req04_a_file_that_no_longer_exists_counts(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    os.remove(tree_of(lib) / DOC)
    assert (approvals.has_changed(row), approvals.document_exists(row)) == (True, False)


def test_req04_a_document_that_moved_with_the_same_content_has_not_changed(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    moved = 'strategy/moved/a.md'
    (main_of(lib) / 'strategy' / 'moved').mkdir()
    git(main_of(lib), 'mv', DOC, moved)
    git(main_of(lib), 'commit', '-q', '-m', 'move')
    git(tree_of(lib), 'merge', '-q', '--ff-only', 'main')
    Artifact.objects.filter(pk=docs[DOC].pk).update(file=f'git/{PROJECT}/{moved}')
    assert not (tree_of(lib) / DOC).exists()
    assert (approvals.has_changed(row), approvals.document_exists(row)) == (False, True)


def test_req04_a_status_set_in_core_does_not_count_and_an_edit_of_the_status_row_does(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    Artifact.objects.filter(pk=docs[DOC].pk).update(status='Audited')
    assert approvals.has_changed(row) is False
    (tree_of(lib) / DOC).write_bytes(A.replace(b'| Status | Draft |', b'| Status | Approved |'))
    assert approvals.has_changed(row) is True


def test_req04_a_commit_that_changes_another_document_changes_nothing(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    host_commit(lib, OTHER, B + b'edited\n')
    git(tree_of(lib), 'merge', '-q', '--ff-only', 'main')
    assert approvals.has_changed(row) is False


# --------------------------------------------------------- REQ-05 the request

def test_req05_a_request_creates_the_item_and_the_row_with_the_version_on_main(lib):
    _, session, docs = setup(lib)
    body = ask_body(docs[DOC])
    commit = git(main_of(lib), 'log', '-1', '--format=%H', 'main', '--', DOC)

    response = ask(session, body)

    assert response.status_code == 201, response.content
    assert response.json()['id'] == body['id']
    item = WorkItem.objects.get(id=body['id'])
    assert (item.type, item.status, item.project, item.display_name, item.assignee_user.username,
            item.assignee_agent_id, item.parent_id) == (
        'approval', 'ready', PROJECT, body['title'], ASSIGNEE, None, None)
    row = WorkItemApproval.objects.get(work_item_id=item.id)
    assert (row.artifact_id, row.document_path, row.commit, row.sha256, row.allows, row.does_not_allow,
            row.requested_by, row.outcome) == (
        docs[DOC].id, f'{PROJECT}/{DOC}', commit, sha(A), body['allows'], body['doesNotAllow'], ASKER, None)


def test_req05_a_caller_without_the_permission_and_an_agent_get_403(lib):
    alice, _, docs = setup(lib)
    person('bob')
    before = counts()
    message = refused(ask(alice, ask_body(docs[DOC], assignee='bob')), 403, 'MAY_NOT_ASK')
    assert message == 'Asking for an approval needs the permission workitems.add_workitem.'
    token = issue(AGENT).token
    assert Client().post('/api/approvals', data=json.dumps(ask_body(docs[DOC])), content_type='application/json',
                         headers=bearer(token)).status_code == 403
    assert counts() == before


@pytest.mark.parametrize('change, named', [
    ({'colour': 'red'}, 'colour'),
    ({'id': ...}, 'id'),
    ({'project': ...}, 'project'),
    ({'assignee': ...}, 'assignee'),
    ({'document': ...}, 'document'),
    ({'title': ...}, 'title'),
    ({'allows': ...}, 'allows'),
    ({'doesNotAllow': ...}, 'doesNotAllow'),
    ({'id': 'not-a-uuid'}, 'id'),
    ({'document': 'not-a-uuid'}, 'document'),
    ({'title': '   '}, 'title'),
    ({'title': 'two\nlines'}, 'title'),
    ({'allows': ''}, 'allows'),
    ({'doesNotAllow': 7}, 'doesNotAllow'),
    ({'project': '\t'}, 'project'),
    ({'assignee': None}, 'assignee'),
])
def test_req05_an_unknown_or_missing_key_or_a_bad_value_answers_400_naming_the_key(lib, change, named):
    _, session, docs = setup(lib)
    body = {key: value for key, value in {**ask_body(docs[DOC]), **change}.items() if value is not ...}
    before = counts()
    assert named in refused(ask(session, body), 400, 'INVALID_REQUEST')
    assert counts() == before


def test_req05_a_body_that_is_not_an_object_answers_400(lib):
    _, session, _ = setup(lib)
    before = counts()
    refused(ask(session, b'[1]'), 400, 'INVALID_REQUEST')
    refused(ask(session, b'{'), 400, 'INVALID_REQUEST')
    assert counts() == before


def test_req05_an_assignee_who_is_the_caller_answers_400(lib):
    _, session, docs = setup(lib)
    before = counts()
    message = refused(ask(session, ask_body(docs[DOC], assignee=ASKER)), 400, 'ASSIGNEE_IS_CALLER')
    assert message == 'You cannot ask yourself for an approval.'
    assert counts() == before


def test_req05_an_id_taken_by_other_content_answers_409(lib):
    _, session, docs = setup(lib)
    task = new_item()
    earlier = ask_body(docs[DOC])
    assert ask(session, earlier).status_code == 201
    before = counts()
    for body in (ask_body(docs[DOC], id=task), {**earlier, 'allows': 'Something else'},
                 {**earlier, 'document': str(docs[OTHER].id)}, {**earlier, 'title': 'Another name'}):
        message = refused(ask(session, body), 409, 'APPROVAL_EXISTS')
        assert message == 'This id already belongs to a different approval or work item.'
    other = manager('another-manager')
    refused(ask(other, earlier), 409, 'APPROVAL_EXISTS')
    assert counts() == before


def test_req05_an_id_of_a_deleted_item_answers_409(lib):
    _, session, docs = setup(lib)
    task = new_item()
    WorkItem.all_objects.filter(id=task).update(deleted_at=timezone.now())
    before = counts()
    message = refused(ask(session, ask_body(docs[DOC], id=task)), 409, 'APPROVAL_EXISTS')
    assert message == 'This id belongs to a deleted work item. Use another id.'
    assert counts() == before


def test_req05_no_such_document_or_not_a_file_in_a_library_repository_answers_400(lib):
    _, session, _ = setup(lib)
    uploaded = Artifact.objects.create(file='uploads/plain.md', original_filename='plain.md', uploaded_by='x')
    outside = Artifact.objects.create(file='elsewhere/x.md', original_filename='', uploaded_by='x',
                                      source=SOURCE_GIT)
    no_repo = Artifact.objects.create(file='git/no-such-repo/strategy/x.md', original_filename='', uploaded_by='x',
                                      source=SOURCE_GIT)
    before = counts()
    for document in (str(uuid.uuid4()), uploaded, outside, no_repo):
        document_id = str(getattr(document, 'id', document))
        message = refused(ask(session, ask_body(document)), 400, 'UNKNOWN_DOCUMENT')
        assert message == f'The document {document_id} is not in the library.'
    assert counts() == before


def test_req05_a_document_in_another_projects_repository_answers_400(lib):
    _, session, _ = setup(lib)
    gitrepo.Repo('library').create()  # the import creates only the first repository
    other = import_into(lib, {'x.md': A}, repo='library')['strategy/x.md']
    before = counts()
    message = refused(ask(session, ask_body(other)), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {other.id} belongs to the project library, not to {PROJECT}.'
    assert counts() == before


def test_req05_a_document_missing_not_on_main_or_unlike_main_answers_409(lib):
    _, session, docs = setup(lib)
    new = tree_of(lib) / 'strategy' / 'new.md'
    new.write_bytes(b'# New\n')
    unmerged = Artifact.objects.create(file=f'git/{PROJECT}/strategy/new.md', original_filename='',
                                       uploaded_by='x', source=SOURCE_GIT)
    (tree_of(lib) / OTHER).write_bytes(B + b'not merged\n')
    os.remove(tree_of(lib) / DOC)
    before = counts()
    for document in (unmerged, docs[OTHER], docs[DOC]):
        message = refused(ask(session, ask_body(document)), 409, 'DOCUMENT_NOT_MERGED')
        assert message == ('The document has changes that are not merged. Merge them, then ask for the '
                           'approval.')
    assert counts() == before


def test_req05_a_person_who_may_not_hold_work_answers_400_with_the_stores_code(lib):
    _, session, docs = setup(lib)
    before = counts()
    message = refused(ask(session, ask_body(docs[DOC], assignee='nobody')), 400, 'UNKNOWN_USER')
    assert 'nobody' in message
    assert counts() == before


def test_req05_a_project_whose_gate_does_not_record_answers_409_with_its_reason(lib, permissive_jira):
    _, session, docs = setup(lib)
    project_config.set_mode(PROJECT, 'jira')
    before = counts()
    assert 'Jira mode' in refused(ask(session, ask_body(docs[DOC])), 409, 'WRITE_GATE_REJECTED')
    assert counts() == before
    assert permissive_jira.received == []


def test_req05_a_repeat_answers_200_and_creates_nothing_also_after_a_change_and_an_answer(lib):
    alice, session, docs = setup(lib)
    body = ask_body(docs[DOC])
    assert ask(session, body).status_code == 201
    before = counts()

    again = ask(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['id'] == body['id']

    (tree_of(lib) / DOC).write_bytes(A + b'changed\n')
    assert ask(session, body).status_code == 200
    assert counts() == before

    assert answer(alice, body['id'], send_back()).status_code == 200
    after_answer = counts()
    assert ask(session, body).status_code == 200
    assert counts() == after_answer
    assert WorkItemApproval.objects.get(work_item_id=body['id']).outcome == 'sent-back'


def test_req05_a_repeat_compares_the_first_assignee(lib):
    _, session, docs = setup(lib)
    person('bob')
    body = ask_body(docs[DOC])
    assert ask(session, body).status_code == 201
    refused(ask(session, {**body, 'assignee': 'bob'}), 409, 'APPROVAL_EXISTS')


def test_req05_two_requests_with_one_id_at_one_moment_give_one_item(committed_lib):
    _, session, docs = setup(committed_lib)
    body = ask_body(docs[DOC])
    token = csrf(session)
    barrier = threading.Barrier(2)

    def send():
        barrier.wait(WAIT_S)
        return ask(session, body, token=token).status_code

    running = [in_thread(send), in_thread(send)]
    assert sorted(finish(*one) for one in running) == [200, 201]
    assert WorkItem.objects.filter(id=body['id']).count() == 1
    assert WorkItemApproval.objects.filter(work_item_id=body['id']).count() == 1


def test_req05_a_save_during_the_request_waits_and_the_stored_version_is_the_one_before_it(committed_lib,
                                                                                            monkeypatch):
    """The request holds the git lock while it reads the version; a save
    through Core takes the same lock, so it waits until the request is done."""
    alice, session, docs = setup(committed_lib)
    ask_token, save_token = csrf(session), csrf(alice)
    ref = f'git/{PROJECT}/{DOC}'
    etag = alice.get(f'/api/documents/{ref}')['ETag']
    reading, release = threading.Event(), threading.Event()
    real = approvals.version

    def held_version(artifact):
        present = real(artifact)
        reading.set()
        release.wait(WAIT_S)
        return present

    monkeypatch.setattr(approvals, 'version', held_version)
    body = ask_body(docs[DOC])
    request = in_thread(lambda: ask(session, body, token=ask_token).status_code)
    assert reading.wait(WAIT_S)
    saving = in_thread(lambda: save(alice, ref, A + b'saved\n', etag, token=save_token).status_code)
    time.sleep(0.5)
    assert saving[0].is_alive()
    assert (committed_lib.work / PROJECT / DOC).read_bytes() == A
    release.set()

    assert finish(*request) == 201
    assert finish(*saving) == 200
    assert WorkItemApproval.objects.get(work_item_id=body['id']).sha256 == sha(A)


def test_req05_a_request_while_a_save_holds_the_lock_reads_the_version_after_it(committed_lib):
    _, session, docs = setup(committed_lib)
    token = csrf(session)
    held, release = threading.Event(), threading.Event()

    def holder():
        with gitrepo.git_lock():
            held.set()
            release.wait(WAIT_S)
            (committed_lib.work / PROJECT / DOC).write_bytes(A + b'saved under the lock\n')

    holding = in_thread(holder)
    assert held.wait(WAIT_S)
    body = ask_body(docs[DOC])
    request = in_thread(lambda: ask(session, body, token=token))
    time.sleep(0.5)
    assert request[0].is_alive()
    release.set()
    finish(*holding)
    refused(finish(*request), 409, 'DOCUMENT_NOT_MERGED')
    assert not WorkItem.all_objects.filter(id=body['id']).exists()


# ---------------------------------------------------------- REQ-08 the answer

def test_req08_approve_records_the_answer_moves_the_item_to_done_and_writes_nothing_to_the_document(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    main_head = git(main_of(lib), 'rev-parse', 'main')
    status = Artifact.objects.get(pk=docs[DOC].pk).status
    latest = Artifact.objects.get(pk=docs[DOC].pk).latest_commit

    response = answer(alice, str(row.work_item_id), APPROVE)

    assert response.status_code == 200, response.content
    assert response.json()['id'] == str(row.work_item_id)
    row.refresh_from_db()
    assert (row.outcome, row.answered_by, row.sentence) == ('approved', ASSIGNEE, None)
    assert row.answered_at is not None
    assert WorkItem.objects.get(id=row.work_item_id).status == 'done'
    assert WorkItemHistory.objects.filter(work_item_id=row.work_item_id, field='status', new_value='done',
                                          actor=ASSIGNEE).count() == 1
    assert (tree_of(lib) / DOC).read_bytes() == A
    assert git(main_of(lib), 'rev-parse', 'main') == main_head
    after = Artifact.objects.get(pk=docs[DOC].pk)
    assert (after.status, after.latest_commit) == (status, latest)


def test_req08_send_back_records_the_text_as_written_and_moves_the_item_to_cancelled(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    text = '  The table of costs is missing.\nAdd it.  '

    response = answer(alice, str(row.work_item_id), send_back(text))

    assert response.status_code == 200, response.content
    row.refresh_from_db()
    assert (row.outcome, row.answered_by, row.sentence) == ('sent-back', ASSIGNEE, text)
    assert WorkItem.objects.get(id=row.work_item_id).status == 'cancelled'


@pytest.mark.parametrize('body, message', [
    (b'[1]', None),
    (b'{', None),
    ({'action': 'maybe'}, None),
    ({}, None),
    ({'action': 'approve', 'text': 'why'}, None),
    ({'action': 'send-back', 'text': 'x', 'colour': 'red'}, None),
    ({'action': 'send-back'}, 'Write what is wrong.'),
    ({'action': 'send-back', 'text': '   '}, 'Write what is wrong.'),
    ({'action': 'send-back', 'text': 3}, 'Write what is wrong.'),
])
def test_req08_a_malformed_body_or_a_missing_or_blank_text_answers_400(lib, body, message):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    before = state_of(row.work_item_id)
    said = refused(answer(alice, str(row.work_item_id), body), 400, 'INVALID_REQUEST')
    if message is not None:
        assert said == message
    assert state_of(row.work_item_id) == before


def test_req08_no_such_item_a_deleted_item_or_no_approval_answers_404(lib):
    alice, session, docs = setup(lib)
    task = new_item(assigneeUser=ASSIGNEE)
    deleted = asked(session, docs[DOC])
    WorkItem.all_objects.filter(id=deleted.work_item_id).update(deleted_at=timezone.now())
    for item_id in (str(uuid.uuid4()), 'not-a-uuid', task, str(deleted.work_item_id)):
        for body in (APPROVE, send_back()):
            message = refused(answer(alice, item_id, body), 404, 'NOT_AN_APPROVAL')
            assert message == 'There is no approval with this id.'
    assert WorkItemApproval.objects.get(work_item_id=deleted.work_item_id).outcome is None


def test_req08_a_caller_who_is_not_the_assignee_gets_403_also_a_superuser(lib):
    _, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    root = person('root')
    get_user_model().objects.filter(username='root').update(is_superuser=True, is_staff=True)
    before = state_of(row.work_item_id)
    for client in (session, root):
        for body in (APPROVE, send_back()):
            message = refused(answer(client, str(row.work_item_id), body), 403, 'NOT_THE_ASSIGNEE')
            assert message == 'Only the person this approval is assigned to can answer it.'
    assert state_of(row.work_item_id) == before


@pytest.mark.parametrize('first', [APPROVE, send_back()])
def test_req08_an_answered_approval_or_a_closed_item_answers_409(lib, first):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    assert answer(alice, str(row.work_item_id), first).status_code == 200
    closed = asked(session, docs[OTHER])
    WorkItem.objects.filter(id=closed.work_item_id).update(status='failed')
    for item_id in (row.work_item_id, closed.work_item_id):
        before = state_of(item_id)
        for body in (APPROVE, send_back()):
            message = refused(answer(alice, str(item_id), body), 409, 'APPROVAL_CLOSED')
            assert message == 'This approval is closed. Nothing was changed.'
        assert state_of(item_id) == before


def test_req08_approve_of_a_changed_document_answers_409_and_send_back_still_answers(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    (tree_of(lib) / DOC).write_bytes(A + b'changed\n')
    before = state_of(row.work_item_id)
    message = refused(answer(alice, str(row.work_item_id), APPROVE), 409, 'DOCUMENT_CHANGED')
    assert message == ('The document has changed since this approval was requested, so it cannot be approved. '
                       'Send it back, and ask for a new approval.')
    assert state_of(row.work_item_id) == before
    assert answer(alice, str(row.work_item_id), send_back()).status_code == 200


def test_req08_a_project_whose_gate_does_not_record_answers_409_with_its_reason(lib, permissive_jira):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    project_config.set_mode(PROJECT, 'jira')
    before = state_of(row.work_item_id)
    for body in (APPROVE, send_back()):
        assert 'Jira mode' in refused(answer(alice, str(row.work_item_id), body), 409, 'WRITE_GATE_REJECTED')
    assert state_of(row.work_item_id) == before
    assert permissive_jira.received == []


@pytest.mark.parametrize('second', [APPROVE, send_back()])
def test_req08_two_presses_at_one_moment_give_one_200_and_one_409(committed_lib, second):
    alice, session, docs = setup(committed_lib)
    row = asked(session, docs[DOC])
    item_id = str(row.work_item_id)
    token = csrf(alice)
    barrier = threading.Barrier(2)

    def press(body):
        barrier.wait(WAIT_S)
        response = answer(alice, item_id, body, token=token)
        return response.status_code, response.json().get('error')

    running = [in_thread(lambda: press(APPROVE)), in_thread(lambda: press(second))]
    assert sorted(finish(*one) for one in running) == [(200, None), (409, 'APPROVAL_CLOSED')]
    row.refresh_from_db()
    assert row.outcome in ('approved', 'sent-back')
    assert WorkItemHistory.objects.filter(work_item_id=item_id, field='status').exclude(
        new_value='ready').count() == 1


def test_req08_approve_reads_the_bytes_after_the_git_lock_is_free(committed_lib):
    alice, session, docs = setup(committed_lib)
    row = asked(session, docs[DOC])
    item_id = str(row.work_item_id)
    token = csrf(alice)
    held, release = threading.Event(), threading.Event()

    def holder():
        with gitrepo.git_lock():
            held.set()
            release.wait(WAIT_S)
            (committed_lib.work / PROJECT / DOC).write_bytes(A + b'saved under the lock\n')

    holding = in_thread(holder)
    assert held.wait(WAIT_S)
    pressing = in_thread(lambda: answer(alice, item_id, APPROVE, token=token))
    time.sleep(0.5)
    assert pressing[0].is_alive()
    release.set()
    finish(*holding)
    refused(finish(*pressing), 409, 'DOCUMENT_CHANGED')
    row.refresh_from_db()
    assert row.outcome is None
    assert WorkItem.objects.get(id=item_id).status == 'ready'


def test_req08_after_approve_a_merge_stands_and_the_record_names_the_approved_version(lib):
    alice, session, docs = setup(lib)
    row = asked(session, docs[DOC])
    approved = (row.commit, row.sha256)
    assert answer(alice, str(row.work_item_id), APPROVE).status_code == 200
    ref = f'git/{PROJECT}/{DOC}'
    etag = alice.get(f'/api/documents/{ref}')['ETag']
    token = csrf(alice)
    assert save(alice, ref, A + b'after the approval\n', etag, token=token).status_code == 200
    assert merge(alice, {'repo': PROJECT}, token=token).status_code == 200
    row.refresh_from_db()
    assert (row.commit, row.sha256, row.outcome) == (*approved, 'approved')
    assert approvals.has_changed(row) is True


# ------------------------------------ Shared Library REQ-10: any connected project

SECOND_PROJECT = 'second-project'
SHELF = 'shared-shelf'  # the one library, named after no project (the brief's rule 6)
BRIEF_TYPE = 'Build Brief'


@pytest.fixture
def two_projects(settings, tmp_path):
    """The registry with PROJECT and a second project, read again as at a
    restart, and the present one restored after the test."""
    path = tmp_path / 'projects-two-approvals.json'
    path.write_text(json.dumps({'projects': [
        {'name': name, 'jiraProjectKey': key, 'agents': ['backend-agent']}
        for name, key in ((PROJECT, 'TP'), (SECOND_PROJECT, 'SP'))]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def shelf_documents(env) -> dict[str, Artifact]:
    """In the one library SHELF: a PRD of PROJECT and a build brief, which
    has no project."""
    docs = import_into(env, {'prd.md': A, 'brief.md': B}, repo=SHELF)
    Artifact.objects.filter(pk=docs['strategy/prd.md'].pk).update(document_type_id=PRD_TYPE, projects=[PROJECT])
    Artifact.objects.filter(pk=docs['strategy/brief.md'].pk).update(document_type_id=BRIEF_TYPE)
    return docs


def test_shared_req10_the_second_project_asks_for_and_gets_an_approval_of_a_prd_and_a_brief(lib, two_projects):
    alice, session = person(ASSIGNEE), manager()
    docs = shelf_documents(lib)
    for relative in ('strategy/prd.md', 'strategy/brief.md'):
        row = asked(session, docs[relative], project=SECOND_PROJECT)
        assert row.document_path == f'{SHELF}/{relative}'
        assert WorkItem.objects.get(id=row.work_item_id).project == SECOND_PROJECT
        response = answer(alice, str(row.work_item_id), APPROVE)
        assert response.status_code == 200, response.content
        row.refresh_from_db()
        assert (row.outcome, row.answered_by) == ('approved', ASSIGNEE)
        assert WorkItem.objects.get(id=row.work_item_id).status == 'done'


def test_shared_req10_the_documents_own_project_may_ask_as_before(lib, two_projects):
    person(ASSIGNEE)
    session = manager()
    docs = shelf_documents(lib)
    for relative in ('strategy/prd.md', 'strategy/brief.md'):
        assert asked(session, docs[relative]).document_path == f'{SHELF}/{relative}'


def test_shared_req10_an_unregistered_project_is_refused_with_the_present_sentence(lib, two_projects):
    person(ASSIGNEE)
    session = manager()
    docs = shelf_documents(lib)
    before = counts()
    for relative in ('strategy/prd.md', 'strategy/brief.md'):
        document = docs[relative]
        message = refused(ask(session, ask_body(document, project='unregistered-app')), 400,
                          'DOCUMENT_IN_ANOTHER_PROJECT')
        assert message == f'The document {document.id} belongs to the project {SHELF}, not to unregistered-app.'
    assert counts() == before


def test_shared_req10_with_two_library_repositories_another_repositorys_document_is_refused(lib, two_projects):
    """Each project then has only the repository of its name (REQ-01). The
    second project has none, so it is connected to neither."""
    person(ASSIGNEE)
    session = manager()
    own = import_into(lib, {'a.md': A}, repo=PROJECT)['strategy/a.md']
    gitrepo.Repo(SHELF).create()  # the import creates only the first repository
    shelf = shelf_documents(lib)['strategy/prd.md']
    before = counts()
    message = refused(ask(session, ask_body(shelf)), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {shelf.id} belongs to the project {SHELF}, not to {PROJECT}.'
    message = refused(ask(session, ask_body(own, project=SECOND_PROJECT)), 400, 'DOCUMENT_IN_ANOTHER_PROJECT')
    assert message == f'The document {own.id} belongs to the project {PROJECT}, not to {SECOND_PROJECT}.'
    assert counts() == before
    assert asked(session, own).document_path == f'{PROJECT}/strategy/a.md'

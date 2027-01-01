"""
Chat on Every Page REQ-09, track T5a: a chat's credential gets the scope
``read``, and ``library.auth.authenticate`` finds the chat's person for a
``GET`` to a view that names ``read_scope``.

No route of the library names ``read_scope`` yet (T5b opens them), so these
tests call small views of their own, wrapped in ``library_view`` as the
routes are, through ``RequestFactory``. A chat's credential is issued by
``credentials.issue`` and its session is written to the test Redis as
``library.chat`` writes it, so ``credentials.authenticate`` runs unchanged.
"""

from __future__ import annotations

import json
import uuid
from types import SimpleNamespace

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AnonymousUser, Permission
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.http import JsonResponse
from django.test import RequestFactory

from artifacts import credentials
from artifacts.models import CLASS_SCOPES, SCOPE_MERGE, SCOPE_READ, SCOPE_REGISTER, LibraryCredential
from library import auth, chat
from library.views import library_view
from tests.test_library_access_support import (  # noqa: F401 - the envs are fixtures
    AGENT, bearer, committed_library_env, issue, library_env,
)

MIGRATION = '0008_chat_read_scope'
BEFORE = '0007_governing_prd'
AGENT_SENTENCE = 'an agent token cannot call this; it needs a person\'s session'


# ---------------------------------------------------------------------------
# The test views
# ---------------------------------------------------------------------------

def _body(caller) -> JsonResponse:
    return JsonResponse({'reader': caller.reader_name, 'username': caller.username,
                         'userPk': caller.user.pk if caller.user is not None else None,
                         'actor': caller.actor('given-session')})


@library_view(['GET', 'POST'], read_scope=SCOPE_READ)
def reader(request, caller):
    return _body(caller)


@library_view(['GET', 'POST'])
def plain(request, caller):
    return _body(caller)


@library_view(['GET', 'POST'], agent_scope=SCOPE_REGISTER)
def register_scoped(request, caller):
    return _body(caller)


@library_view(['GET', 'POST'], agent_scope=SCOPE_MERGE, read_scope=SCOPE_READ)
def merge_and_read(request, caller):
    return _body(caller)


def call(view, method: str = 'GET', *, token: str | None = None, user=None):
    headers = bearer(token) if token is not None else {}
    request = RequestFactory().generic(method, '/api/test-read', headers=headers)
    request.user = user if user is not None else AnonymousUser()
    return view(request)


def body(response) -> dict:
    return json.loads(response.content)


# ---------------------------------------------------------------------------
# People and chats
# ---------------------------------------------------------------------------

def _permission() -> Permission:
    return Permission.objects.get(codename='change_artifact', content_type__app_label='artifacts')


def account(username: str = 'alice', *, permitted: bool = True, active: bool = True):
    user = get_user_model().objects.create_user(username, f'{username}@example.com', 'pw-123456',
                                                is_active=active)
    if permitted:
        user.user_permissions.add(_permission())
    return user


_FROM_USER = object()


def chat_of(redis_client, user, *, user_id=_FROM_USER) -> SimpleNamespace:
    """A live chat: its credential, and its record, live key and credential key
    in Redis as ``library.chat`` writes them. The record's ``userId`` is the
    text of ``user.pk``, or ``user_id`` when given; None leaves it out, as in a
    record from before the upgrade."""
    credential, token = credentials.issue('chat', 'library-chat')
    session_id = str(uuid.uuid4())
    record = {'sessionId': session_id, 'username': user.get_username(), 'repo': 'library',
              'credentialId': str(credential.id), 'startedAt': '0', 'answered': '1'}
    if user_id is _FROM_USER:
        user_id = str(user.pk)
    if user_id is not None:
        record['userId'] = user_id
    redis_client.hset(chat.record_key(session_id), mapping=record)
    redis_client.set(chat.live_key(session_id), '1')
    redis_client.set(chat.credential_key(credential.id), session_id)
    return SimpleNamespace(token=token, id=credential.id, session_id=session_id)


@pytest.fixture
def env(library_env, monkeypatch):
    monkeypatch.setattr(chat, '_clients', {})
    return library_env


# ---------------------------------------------------------------------------
# The scope belongs to one class
# ---------------------------------------------------------------------------

def test_read_is_in_the_list_of_chat_only():
    assert SCOPE_READ == 'read'
    assert [cls for cls, scopes in CLASS_SCOPES.items() if SCOPE_READ in scopes] == ['chat']


def test_an_agent_credential_is_issued_without_read_and_is_refused_on_a_read(env):
    issued = issue(AGENT)

    assert sorted(LibraryCredential.objects.get(pk=issued.id).scopes) == ['merge', 'register', 'status']
    response = call(reader, token=issued.token)
    assert response.status_code == 403
    assert body(response) == {'error': AGENT_SENTENCE}


def test_a_forged_agent_row_with_read_is_still_refused_on_a_read(env):
    issued = issue(AGENT)
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['merge', 'read', 'register', 'status'])

    response = call(reader, token=issued.token)

    assert response.status_code == 403
    assert body(response) == {'error': AGENT_SENTENCE}


def test_a_chat_credential_without_read_takes_the_agent_path(env, redis_client):
    """A chat credential from before the upgrade carries no ``read``."""
    live = chat_of(redis_client, account())
    LibraryCredential.objects.filter(pk=live.id).update(scopes=['merge', 'status'])

    response = call(reader, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': AGENT_SENTENCE}


# ---------------------------------------------------------------------------
# GET only, and only where a view names read_scope
# ---------------------------------------------------------------------------

def test_a_chat_get_reads_as_the_chat_person_and_acts_as_the_chat(env, redis_client):
    alice = account()
    live = chat_of(redis_client, alice)

    response = call(reader, token=live.token)

    assert response.status_code == 200, response.content
    assert body(response) == {'reader': 'alice', 'username': None, 'userPk': alice.pk,
                               'actor': f'library-chat:{live.session_id}'}


@pytest.mark.parametrize('method', ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
def test_every_method_but_get_with_a_chat_token_is_refused(env, redis_client, method):
    live = chat_of(redis_client, account())

    response = call(reader, method, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': AGENT_SENTENCE}


def test_a_view_that_names_no_read_scope_refuses_a_chat_get_as_before(env, redis_client):
    live = chat_of(redis_client, account())

    response = call(plain, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': AGENT_SENTENCE}


def test_a_view_with_an_agent_scope_the_chat_lacks_refuses_with_its_present_sentence(env, redis_client):
    live = chat_of(redis_client, account())

    response = call(register_scoped, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': 'this credential lacks the register scope'}


def test_a_chat_write_through_an_agent_scope_still_names_the_chat_and_no_person(env, redis_client):
    """On a view with both scopes, a POST takes the agent path: the caller has
    no ``user``, and ``actor()`` names the chat's session, not the one given."""
    live = chat_of(redis_client, account())

    response = call(merge_and_read, 'POST', token=live.token)

    assert response.status_code == 200, response.content
    assert body(response) == {'reader': None, 'username': None, 'userPk': None,
                               'actor': f'library-chat:{live.session_id}'}


def test_a_person_session_is_the_reader_as_before(env):
    alice = account()

    response = call(reader, user=alice)

    assert response.status_code == 200, response.content
    assert body(response) == {'reader': 'alice', 'username': 'alice', 'userPk': alice.pk, 'actor': 'alice'}


def test_neither_a_session_nor_a_token_is_401(env):
    response = call(reader)

    assert response.status_code == 401
    assert body(response)['error'] == 'log in to Core first'


# ---------------------------------------------------------------------------
# The person
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('user_id', [None, ''])
def test_a_record_that_names_no_person_is_refused(env, redis_client, user_id):
    live = chat_of(redis_client, account(), user_id=user_id)

    response = call(reader, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': 'this chat\'s record names no person'}


@pytest.mark.parametrize('case', ['deleted', 'no-such-pk', 'not-a-pk'])
def test_an_account_that_is_gone_is_refused(env, redis_client, case):
    alice = account()
    user_id = {'deleted': str(alice.pk), 'no-such-pk': str(alice.pk + 1000), 'not-a-pk': 'alice'}[case]
    live = chat_of(redis_client, alice, user_id=user_id)
    if case == 'deleted':
        alice.delete()

    response = call(reader, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': 'this chat\'s person is gone or not active'}


def test_an_account_that_is_not_active_is_refused(env, redis_client):
    live = chat_of(redis_client, account(active=False))

    response = call(reader, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': 'this chat\'s person is gone or not active'}


def test_an_account_without_the_person_permission_is_refused(env, redis_client):
    live = chat_of(redis_client, account(permitted=False))

    response = call(reader, token=live.token)

    assert response.status_code == 403
    assert body(response) == {'error': f'this chat\'s person lacks the {auth.PERSON_PERMISSION} permission'}


def test_the_person_is_checked_at_every_read(env, redis_client):
    alice = account()
    live = chat_of(redis_client, alice)
    assert call(reader, token=live.token).status_code == 200

    get_user_model().objects.filter(pk=alice.pk).update(is_active=False)
    assert call(reader, token=live.token).status_code == 403

    get_user_model().objects.filter(pk=alice.pk).update(is_active=True)
    assert call(reader, token=live.token).status_code == 200

    get_user_model().objects.get(pk=alice.pk).user_permissions.remove(_permission())
    assert call(reader, token=live.token).status_code == 403


# ---------------------------------------------------------------------------
# The right ends with the chat
# ---------------------------------------------------------------------------

def test_a_chat_that_has_ended_is_401_before_the_new_code_runs(env, redis_client, monkeypatch):
    live = chat_of(redis_client, account())
    redis_client.delete(chat.live_key(live.session_id))

    def not_reached(_credential):
        raise AssertionError('the chat reader ran for an ended chat')

    monkeypatch.setattr(auth, '_chat_reader', not_reached)
    response = call(reader, token=live.token)

    assert response.status_code == 401
    assert body(response)['error'] == 'log in to Core first'
    assert LibraryCredential.objects.get(pk=live.id).revoked_at is not None


# ---------------------------------------------------------------------------
# The migration, both ways, with a chat credential in the table
# ---------------------------------------------------------------------------

def _migrate(target: str) -> None:
    MigrationExecutor(connection).migrate([('artifacts', target)])


def _leaf() -> None:
    executor = MigrationExecutor(connection)
    executor.migrate(executor.loader.graph.leaf_nodes('artifacts'))


def _scopes(credential_id) -> list[str]:
    return sorted(LibraryCredential.objects.get(pk=credential_id).scopes)


def test_the_migration_goes_back_and_forth_with_a_chat_credential_in_the_table(committed_library_env):
    migration = MigrationExecutor(connection).loader.get_migration('artifacts', MIGRATION)
    assert ('artifacts', BEFORE) in migration.dependencies
    chat_credential, _token = credentials.issue('chat', 'library-chat')
    agent = issue(AGENT)
    assert _scopes(chat_credential.id) == ['merge', 'read', 'status']

    try:
        _migrate(BEFORE)
        # Back: read is gone from the chat's row; the agent's row is as it was.
        assert _scopes(chat_credential.id) == ['merge', 'status']
        assert _scopes(agent.id) == ['merge', 'register', 'status']
        # The older check is in force again.
        with pytest.raises(IntegrityError), transaction.atomic():
            LibraryCredential.objects.create(credential_class='chat', name='library-chat',
                                             scopes=['merge', 'read', 'status'], token_hash='c' * 64)
    finally:
        _leaf()

    # Forward: no credential that exists is given read.
    assert _scopes(chat_credential.id) == ['merge', 'status']
    assert _scopes(agent.id) == ['merge', 'register', 'status']
    # The new check admits read and still refuses an unknown scope.
    with transaction.atomic():
        LibraryCredential.objects.create(credential_class='chat', name='library-chat',
                                         scopes=['merge', 'read', 'status'], token_hash='d' * 64)
    with pytest.raises(IntegrityError), transaction.atomic():
        LibraryCredential.objects.create(credential_class='chat', name='library-chat',
                                         scopes=['merge', 'person'], token_hash='e' * 64)

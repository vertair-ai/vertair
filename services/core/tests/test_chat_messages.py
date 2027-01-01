"""
Chat on every page, T1: Core keeps the messages of both sides of a chat
(REQ-05), and the list of sessions names the library's repositories
(REQ-06). Through Core's real routes, against the test Redis, with the stub
chat process of ``tests/chat_core_support.py``.

Where a test must see what Core wrote before the chat process reads it, the
stub is stopped once the session has started. The live bound is long here,
so the live key the stopped stub leaves behind outlives the test.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model

from library import chat
from tests.chat_core_support import URL, EventReader, StubChatProcess, events, start
from tests.test_library_app_support import (  # noqa: F401 - lib and committed_lib are fixtures
    REPO, committed_lib, csrf, import_folder, lib, person,
)

IDLE = 15  # a stream notices a closed connection within a third of this
LIVE = 30


def _configure(settings, monkeypatch, env):
    settings.LIBRARY_CHAT_IDLE_SECONDS = IDLE
    settings.LIBRARY_CHAT_LIVE_SECONDS = LIVE
    settings.LIBRARY_CHAT_MAX_SESSIONS = 2
    monkeypatch.setattr(chat, 'START_WAIT_SECONDS', 5)
    monkeypatch.setattr(chat, '_clients', {})
    import_folder(env, {'a.md': b'# A\n'})
    env.stubs = []

    def stub(cls=StubChatProcess, **kwargs) -> StubChatProcess:
        process = cls(settings.REDIS_URL, **kwargs).start()
        env.stubs.append(process)
        return process

    env.stub = stub
    return env


@pytest.fixture
def env(lib, settings, monkeypatch):
    env = _configure(settings, monkeypatch, lib)
    yield env
    for process in env.stubs:
        process.kill()


@pytest.fixture
def committed_env(committed_lib, settings, monkeypatch):
    env = _configure(settings, monkeypatch, committed_lib)
    yield env
    for process in env.stubs:
        process.kill()


def alice():
    client = person('alice')
    return client, csrf(client)


def started(client, token, body=None) -> str:
    response = start(client, token, body)
    assert response.status_code == 201, response.content
    return response.json()['sessionId']


def quiet_session(env):
    """A started session whose chat process has stopped reading, so the
    command stream keeps what Core writes."""
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    process.kill()
    return client, token, session_id


def post(client, token, session_id, body):
    return client.post(f'{URL}/{session_id}/messages', data=json.dumps(body),
                       content_type='application/json', headers={'X-CSRFToken': token})


def post_raw(client, token, session_id, raw: str):
    """Send ``raw`` as the body unchanged: a JSON escape such as ``\\ud83d``
    carries a character that a Python client cannot encode itself."""
    return client.post(f'{URL}/{session_id}/messages', data=raw,
                       content_type='application/json', headers={'X-CSRFToken': token})


def user_events(redis_client, session_id) -> list[dict]:
    return [f for _id, f in redis_client.xrange(chat.events_key(session_id)) if f.get('type') == 'user']


def message_commands(redis_client, session_id) -> list[dict]:
    return [f for _id, f in redis_client.xrange(chat.COMMAND_STREAM)
            if f.get('type') == 'message' and f.get('sessionId') == session_id]


def in_threads(*calls):
    """Run the calls at the same moment, each on its own thread with its own
    database connection, and return their results in the calls' order."""
    barrier = threading.Barrier(len(calls))
    results = [None] * len(calls)

    def run(index, call):
        from django.db import connection
        try:
            barrier.wait(5)
            results[index] = call()
        finally:
            connection.close()  # this thread's own connection, so the test database can be dropped

    threads = [threading.Thread(target=run, args=(i, c)) for i, c in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(15)
    return results


# ============================================== REQ-05: the person's message

def test_the_event_stands_before_the_answer_and_before_the_command(env, redis_client):
    seen = {}

    class Observing(StubChatProcess):
        def _command(self, entry_id, fields):
            if fields.get('type') == 'message':
                seen['events'] = [f for _id, f in self.client.xrange(chat.events_key(fields['sessionId']))]
            super()._command(entry_id, fields)

    process = env.stub(Observing)
    client, token = alice()
    session_id = started(client, token)
    reader = EventReader(events(client, session_id))
    message_id = str(uuid.uuid4())

    response = post(client, token, session_id, {'text': 'hello', 'id': message_id})

    assert response.status_code == 202, response.content
    assert response.json() == {'sessionId': session_id, 'result': 'sent', 'id': message_id}
    # When Core answers, the event is already in the stream.
    assert user_events(redis_client, session_id) == [{'type': 'user', 'id': message_id, 'text': 'hello'}]
    # When the chat process reads the command, the event is already there, and first.
    assert process.wait_for(lambda: 'events' in seen)
    assert seen['events'] == [{'type': 'user', 'id': message_id, 'text': 'hello'}]
    assert [c for c in process.commands if c['type'] == 'message'] == [
        {'type': 'message', 'sessionId': session_id, 'text': 'hello', 'id': message_id}]
    assert [e['data']['type'] for e in reader.take(4)] == ['user', 'text', 'text', 'turn_end']
    reader.close()


def test_a_repeat_of_an_id_answers_202_with_one_event_and_one_command(env, redis_client):
    client, token, session_id = quiet_session(env)
    message_id = str(uuid.uuid4())

    first = post(client, token, session_id, {'text': 'once', 'id': message_id})
    again = post(client, token, session_id, {'text': 'once', 'id': message_id})

    for response in (first, again):
        assert response.status_code == 202, response.content
        assert response.json() == {'sessionId': session_id, 'result': 'sent', 'id': message_id}
    assert len(user_events(redis_client, session_id)) == 1
    assert len(message_commands(redis_client, session_id)) == 1
    assert redis_client.hget(chat.record_key(session_id), f'message:{message_id}') == '1'


def test_an_id_is_kept_in_lower_case(env, redis_client):
    client, token, session_id = quiet_session(env)
    message_id = str(uuid.uuid4())

    response = post(client, token, session_id, {'text': 'hi', 'id': message_id.upper()})
    repeat = post(client, token, session_id, {'text': 'hi', 'id': message_id})

    assert response.json()['id'] == repeat.json()['id'] == message_id
    assert [e['id'] for e in user_events(redis_client, session_id)] == [message_id]
    assert [c['id'] for c in message_commands(redis_client, session_id)] == [message_id]


def test_core_makes_the_id_of_a_message_without_one(env, redis_client):
    client, token, session_id = quiet_session(env)

    response = post(client, token, session_id, {'text': 'from an old page'})

    assert response.status_code == 202, response.content
    message_id = response.json()['id']
    assert str(uuid.UUID(message_id)) == message_id
    assert user_events(redis_client, session_id) == [{'type': 'user', 'id': message_id, 'text': 'from an old page'}]
    assert [c['id'] for c in message_commands(redis_client, session_id)] == [message_id]
    # A second message without an id is a second message.
    assert post(client, token, session_id, {'text': 'and another'}).json()['id'] != message_id
    assert len(user_events(redis_client, session_id)) == 2


@pytest.mark.parametrize('bad', ['not-a-uuid', '', 3, None, ['x'], {'id': 'x'}])
def test_an_id_that_is_no_uuid_is_refused_400_and_writes_nothing(env, redis_client, bad):
    client, token, session_id = quiet_session(env)

    response = post(client, token, session_id, {'text': 'hi', 'id': bad})

    assert response.status_code == 400, response.content
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []


@pytest.mark.parametrize('body', [{'text': 'hi', 'actor': 'bob'}, {'text': 'hi', 'reference': {'kind': 'doc'}}])
def test_an_unknown_key_stays_refused_400(env, redis_client, body):
    client, token, session_id = quiet_session(env)

    assert post(client, token, session_id, body).status_code == 400
    assert user_events(redis_client, session_id) == []


@pytest.mark.parametrize('escaped', [
    r'half \ud83d of an emoji',  # a lone high surrogate
    r'half \ude00 of an emoji',  # a lone low surrogate
    r'a \u0000 NUL character',
])
def test_a_text_that_cannot_be_stored_is_refused_400_with_the_reason(env, redis_client, escaped):
    client, token, session_id = quiet_session(env)

    response = post_raw(client, token, session_id, '{"text": "%s"}' % escaped)

    assert response.status_code == 400, response.content
    assert response.json() == {'error': 'text holds a character that cannot be stored'}
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []


def test_a_text_with_a_whole_emoji_answers_202(env, redis_client):
    client, token, session_id = quiet_session(env)

    response = post_raw(client, token, session_id, r'{"text": "a whole \ud83d\ude00 emoji"}')

    assert response.status_code == 202, response.content
    assert [e['text'] for e in user_events(redis_client, session_id)] == ['a whole \U0001F600 emoji']
    assert [c['text'] for c in message_commands(redis_client, session_id)] == ['a whole \U0001F600 emoji']


def test_a_live_key_deleted_before_the_call_answers_404_and_leaves_no_event(env, redis_client):
    client, token, session_id = quiet_session(env)
    redis_client.delete(chat.live_key(session_id))

    response = post(client, token, session_id, {'text': 'anyone?', 'id': str(uuid.uuid4())})

    assert response.status_code == 404
    assert response.json() == {'error': f'no live chat session {session_id}'}
    assert not [f for _id, f in redis_client.xrange(chat.events_key(session_id)) if f.get('type') == 'user']
    assert message_commands(redis_client, session_id) == []


def test_a_live_key_gone_between_the_check_and_the_script_answers_404_and_writes_nothing(
        env, redis_client, monkeypatch):
    """The script's own check: the live key goes after Core has found the
    session live and before the script runs."""
    client, token, session_id = quiet_session(env)
    owned_live = chat._owned_live

    def then_the_live_key_goes(*args):
        record = owned_live(*args)
        redis_client.delete(chat.live_key(session_id))
        return record

    monkeypatch.setattr(chat, '_owned_live', then_the_live_key_goes)
    message_id = str(uuid.uuid4())

    response = post(client, token, session_id, {'text': 'anyone?', 'id': message_id})

    assert response.status_code == 404
    assert response.json() == {'error': f'no live chat session {session_id}'}
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []
    assert not redis_client.hexists(chat.record_key(session_id), f'message:{message_id}')


def test_another_person_gets_404_and_no_event(env, redis_client):
    client, token, session_id = quiet_session(env)
    bob = person('bob')

    response = post(bob, csrf(bob), session_id, {'text': 'mine now', 'id': str(uuid.uuid4())})

    assert response.status_code == 404
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []


def test_when_redis_cannot_be_reached_a_message_is_refused_503(env, redis_client, settings):
    client, token, session_id = quiet_session(env)
    original = settings.REDIS_URL
    settings.REDIS_URL = 'redis://127.0.0.1:1'
    try:
        response = post(client, token, session_id, {'text': 'lost?', 'id': str(uuid.uuid4())})
    finally:
        settings.REDIS_URL = original

    assert response.status_code == 503
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []


def test_the_same_id_sent_twice_at_the_same_moment_gives_one_event_and_one_command(committed_env, redis_client):
    client, token, session_id = quiet_session(committed_env)
    message_id = str(uuid.uuid4())
    body = {'text': 'twice', 'id': message_id}

    responses = in_threads(lambda: post(client, token, session_id, body),
                           lambda: post(client, token, session_id, body))

    assert [r.status_code for r in responses] == [202, 202]
    assert {r.json()['id'] for r in responses} == {message_id}
    assert len(user_events(redis_client, session_id)) == 1
    assert len(message_commands(redis_client, session_id)) == 1


def test_two_messages_sent_at_the_same_moment_keep_one_order_in_both_streams(committed_env, redis_client):
    client, token, session_id = quiet_session(committed_env)
    ids = [str(uuid.uuid4()) for _ in range(2)]

    responses = in_threads(*(lambda i=i: post(client, token, session_id, {'text': f'message {i}', 'id': ids[i]})
                             for i in range(2)))

    assert [r.status_code for r in responses] == [202, 202]
    in_events = [e['id'] for e in user_events(redis_client, session_id)]
    in_commands = [c['id'] for c in message_commands(redis_client, session_id)]
    assert sorted(in_events) == sorted(ids)
    assert in_events == in_commands


# ================================================== the record and the list

def test_the_record_holds_the_account_s_id(env, redis_client):
    env.stub()
    client, token = alice()
    session_id = started(client, token)

    user = get_user_model().objects.get(username='alice')
    assert redis_client.hget(chat.record_key(session_id), 'userId') == str(user.pk)


def test_the_list_returns_the_repositories_in_their_order(env):
    for name in ('zeta', 'alpha'):
        (env.root / 'git' / name / '.git').mkdir(parents=True)
    env.stub()
    client, token = alice()
    session_id = started(client, token, {'repo': REPO})

    response = client.get(URL)

    assert response.status_code == 200, response.content
    body = response.json()
    assert body['repos'] == ['alpha', REPO, 'zeta']
    assert [s['sessionId'] for s in body['sessions']] == [session_id]


def test_the_list_returns_the_repositories_to_a_person_without_sessions(env):
    bob = person('bob')

    response = bob.get(URL)

    assert response.status_code == 200, response.content
    assert response.json() == {'sessions': [], 'repos': [REPO]}

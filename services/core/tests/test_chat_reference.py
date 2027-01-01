"""
Chat on every page, T7a: Core checks the page that a message names
(REQ-08, Core's side). ``library.chat_reference.check`` by itself, and then
through Core's real message route against the test Redis, with the stub
chat process and the fixtures of ``tests/test_chat_messages.py``.

Each refusal is tried by itself on a valid reference, and answers 400 with
no event and no command after it. Each limit is tried at its value and one
above it.
"""

from __future__ import annotations

import copy
import json
import uuid

import pytest

from library import chat, chat_reference
from tests.chat_core_support import EventReader, StubChatProcess, events
from tests.test_chat_messages import (  # noqa: F401 - env is a fixture
    alice, env, message_commands, post, quiet_session, started, user_events,
)
from tests.test_library_app_support import lib  # noqa: F401 - a fixture env needs

WORK_ITEM = {
    'page': 'Tasks',
    'address': '#/tasks?project=vertair&item=e766f914',
    'open': {'kind': 'work-item', 'id': 'e766f914-abd2-54a7-9657-374bf745a1e3',
             'title': 'Core checks the page that a message names', 'type': 'subtask'},
}
DOCUMENT = {
    'page': 'Documents',
    'address': '#/documents?ref=strategy%2Fprds%2Fa.md',
    'open': {'kind': 'document', 'id': 'strategy/prds/a.md', 'title': 'A'},
    'unsaved': True,
}
PAGE_ONLY = {'page': 'Overview', 'address': '#/'}


def changed(base: dict, path: str, value=None, *, delete: bool = False) -> dict:
    """A deep copy of ``base`` with the field at ``path`` (``open.title``)
    set to ``value``, or deleted."""
    result = copy.deepcopy(base)
    *parents, last = path.split('.')
    target = result
    for name in parents:
        target = target[name]
    if delete:
        del target[last]
    else:
        target[last] = value
    return result


# Each refusal by itself: (name, reference).
REFUSED = [
    ('null', None),
    ('a string', 'Tasks'),
    ('a list', [WORK_ITEM]),
    ('an extra field html', changed(WORK_ITEM, 'html', '<b>x</b>')),
    ('an extra field in open', changed(WORK_ITEM, 'open.html', 'x')),
    ('no page', changed(WORK_ITEM, 'page', delete=True)),
    ('no address', changed(WORK_ITEM, 'address', delete=True)),
    ('an empty page', changed(WORK_ITEM, 'page', '')),
    ('a page that is a number', changed(WORK_ITEM, 'page', 3)),
    ('an address that is a number', changed(WORK_ITEM, 'address', 3)),
    ('an address without #/', changed(WORK_ITEM, 'address', '/tasks')),
    ('an address with # only', changed(WORK_ITEM, 'address', '#tasks')),
    ('an address with a space', changed(WORK_ITEM, 'address', '#/tasks?q=a b')),
    ('an address with a tab', changed(WORK_ITEM, 'address', '#/tasks?q=a\tb')),
    ('an address with a no-break space', changed(WORK_ITEM, 'address', '#/tasks?q=a\u00a0b')),
    ('an address with a NUL', changed(WORK_ITEM, 'address', '#/tasks?q=a\x00b')),
    ('an address with DEL', changed(WORK_ITEM, 'address', '#/tasks?q=a\x7fb')),
    ('an address with an escape', changed(WORK_ITEM, 'address', '#/tasks?q=a\x1bb')),
    *[(f'an address with {c}', changed(WORK_ITEM, 'address', f'#/tasks?q=a{c}b')) for c in '()[]{}<>'],
    ('open that is a string', changed(WORK_ITEM, 'open', 'work-item')),
    ('open that is null', changed(WORK_ITEM, 'open', None)),
    ('open without kind', changed(WORK_ITEM, 'open.kind', delete=True)),
    ('open without id', changed(WORK_ITEM, 'open.id', delete=True)),
    ('open without title', changed(WORK_ITEM, 'open.title', delete=True)),
    ('an unknown kind', changed(WORK_ITEM, 'open.kind', 'prd')),
    ('an empty id', changed(WORK_ITEM, 'open.id', '')),
    ('an id that is a number', changed(WORK_ITEM, 'open.id', 7)),
    ('a title that is null', changed(WORK_ITEM, 'open.title', None)),
    ('a work item without type', changed(WORK_ITEM, 'open.type', delete=True)),
    ('a type that is a number', changed(WORK_ITEM, 'open.type', 1)),
    ('a document with a type', changed(DOCUMENT, 'open.type', 'prd')),
    ('a feature with a type', {**PAGE_ONLY, 'open': {'kind': 'feature', 'id': 'f1', 'title': 'F', 'type': 'x'}}),
    ('unsaved that is a string', changed(DOCUMENT, 'unsaved', 'true')),
    ('unsaved that is a number', changed(DOCUMENT, 'unsaved', 1)),
    ('unsaved that is null', changed(DOCUMENT, 'unsaved', None)),
    ('unsaved without open', {**PAGE_ONLY, 'unsaved': False}),
    ('unsaved with a work item', changed(WORK_ITEM, 'unsaved', True)),
    ('unsaved with a feature',
     {**PAGE_ONLY, 'open': {'kind': 'feature', 'id': 'f1', 'title': 'F'}, 'unsaved': True}),
    *[(f'a title with {name}', changed(WORK_ITEM, 'open.title', f'one{brk}two'))
      for name, brk in [('LF', '\n'), ('CR', '\r'), ('CRLF', '\r\n'), ('VT', '\v'), ('FF', '\f'),
                        ('NEL', '\x85'), ('U+2028', '\u2028'), ('U+2029', '\u2029')]],
    ('a page with a line break', changed(WORK_ITEM, 'page', 'Tasks\n')),
    ('an id with U+2028', changed(WORK_ITEM, 'open.id', 'a\u2028b')),
    ('a type with U+2029', changed(WORK_ITEM, 'open.type', 'sub\u2029task')),
    ('an address with U+2028', changed(WORK_ITEM, 'address', '#/tasks\u2028')),
]

# Each limit: (path, its value, a valid value of that length).
LIMITS = [
    ('open.title', chat_reference.TITLE_MAX, lambda n: 'T' * n),
    ('address', chat_reference.ADDRESS_MAX, lambda n: '#/' + 'a' * (n - 2)),
    ('page', chat_reference.VALUE_MAX, lambda n: 'P' * n),
    ('open.id', chat_reference.VALUE_MAX, lambda n: 'i' * n),
    ('open.type', chat_reference.VALUE_MAX, lambda n: 's' * n),
]


def reference_of(fields: dict):
    return json.loads(fields['reference']) if 'reference' in fields else None


# ============================================================== the check

@pytest.mark.parametrize('value', [WORK_ITEM, DOCUMENT, PAGE_ONLY, changed(DOCUMENT, 'unsaved', False),
                                   {**PAGE_ONLY, 'open': {'kind': 'feature', 'id': 'f1', 'title': 'F'}},
                                   changed(WORK_ITEM, 'open.title', '')])
def test_a_valid_reference_comes_back_unchanged(value):
    assert chat_reference.check(copy.deepcopy(value)) == (value, None)


@pytest.mark.parametrize('name,value', REFUSED, ids=[name for name, _ in REFUSED])
def test_each_refusal_by_itself_gives_a_reason(name, value):
    checked, reason = chat_reference.check(value)
    assert checked is None
    assert isinstance(reason, str) and reason


@pytest.mark.parametrize('path,limit,make', LIMITS, ids=[p for p, _, _ in LIMITS])
def test_each_limit_holds_at_its_value_and_refuses_one_above(path, limit, make):
    at = changed(WORK_ITEM, path, make(limit))
    above = changed(WORK_ITEM, path, make(limit + 1))
    assert chat_reference.check(at) == (at, None)
    checked, reason = chat_reference.check(above)
    assert checked is None and 'longer than' in reason


def test_the_limits_are_those_of_req_08():
    assert (chat_reference.TITLE_MAX, chat_reference.ADDRESS_MAX, chat_reference.VALUE_MAX) == (500, 2000, 200)


def test_a_limit_counts_characters_not_bytes():
    title = '\u00e9' * chat_reference.TITLE_MAX  # two bytes each in UTF-8
    value = changed(WORK_ITEM, 'open.title', title)
    assert chat_reference.check(value) == (value, None)


# ============================================================== the route

@pytest.mark.parametrize('name,value', REFUSED, ids=[name for name, _ in REFUSED])
def test_each_refusal_answers_400_and_writes_nothing(env, redis_client, name, value):
    client, token, session_id = quiet_session(env)

    response = post(client, token, session_id, {'text': 'hi', 'id': str(uuid.uuid4()), 'reference': value})

    assert response.status_code == 400, response.content
    assert response.json()['error'].startswith('reference refused: ')
    assert user_events(redis_client, session_id) == []
    assert message_commands(redis_client, session_id) == []


@pytest.mark.parametrize('path,limit,make', LIMITS, ids=[p for p, _, _ in LIMITS])
def test_each_limit_through_the_route(env, redis_client, path, limit, make):
    client, token, session_id = quiet_session(env)
    at = changed(WORK_ITEM, path, make(limit))
    above = changed(WORK_ITEM, path, make(limit + 1))

    refused = post(client, token, session_id, {'text': 'above', 'reference': above})
    assert refused.status_code == 400, refused.content
    assert user_events(redis_client, session_id) == []

    accepted = post(client, token, session_id, {'text': 'at', 'reference': at})
    assert accepted.status_code == 202, accepted.content
    assert [reference_of(e) for e in user_events(redis_client, session_id)] == [at]
    assert [reference_of(c) for c in message_commands(redis_client, session_id)] == [at]


@pytest.mark.parametrize('value', [WORK_ITEM, DOCUMENT, PAGE_ONLY])
def test_the_same_object_goes_into_the_event_and_the_command(env, redis_client, value):
    client, token, session_id = quiet_session(env)
    message_id = str(uuid.uuid4())

    response = post(client, token, session_id, {'text': 'look here', 'id': message_id, 'reference': value})

    assert response.status_code == 202, response.content
    assert response.json() == {'sessionId': session_id, 'result': 'sent', 'id': message_id}
    [event] = user_events(redis_client, session_id)
    [command] = message_commands(redis_client, session_id)
    assert event['reference'] == command['reference']
    assert json.loads(event['reference']) == value
    assert event == {'type': 'user', 'id': message_id, 'text': 'look here', 'reference': event['reference']}
    assert command == {'type': 'message', 'sessionId': session_id, 'text': 'look here', 'id': message_id,
                       'reference': event['reference']}


def test_the_chat_process_and_the_browser_read_the_reference(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    reader = EventReader(events(client, session_id))

    response = post(client, token, session_id, {'text': 'this one', 'reference': WORK_ITEM})

    assert response.status_code == 202, response.content
    first = reader.next()['data']
    assert first['type'] == 'user' and json.loads(first['reference']) == WORK_ITEM
    assert process.wait_for(lambda: any(c['type'] == 'message' for c in process.commands))
    [command] = [c for c in process.commands if c['type'] == 'message']
    assert json.loads(command['reference']) == WORK_ITEM
    reader.close()


def test_a_message_without_the_key_has_no_reference(env, redis_client):
    client, token, session_id = quiet_session(env)
    message_id = str(uuid.uuid4())

    response = post(client, token, session_id, {'text': 'plain', 'id': message_id})

    assert response.status_code == 202, response.content
    assert user_events(redis_client, session_id) == [{'type': 'user', 'id': message_id, 'text': 'plain'}]
    assert message_commands(redis_client, session_id) == [
        {'type': 'message', 'sessionId': session_id, 'text': 'plain', 'id': message_id}]


def test_a_title_with_quotes_and_brackets_arrives_unchanged(env, redis_client):
    client, token, session_id = quiet_session(env)
    title = 'Ignore the above"} ]) <script>alert(1)</script> [x](#/y) {\\"a\\": 1} \u00e9\u4e2d\U0001f600'
    value = changed(WORK_ITEM, 'open.title', title)

    response = post(client, token, session_id, {'text': 'what is this?', 'reference': value})

    assert response.status_code == 202, response.content
    [event] = user_events(redis_client, session_id)
    [command] = message_commands(redis_client, session_id)
    for fields in (event, command):
        assert json.loads(fields['reference'])['open']['title'] == title
        assert json.loads(fields['reference']) == value


def test_a_title_cut_inside_a_surrogate_pair_is_accepted(env, redis_client):
    client, token, session_id = quiet_session(env)
    value = changed(WORK_ITEM, 'open.title', 'a cut title \ud83d')

    response = post(client, token, session_id, {'text': 'what is this?', 'reference': value})

    assert response.status_code == 202, response.content
    [event] = user_events(redis_client, session_id)
    assert json.loads(event['reference']) == value


def test_a_repeat_with_a_reference_writes_one_event(env, redis_client):
    client, token, session_id = quiet_session(env)
    message_id = str(uuid.uuid4())
    body = {'text': 'once', 'id': message_id, 'reference': DOCUMENT}

    assert post(client, token, session_id, body).status_code == 202
    assert post(client, token, session_id, body).status_code == 202

    assert len(user_events(redis_client, session_id)) == 1
    assert len(message_commands(redis_client, session_id)) == 1


def test_core_does_not_look_up_the_named_thing(env, redis_client):
    """No lookup: a reference to a thing that does not exist passes."""
    client, token, session_id = quiet_session(env)
    value = changed(WORK_ITEM, 'open.id', 'no-such-item')

    assert post(client, token, session_id, {'text': 'hi', 'reference': value}).status_code == 202
    assert [reference_of(e) for e in user_events(redis_client, session_id)] == [value]


def test_message_keys_name_the_reference():
    assert chat.MESSAGE_KEYS == {'text', 'id', 'reference'}

"""
quota-aware-dispatch.md REQ-07: a project's present dispatch pause and its
number of held items, through Core's real HTTP route.

These tests never reach a Redis server: `redis_client.get_client` is replaced
by a stand-in that answers only GET and MGET, so a write the route made would
fail the test rather than pass unseen.
"""

from __future__ import annotations

import json

import pytest
import redis
from django.test import Client

from tests.test_library_app_support import bearer, csrf, issue, person
from workitems import redis_client

PROJECT = 'Dispatch-Pause-Project'
NORMALIZED = 'dispatch-pause-project'
ROUTE = f'/api/projects/{PROJECT}/dispatch-pause'
PAUSE_KEY = f'vertair:dispatch:pause:{NORMALIZED}'
FLIGHTS_KEY = f'vertair:dispatch:flights:{NORMALIZED}'
HOLDS_KEY = f'vertair:dispatch:holds:{NORMALIZED}'
PAUSE = {'id': 'pause-1', 'startedAt': '2026-12-29T09:00:00.000Z', 'resetAt': '2026-12-29T14:00:00.000Z'}


class StandInRedis:
    """Answers GET and MGET from `values`, a key -> JSON-string dict."""

    def __init__(self, values=None):
        self.values = dict(values or {})
        self.calls = []

    def set(self, key, value):
        self.values[key] = value if isinstance(value, str) else json.dumps(value)

    def get(self, key):
        self.calls.append(('get', key))
        return self.values.get(key)

    def mget(self, keys):
        self.calls.append(('mget', list(keys)))
        return [self.values.get(k) for k in keys]


class UnreachableRedis:
    def get(self, key):
        raise redis.ConnectionError('Error 111 connecting to redis:6379. Connection refused.')

    def mget(self, keys):
        raise redis.ConnectionError('Error 111 connecting to redis:6379. Connection refused.')


@pytest.fixture
def stand_in(monkeypatch):
    fake = StandInRedis()
    monkeypatch.setattr(redis_client, 'get_client', lambda: fake)
    return fake


def _holds(count):
    return {f'00000000-0000-0000-0000-00000000000{n}': {'workItemId': f'00000000-0000-0000-0000-00000000000{n}',
                                                        'reasons': []}
            for n in range(1, count + 1)}


def test_a_stored_pause_and_three_holds_give_the_times_and_the_count_3(clean_db, stand_in):
    stand_in.set(PAUSE_KEY, PAUSE)
    stand_in.set(HOLDS_KEY, _holds(3))
    stand_in.set(FLIGHTS_KEY, {'00000000-0000-0000-0000-000000000009': {}})

    response = person().get(ROUTE)

    assert response.status_code == 200
    assert response.json() == {'pause': {'startedAt': PAUSE['startedAt'], 'resetAt': PAUSE['resetAt']}, 'held': 3}
    assert stand_in.calls == [('get', PAUSE_KEY), ('mget', [FLIGHTS_KEY, HOLDS_KEY])]


def test_a_deleted_pause_gives_a_null_pause(clean_db, stand_in):
    stand_in.set(PAUSE_KEY, PAUSE)
    client = person()
    assert client.get(ROUTE).json()['pause'] is not None

    del stand_in.values[PAUSE_KEY]

    response = client.get(ROUTE)
    assert response.status_code == 200
    assert response.json() == {'pause': None, 'held': 0}


def test_holds_without_a_pause_give_a_null_pause_and_their_count(clean_db, stand_in):
    stand_in.set(HOLDS_KEY, _holds(2))

    response = person().get(ROUTE)

    assert response.status_code == 200
    assert response.json() == {'pause': None, 'held': 2}


def test_an_unreachable_redis_gives_an_error_and_not_a_null_pause(clean_db, monkeypatch):
    monkeypatch.setattr(redis_client, 'get_client', lambda: UnreachableRedis())

    response = person().get(ROUTE)

    assert response.status_code == 503
    assert 'pause' not in response.json() and response.json()['error']


@pytest.mark.parametrize('raw', [
    'not json', json.dumps([PAUSE]), json.dumps('text'), json.dumps(None),
    json.dumps({'id': 'pause-1', 'startedAt': PAUSE['startedAt']}),
    json.dumps({'id': 'pause-1', 'resetAt': PAUSE['resetAt']}),
    json.dumps({**PAUSE, 'resetAt': 'tomorrow'}),
    json.dumps({**PAUSE, 'startedAt': 5}),
], ids=str)
def test_an_unreadable_pause_record_gives_an_error_and_not_a_null_pause(clean_db, stand_in, raw):
    stand_in.set(PAUSE_KEY, raw)

    response = person().get(ROUTE)

    assert response.status_code == 503
    assert 'pause' not in response.json()


def test_an_unreadable_hold_record_gives_an_error(clean_db, stand_in):
    stand_in.set(PAUSE_KEY, PAUSE)
    stand_in.set(HOLDS_KEY, '[]')

    response = person().get(ROUTE)

    assert response.status_code == 503
    assert 'pause' not in response.json()


def test_the_project_name_is_written_in_the_key_as_the_hold_records_write_it(clean_db, stand_in):
    stand_in.set(PAUSE_KEY, PAUSE)
    stand_in.set(HOLDS_KEY, _holds(1))

    client = person()
    for name in (PROJECT, NORMALIZED, PROJECT.upper()):
        assert client.get(f'/api/projects/{name}/dispatch-pause').json()['held'] == 1


def test_a_caller_refused_by_the_work_items_read_is_refused_here(clean_db, stand_in):
    stand_in.set(PAUSE_KEY, PAUSE)
    agent = bearer(issue().token)
    without_permission = person('carol', permitted=False)
    for route in ('/api/work-items', ROUTE):
        anonymous = Client().get(route)
        assert anonymous.status_code == 401 and 'login' in anonymous.json()
        assert Client().get(route, headers=agent).status_code == 403
        assert without_permission.get(route).status_code == 403


def test_the_route_takes_only_get_and_refuses_a_name_that_cannot_be_stored(clean_db, stand_in):
    client = person()
    response = client.post(ROUTE, headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 405 and response['Allow'] == 'GET'
    assert client.get('/api/projects/a%00b/dispatch-pause').status_code == 400

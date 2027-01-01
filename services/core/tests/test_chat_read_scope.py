"""
Chat on Every Page REQ-09, track T5b: the seven reads of the library API
name ``read_scope``, and a chat's token reads them as the chat's person.

The first half compares, for each of the seven reads, the whole body for the
chat's token with the whole body for the person's own session, on data in
which ``assignee=me``, ``mayApprove``, ``maySendBack`` and ``prdReview``
differ between two people. The second half walks every route of
``library/urls.py`` with every method, and holds it to ``CHAT_MAY_CALL``, the
written list of what a chat's token may call: a route added later that is not
in the list fails ``test_every_route_is_in_the_written_list``.

The chat's credential and its record are made by ``test_chat_read_auth``'s
``chat_of``, as ``library.chat`` writes them, so ``credentials.authenticate``
runs unchanged.
"""

from __future__ import annotations

import ast
import re
import uuid
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.urls import URLPattern

from library import chat
from library import urls as library_urls
from tests.test_chat_read_auth import AGENT_SENTENCE, chat_of
from tests.test_features_list import library  # noqa: F401 - a pytest fixture
from tests.test_library_app_support import AGENT, bearer, issue, lib  # noqa: F401 - lib is a fixture
from tests.test_library_approvals import DOC, asked, setup
from tests.test_library_decision_put import pm_agents  # noqa: F401 - a pytest fixture
from tests.test_library_prd_review import REQUESTER, draft
from tests.test_library_work_item import PROJECT, new_decision, new_item, person
from workitems.models import AccessLog, WorkItem

CORE = Path(__file__).resolve().parents[1]
METHODS = ('GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE')
CATCH_ALL = r'^api(?:/.*)?$'

# The seven views that name ``read_scope``, by module and function.
SEVEN = {
    ('library/work_items.py', 'list_work_items'), ('library/work_items.py', 'work_item'),
    ('library/features.py', 'list_features'), ('library/features.py', 'read_feature'),
    ('library/decisions.py', 'decisions'), ('library/decisions.py', 'decision'),
    ('library/search.py', 'search'),
}

# What a chat's token may call, for every route of ``library/urls.py``.
# Written by hand on purpose: the test compares it with the routes of the code.
CHAT_MAY_CALL = {
    'api/me': set(),
    'api/documents': set(),
    'api/documents/<uuid:artifact_id>/status': set(),
    'api/documents/by-status': set(),
    'api/documents/<path:ref>': set(),
    'api/merge': {'POST'},  # the scope ``merge``: a chat merges its documents (Chat Panel REQ-05), not a read
    'api/work-item-moves': set(),
    'api/work-items': {'GET'},
    'api/work-items/new': set(),
    'api/work-items/<uuid:work_item_id>': {'GET'},
    'api/work-items/<str:work_item_id>/comments': set(),
    'api/work-items/<str:work_item_id>/resume': set(),
    'api/work-items/<str:work_item_id>/change': set(),
    'api/work-items/<str:work_item_id>/links': set(),
    'api/work-items/<str:work_item_id>/links/<str:link_id>': set(),
    'api/work-items/<str:work_item_id>/review': set(),
    'api/work-items/<str:work_item_id>/acceptance': set(),
    'api/work-items/<str:work_item_id>/approval': set(),
    'api/work-items/<str:work_item_id>/release': set(),
    'api/work-items/<str:work_item_id>/release/request': set(),
    'api/work-items/<str:work_item_id>/release/cancel': set(),
    'api/work-items/<str:work_item_id>/release/approve': set(),
    'api/work-items/<str:work_item_id>/release/check': set(),
    'api/releases': set(),
    'api/approvals': set(),
    'api/decisions': {'GET'},
    'api/decisions/<uuid:decision_id>': {'GET'},
    'api/decisions/<uuid:decision_id>/answer': set(),
    'api/decisions/<uuid:decision_id>/done': set(),
    'api/prd-requests': set(),
    'api/prd-requests/projects': set(),
    'api/chat/sessions': set(),
    'api/chat/sessions/<uuid:session_id>': set(),
    'api/chat/sessions/<uuid:session_id>/messages': set(),
    'api/chat/sessions/<uuid:session_id>/interrupt': set(),
    'api/chat/sessions/<uuid:session_id>/events': set(),
    'api/semantics/query': set(),
    'api/semantics/profile': set(),
    'api/semantics/assertions': set(),
    'api/semantics/assertions/<int:assertion_id>': set(),
    'api/semantics/assertion-calls': set(),
    'api/semantics/lifecycle': set(),
    'api/projects/<str:project>/activity': set(),
    'api/projects/<str:project>/dispatch-pause': set(),
    'api/projects/<str:project>/statuses': set(),
    'api/projects/<str:project>/statuses/<str:status>': set(),
    'api/prototypes': set(),
    'api/search': {'GET'},
    'api/features': {'GET'},
    'api/features/<str:key>': {'GET'},
    'api/feature-requests': set(),
    'api/build-briefs/<uuid:brief_id>/start': set(),
    CATCH_ALL: set(),
}


# ------------------------------------------------------------------ helpers

@pytest.fixture(autouse=True)
def _chat_redis(monkeypatch):
    """``library.chat`` opens the test Redis afresh (as ``test_chat_read_auth``)."""
    monkeypatch.setattr(chat, '_clients', {})


def user(username: str):
    return get_user_model().objects.get(username=username)


def as_chat(token: str, url: str, method: str = 'GET'):
    return Client().generic(method, url, headers=bearer(token))


def json_of(response) -> object:
    assert response.status_code == 200, (response.status_code, response.content)
    return response.json()


def same_for_chat(redis_client, username: str, client: Client, urls: list[str]) -> dict:
    """Each read's whole body for the person's session, after checking that
    the chat of that person gets the very same body. By URL."""
    live = chat_of(redis_client, user(username))
    bodies = {}
    for url in urls:
        mine = json_of(client.get(url))
        assert json_of(as_chat(live.token, url)) == mine, url
        bodies[url] = mine
    return bodies


def seven_urls(item_id: str, decision_id: str) -> list[str]:
    # Without a library repository the list of features names no project,
    # and a key that names none is 404: both are past the refusals.
    return ['/api/work-items', f'/api/work-items/{item_id}', '/api/features',
            f'/api/features/{uuid.uuid4()}', '/api/decisions', f'/api/decisions/{decision_id}',
            '/api/search?q=item']


# ------------------------------------------------------- the same body

def test_the_work_item_reads_decisions_and_search_answer_as_the_person(lib, redis_client):
    alice, asker, docs = setup(lib)
    bob = person('bob')
    approval = str(asked(asker, docs[DOC]).work_item_id)
    alice_task = new_item(assigneeUser='alice')
    bob_task = new_item(assigneeUser='bob')
    alice_decision, _ = new_decision(assignee='alice')
    bob_decision, _ = new_decision(assignee='bob')
    urls = ['/api/work-items?assignee=me', '/api/work-items', f'/api/work-items/{approval}',
            f'/api/work-items/{alice_task}', '/api/decisions?assignee=me', '/api/decisions?state=all',
            f'/api/decisions/{alice_decision}', f'/api/decisions/{bob_decision}', '/api/search?q=item']

    for_alice = same_for_chat(redis_client, 'alice', alice, urls)
    for_bob = same_for_chat(redis_client, 'bob', bob, urls)

    # The data differ between the two people, so the equality above says something.
    mine = {entry['id'] for entry in for_alice['/api/work-items?assignee=me']}
    assert alice_task in mine and bob_task not in mine
    assert bob_task in {entry['id'] for entry in for_bob['/api/work-items?assignee=me']}
    assert [d['id'] for d in for_alice['/api/decisions?assignee=me']] == [alice_decision]
    assert [d['id'] for d in for_bob['/api/decisions?assignee=me']] == [bob_decision]
    alice_card = for_alice[f'/api/work-items/{approval}']['approval']
    bob_card = for_bob[f'/api/work-items/{approval}']['approval']
    assert (alice_card['mayApprove'], alice_card['maySendBack']) == (True, True)
    assert (bob_card['mayApprove'], bob_card['maySendBack']) == (False, False)


def test_the_prd_review_of_the_single_read_answers_as_the_person(lib, pm_agents, redis_client):
    ada = person(REQUESTER)
    bob = person('bob')
    _, _task, review_id, _document = draft('done')
    url = f'/api/work-items/{review_id}'

    for_ada = same_for_chat(redis_client, REQUESTER, ada, [url])[url]
    for_bob = same_for_chat(redis_client, 'bob', bob, [url])[url]

    assert for_ada['prdReview']['mayAct'] is True
    assert for_bob['prdReview']['mayAct'] is False


def test_the_feature_reads_answer_as_the_person(library, redis_client):  # noqa: F811 - the fixture
    alice = person('alice')
    key = str(library['view'].id)
    urls = [f'/api/features?project={PROJECT}', '/api/features', f'/api/features/{key}']

    bodies = same_for_chat(redis_client, 'alice', alice, urls)

    assert key in {feature['key'] for feature in bodies[f'/api/features?project={PROJECT}']['features']}
    assert bodies[f'/api/features/{key}']['key'] == key


# ------------------------------------------------------- the record of reads

def test_the_record_of_each_read_names_the_chat_and_never_the_person(lib, redis_client):
    alice = person('alice')
    item = new_item(assigneeUser='alice')
    decision, _ = new_decision(assignee='alice')
    live = chat_of(redis_client, user('alice'))
    AccessLog.objects.all().delete()

    for url in ['/api/work-items?assignee=me', f'/api/work-items/{item}', '/api/decisions?assignee=me',
                f'/api/decisions/{decision}', '/api/search?q=item', '/api/features']:
        json_of(as_chat(live.token, url))

    rows = list(AccessLog.objects.values_list('operation', 'actor'))
    # The reads of features record nobody, as today.
    assert sorted(operation for operation, _ in rows) == sorted(
        ['listWorkItems', 'getWorkItem', 'listDecisions', 'getDecision', 'search'])
    assert {actor for _, actor in rows} == {f'library-chat:{live.session_id}'}

    # For the person the record is as before: the username.
    AccessLog.objects.all().delete()
    json_of(alice.get(f'/api/work-items/{item}'))
    assert list(AccessLog.objects.values_list('actor', flat=True)) == ['alice']


# ------------------------------------------------------- refusals on the seven

def test_an_agent_token_is_refused_on_the_seven_reads(lib):
    person('alice')
    item = new_item()
    decision, _ = new_decision()
    agent = issue(AGENT)

    for url in seven_urls(item, decision):
        response = as_chat(agent.token, url)
        assert response.status_code == 403, url
        assert response.json() == {'error': AGENT_SENTENCE}, url


def test_the_next_read_after_the_person_is_set_inactive_is_403(lib, redis_client):
    person('alice')
    item = new_item()
    decision, _ = new_decision()
    live = chat_of(redis_client, user('alice'))
    urls = seven_urls(item, decision)
    assert [as_chat(live.token, url).status_code for url in urls] == [200, 200, 200, 404, 200, 200, 200]

    get_user_model().objects.filter(username='alice').update(is_active=False)

    for url in urls:
        response = as_chat(live.token, url)
        assert response.status_code == 403, url
        assert response.json() == {'error': 'this chat\'s person is gone or not active'}, url


def test_a_dead_token_is_401_on_each_of_the_seven(lib, redis_client):
    person('alice')
    item = new_item()
    decision, _ = new_decision()
    live = chat_of(redis_client, user('alice'))
    redis_client.delete(chat.live_key(live.session_id))  # the chat has ended

    for token in (live.token, 'not-a-token-at-all'):
        for url in seven_urls(item, decision):
            assert as_chat(token, url).status_code == 401, (token == live.token, url)


def test_a_post_to_the_decisions_list_is_refused_for_the_chat_and_puts_nothing(lib, redis_client):
    person('alice')
    live = chat_of(redis_client, user('alice'))
    before = WorkItem.all_objects.count()

    response = Client().post('/api/decisions', data={'id': str(uuid.uuid4()), 'project': PROJECT},
                             content_type='application/json', headers=bearer(live.token))

    assert response.status_code == 403
    assert response.json() == {'error': AGENT_SENTENCE}
    assert WorkItem.all_objects.count() == before


# ------------------------------------------------------- every route, every method

def _routes() -> list[URLPattern]:
    return list(library_urls.urlpatterns)


def _route_text(pattern: URLPattern) -> str:
    return str(pattern.pattern)


def _concrete(route: str) -> str:
    """A URL of the route: each converter gets a value it accepts. A uuid also
    serves ``str`` and ``path``, so a view that reads it as an id does not fail."""
    if route == CATCH_ALL:
        return '/api/no-such-route'
    return '/' + re.sub(r'<(?:(\w+):)?\w+>',
                        lambda match: '7' if match.group(1) == 'int' else str(uuid.uuid4()), route)


def test_every_route_is_in_the_written_list():
    """The routes come from the code: a route added later and not in
    ``CHAT_MAY_CALL`` fails here, and so does one that is gone."""
    routes = [_route_text(p) for p in _routes()]
    assert len(routes) == len(set(routes))
    assert set(routes) == set(CHAT_MAY_CALL)


def test_a_chat_token_may_call_only_the_gets_of_the_written_list(lib, redis_client):
    person('alice')
    live = chat_of(redis_client, user('alice'))
    allowed = []
    for pattern in _routes():
        route = _route_text(pattern)
        url = _concrete(route)
        for method in METHODS:
            response = as_chat(live.token, url, method)
            if method in CHAT_MAY_CALL.get(route, set()):
                assert response.status_code not in (401, 403, 405) and response.status_code < 500, (
                    method, route, response.status_code, response.content)
                allowed.append((method, route))
            else:
                # The merge route accepts the token's scope, so its method is what it refuses.
                refused = 405 if route == 'api/merge' else 403
                assert response.status_code == refused, (method, route, response.status_code, response.content)
    assert sorted(allowed) == sorted((m, r) for r, methods in CHAT_MAY_CALL.items() for m in methods)
    assert len([method for method, _ in allowed if method == 'GET']) == 7
    assert [(method, route) for method, route in allowed if method != 'GET'] == [('POST', 'api/merge')]


# ------------------------------------------------------- exactly seven in the code

def _read_scoped_views(path: Path) -> set[str]:
    """The functions of the file decorated with a call that names ``read_scope``."""
    names = set()
    for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for decorator in node.decorator_list:
                if isinstance(decorator, ast.Call) and any(k.arg == 'read_scope' for k in decorator.keywords):
                    names.add(node.name)
    return names


def test_exactly_seven_views_in_core_name_read_scope():
    found = set()
    for path in CORE.rglob('*.py'):
        relative = path.relative_to(CORE).as_posix()
        if relative.startswith('tests/') or '/migrations/' in relative or any(
                part.startswith('.') or part in ('node_modules', 'site-packages') for part in path.relative_to(CORE).parts):
            continue
        found |= {(relative, name) for name in _read_scoped_views(path)}
    assert found == SEVEN

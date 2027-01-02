"""
Facts about a Document, track A2 — the present metadata call
(``POST /artifacts/<id>/metadata``) takes the two facts, ``documentIdentifier``
and ``targetVersion`` (REQ-05), and offers no field for an approval (REQ-06).

Every case runs through the real call, by a person's admin session or an
agent's bearer token, and reads the result back through the record read
(``GET /artifacts/<id>?record=true``). No test starts an agent.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

from artifacts.models import Artifact, ArtifactFactChange, LibraryCredential
from tests.artifacts_support import (  # noqa: F401 - artifact_env is a fixture
    MARKDOWN_BYTES, admin_client, artifact_env, give_second_factor, retrieve_url, upload,
)
from tests.test_artifacts_metadata import types  # noqa: F401 - types is a fixture
from tests.test_library_access_support import AGENT, issue, status_call

DOC_ID = 'documentIdentifier'
TARGET = 'targetVersion'
PERSON = 'fact-curator'
SESSION = 's1'


@pytest.fixture
def env(artifact_env, types):  # noqa: F811
    return artifact_env


@pytest.fixture
def person():
    return admin_client(PERSON)


@pytest.fixture
def agent():
    return issue()


def new_artifact(client: Client, filename: str = 'spec.md') -> Artifact:
    return upload(client, content=MARKDOWN_BYTES, filename=filename)


def record(artifact) -> dict:
    return json.loads(Client().get(retrieve_url(artifact.id), {'record': 'true'}).content)


def person_call(client: Client, artifact, body: dict):
    return status_call(artifact.id, body, client=client)


def agent_call(agent, artifact, body: dict):
    return status_call(artifact.id, {'sessionId': SESSION, **body}, token=agent.token)


def both(artifact) -> tuple:
    rec = record(artifact)
    return rec[DOC_ID], rec[TARGET]


def state(artifact) -> tuple:
    """The facts of ``artifact`` with their history, and every fact row."""
    rec = record(artifact)
    return rec[DOC_ID], rec[TARGET], rec['factHistory'], ArtifactFactChange.objects.count()


def history(artifact) -> list[tuple]:
    return [(h['fact'], h['previousValue'], h['newValue'], h['actor']) for h in record(artifact)['factHistory']]


# ------------------------------------------------------------- REQ-05: set and clear

def test_a_person_sets_and_clears_both_facts_and_the_history_names_the_person(env, person):
    artifact = new_artifact(person)

    response = person_call(person, artifact, {DOC_ID: '  VRT-PRD-7 ', TARGET: ' v9.2 '})
    assert response.status_code == 200, response.content
    assert both(artifact) == ('VRT-PRD-7', 'v9.2')

    assert person_call(person, artifact, {DOC_ID: None, TARGET: ''}).status_code == 200
    assert both(artifact) == (None, None)

    assert sorted(history(artifact), key=repr) == sorted([
        (DOC_ID, None, 'VRT-PRD-7', PERSON), (TARGET, None, 'v9.2', PERSON),
        (DOC_ID, 'VRT-PRD-7', None, PERSON), (TARGET, 'v9.2', None, PERSON),
    ], key=repr)


def test_an_agent_with_the_status_right_sets_and_clears_both_facts_and_the_history_names_it(env, person, agent):
    artifact = new_artifact(person)
    actor = f'{AGENT}:{SESSION}'

    response = agent_call(agent, artifact, {DOC_ID: 'VRT-SPEC-3', TARGET: 'v9.2'})
    assert response.status_code == 200, response.content
    assert both(artifact) == ('VRT-SPEC-3', 'v9.2')

    assert agent_call(agent, artifact, {DOC_ID: '', TARGET: None}).status_code == 200
    assert both(artifact) == (None, None)

    assert sorted(history(artifact), key=repr) == sorted([
        (DOC_ID, None, 'VRT-SPEC-3', actor), (TARGET, None, 'v9.2', actor),
        (DOC_ID, 'VRT-SPEC-3', None, actor), (TARGET, 'v9.2', None, actor),
    ], key=repr)


def test_a_key_left_out_leaves_its_fact_as_it_is(env, person):
    artifact = new_artifact(person)
    assert person_call(person, artifact, {DOC_ID: 'VRT-1', TARGET: 'v1'}).status_code == 200

    assert person_call(person, artifact, {TARGET: 'v2'}).status_code == 200

    assert both(artifact) == ('VRT-1', 'v2')


def test_the_answer_has_both_facts(env, person):
    artifact = new_artifact(person)

    response = person_call(person, artifact, {DOC_ID: 'VRT-9', TARGET: 'v9.2'})

    assert response.status_code == 200, response.content
    answer = json.loads(response.content)
    assert (answer[DOC_ID], answer[TARGET]) == ('VRT-9', 'v9.2')
    assert sorted((h['fact'], h['newValue']) for h in answer['factHistory']) == sorted(
        [(DOC_ID, 'VRT-9'), (TARGET, 'v9.2')])


# ------------------------------------------------------------- REQ-05: who may

def test_a_person_without_the_permission_is_refused_and_nothing_changes(env, person):
    artifact = new_artifact(person)
    give_second_factor(get_user_model().objects.create_user('fact-reader', password='password123'))
    reader = Client()
    assert reader.login(username='fact-reader', password='password123')
    before = state(artifact)

    response = person_call(reader, artifact, {DOC_ID: 'VRT-1', TARGET: 'v1'})

    assert response.status_code == 403
    assert state(artifact) == before


def test_an_agent_without_the_status_right_is_refused_and_nothing_changes(env, person, agent):
    artifact = new_artifact(person)
    LibraryCredential.objects.filter(pk=agent.id).update(scopes=['register', 'merge'])
    before = state(artifact)

    response = agent_call(agent, artifact, {DOC_ID: 'VRT-1', TARGET: 'v1'})

    assert response.status_code == 403
    assert json.loads(response.content) == {'error': 'this credential lacks the status scope'}
    assert state(artifact) == before


# ------------------------------------------------------------- refusals

@pytest.mark.parametrize('key', [DOC_ID, TARGET])
@pytest.mark.parametrize('value', [7, ['VRT-1'], {'id': 'VRT-1'}])
def test_a_number_a_list_or_an_object_is_refused_with_400(env, person, key, value):
    artifact = new_artifact(person)
    before = state(artifact)

    response = person_call(person, artifact, {key: value})

    assert response.status_code == 400
    assert json.loads(response.content) == {'error': f'{key} must be a string or null'}
    assert state(artifact) == before


@pytest.mark.parametrize('key, value, code', [
    (DOC_ID, 'two words', 'DOCUMENT_ID_INVALID'),
    (DOC_ID, 'x' * 101, 'DOCUMENT_ID_INVALID'),
    (TARGET, 'one\nline too many', 'TARGET_VERSION_INVALID'),
    (TARGET, 'v' * 201, 'TARGET_VERSION_INVALID'),
])
def test_a_bad_fact_is_refused_with_its_code_and_nothing_changes(env, person, key, value, code):
    artifact = new_artifact(person)
    before = state(artifact)

    response = person_call(person, artifact, {key: value})

    assert response.status_code == 400
    assert json.loads(response.content)['error'] == code
    assert state(artifact) == before


def test_a_used_document_id_is_refused_with_409_and_nothing_changes(env, person, agent):
    holder = new_artifact(person, 'holder.md')
    artifact = new_artifact(person, 'other.md')
    assert person_call(person, holder, {DOC_ID: 'VRT-PRD-7'}).status_code == 200
    before = state(artifact)

    for response in (person_call(person, artifact, {DOC_ID: 'VRT-PRD-7', TARGET: 'v1'}),
                     agent_call(agent, artifact, {DOC_ID: ' VRT-PRD-7 '})):
        assert response.status_code == 409
        answer = json.loads(response.content)
        assert answer['error'] == 'DOCUMENT_ID_IN_USE'
        assert answer['message'].startswith('The Document ID VRT-PRD-7 is already used by ')
    assert state(artifact) == before
    assert both(holder)[0] == 'VRT-PRD-7'


# ------------------------------------------------------------- REQ-06: no approval field

@pytest.mark.parametrize('approval_key', ['approval', 'approvedBy', 'approved'])
@pytest.mark.parametrize('beside', [{}, {DOC_ID: 'VRT-1'}, {TARGET: 'v1'}])
def test_an_approval_key_is_refused_with_400_and_nothing_changes(env, person, agent, approval_key, beside):
    artifact = new_artifact(person)
    before = state(artifact)

    for response in (person_call(person, artifact, {approval_key: True, **beside}),
                     agent_call(agent, artifact, {approval_key: 'alice', **beside})):
        assert response.status_code == 400
        assert json.loads(response.content) == {'error': f'unknown keys: {[approval_key]}'}
    assert state(artifact) == before

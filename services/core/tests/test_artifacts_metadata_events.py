"""
REQ-01 (Core's half) — a metadata change and a type-row change are
announced on the artifact event stream, through the outbox and relay as an
upload is. Reads the real Redis stream.
"""

from __future__ import annotations

import json

import pytest

from artifacts.events import (
    ARTIFACT_EVENT_KIND, ARTIFACT_METADATA_CHANGED, ARTIFACT_UPLOADED, DOCUMENT_TYPE_CHANGED,
)
from tests.artifacts_support import (  # noqa: F401 - committed_artifact_env is a fixture
    MARKDOWN_BYTES, admin_client, change_url, committed_artifact_env, read_events, upload,
)
from tests.test_library_access_support import new_prd
from tests.test_artifacts_metadata import call, types  # noqa: F401 - types is a fixture
from tests.test_document_projects_write import ONE, TWO, _library, projects_registry  # noqa: F401 - fixture
from tests.test_library_app_support import committed_lib  # noqa: F401 - committed_lib is a fixture


@pytest.fixture
def env(committed_artifact_env, types):
    return committed_artifact_env


def _only(events, event_type):
    return [e for e in events if e['payload']['eventType'] == event_type]


def test_a_metadata_change_is_one_event_with_the_changed_fields(env):
    client = admin_client('curator')
    older = upload(client, content=MARKDOWN_BYTES, filename='a.md')
    artifact = upload(client, content=MARKDOWN_BYTES, filename='b.md')
    read_events(env)  # drain the two upload announcements

    assert call(client, artifact, type='Feature Specification', governingPrd=new_prd(),
                status='Draft', supersedes=[str(older.id)]).status_code == 200

    events = read_events(env)
    fresh = _only(events, ARTIFACT_METADATA_CHANGED)
    assert len(fresh) == 1
    envelope = fresh[0]
    assert envelope['kind'] == ARTIFACT_EVENT_KIND
    assert envelope['project'] == '_instance'
    payload = envelope['payload']
    assert payload['artifactId'] == str(artifact.id)
    assert payload['changed'] == ['type', 'status', 'governingPrd', 'supersedes']
    assert (payload['documentType'], payload['status'], payload['actor']) == ('Feature Specification', 'Draft', 'curator')
    assert payload['supersedesAdded'] == [str(older.id)]
    assert len(_only(events, ARTIFACT_UPLOADED)) == 2  # uploads are still announced, unchanged


def test_a_retype_that_clears_the_status_and_the_governing_prd_announces_all_three(env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='a.md')
    call(client, artifact, type='Feature Specification', governingPrd=new_prd(), status='Draft')

    call(client, artifact, type='Build Brief')

    last = _only(read_events(env), ARTIFACT_METADATA_CHANGED)[-1]['payload']
    assert last['changed'] == ['type', 'status', 'governingPrd']
    assert (last['documentType'], last['status']) == ('Build Brief', None)


def test_a_change_of_the_projects_is_announced_with_the_field_projects(committed_lib, projects_registry):  # noqa: F811
    """Shared Library REQ-05: the call's ``projects`` is announced as the
    field ``projects``, on the PRD and on each specification that stores its
    former project."""
    library = _library(committed_lib)
    client = admin_client('curator')

    assert call(client, library.prd, projects=[ONE, TWO]).status_code == 200

    # The import announces its own events; only the call's name the projects.
    payloads = [e['payload'] for e in _only(read_events(library), ARTIFACT_METADATA_CHANGED)
                if 'projects' in e['payload']['changed']]
    changed = {p['artifactId']: p['changed'] for p in payloads}
    assert changed == {str(library.prd.id): ['projects'], str(library.one.id): ['projects'],
                       str(library.two.id): ['projects']}
    assert all(p['actor'] == 'curator' for p in payloads)


def test_a_call_that_changes_nothing_and_a_refused_call_announce_nothing(env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='a.md')
    call(client, artifact, type='Feature Specification', governingPrd=new_prd())
    before = len(_only(read_events(env), ARTIFACT_METADATA_CHANGED))

    call(client, artifact, type='Feature Specification')  # unchanged
    call(client, artifact, status='Ready for Audti')      # refused
    call(client, artifact, type='Nope')                    # refused

    assert len(_only(read_events(env), ARTIFACT_METADATA_CHANGED)) == before


def test_an_admin_retype_is_announced(env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='a.md')
    assert client.post(change_url(artifact.id), {'original_filename': 'a.md', 'document_type': 'Test Plan'}).status_code == 302

    payloads = [e['payload'] for e in _only(read_events(env), ARTIFACT_METADATA_CHANGED)]
    assert [(p['artifactId'], p['changed'], p['documentType']) for p in payloads] == [(str(artifact.id), ['type'], 'Test Plan')]


def test_a_type_row_added_edited_and_removed_is_announced(env):
    client = admin_client('admin-user')
    assert client.post('/django-admin/artifacts/documenttype/add/', {'name': 'Memo', 'template': 'M.md'}).status_code == 302
    assert client.post('/django-admin/artifacts/documenttype/Memo/change/', {'template': 'M2.md'}).status_code == 302
    assert client.post('/django-admin/artifacts/documenttype/Memo/delete/', {'post': 'yes'}).status_code == 302

    payloads = [e['payload'] for e in _only(read_events(env), DOCUMENT_TYPE_CHANGED)]
    assert [(p['name'], p['action'], p['template'], p['specificationType'], p['actor']) for p in payloads] == [
        ('Memo', 'created', 'M.md', False, 'admin-user'),
        ('Memo', 'updated', 'M2.md', False, 'admin-user'),
        ('Memo', 'deleted', 'M2.md', False, 'admin-user'),
    ]


def test_removing_a_type_row_a_document_names_is_refused_and_not_announced(env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='a.md')
    call(client, artifact, type='Build Brief')
    read_events(env)
    before = len(_only(read_events(env), DOCUMENT_TYPE_CHANGED))

    client.post('/django-admin/artifacts/documenttype/Build%20Brief/delete/', {'post': 'yes'})

    from artifacts.models import DocumentType
    assert DocumentType.objects.filter(name='Build Brief').exists()
    assert len(_only(read_events(env), DOCUMENT_TYPE_CHANGED)) == before

"""
Documents by Status REQ-04: a new specification starts as Draft.

Core sets Draft, with one history row whose previous value is empty and
whose actor is who added the document, when it creates a record with a
specification type and no status (``announce.register_git_file``, which the
library's merge and import call, and ``registration.register_incoming``, an
agent's hand-in), and when ``apply_metadata`` retypes a document from no type
or from a type without a status to a specification type and names no status.
A retype between the two specification types keeps the status. No second
event is written at the creation.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.db import transaction
from django.utils import timezone

from artifacts import models as artifact_models
from artifacts.models import (
    FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactStatusChange, apply_metadata, start_as_draft,
)
from library import announce
from tests.test_library_access_support import (  # noqa: F401 - fixtures
    AGENT, issue, library_env, new_prd, register, write_incoming,
)
from artifacts.events import ARTIFACT_EVENT_STREAM
from workitems.models import OutboxEvent

BRIEF_TYPE = 'Build Brief'


def rows(artifact_id) -> list[tuple]:
    return list(ArtifactStatusChange.objects.filter(artifact_id=artifact_id).order_by('id')
                .values_list('previous_status', 'new_status', 'actor'))


def artifact_events(artifact_id) -> list[str]:
    """The event types of every artifact event about this record."""
    found = OutboxEvent.objects.filter(stream=ARTIFACT_EVENT_STREAM).order_by('created_at', 'id')
    return [row.envelope['payload'].get('eventType') for row in found
            if row.envelope['payload'].get('artifactId') == str(artifact_id)]


def untyped(document_type: str | None = None) -> Artifact:
    """A record written straight to the database, as a test's own setup:
    REQ-04's helper is not in ``save()``, so it has no status."""
    now = timezone.now()
    return Artifact.objects.create(id=uuid.uuid4(), file=f'notes/{uuid.uuid4().hex}.md', original_filename='n.md',
                                   uploaded_by='tester', created_at=now, updated_at=now,
                                   document_type_id=document_type)


def git_path() -> str:
    return f'git/test-project/strategy/prds/{uuid.uuid4().hex}/doc.md'


# ------------------------------------------------- the paths of a creation

@pytest.mark.parametrize('document_type', [PRD_TYPE, FEATURE_TYPE])
def test_a_merged_specification_starts_as_draft_with_one_history_row_by_who_added_it(db, document_type):
    with transaction.atomic():
        artifact = announce.register_git_file(git_path(), commit='a' * 40, actor='alice',
                                              document_type=document_type)

    assert Artifact.objects.get(pk=artifact.pk).status == 'Draft'
    assert rows(artifact.pk) == [(None, 'Draft', 'alice')]
    # The record is announced by its one artifact.uploaded event, and nothing more.
    assert artifact_events(artifact.pk) == ['artifact.uploaded']


@pytest.mark.parametrize('document_type', [None, BRIEF_TYPE])
def test_a_merged_file_without_a_specification_type_has_no_status(db, document_type):
    artifact = announce.register_git_file(git_path(), commit='b' * 40, actor='alice', document_type=document_type)
    assert Artifact.objects.get(pk=artifact.pk).status is None
    assert rows(artifact.pk) == []


def test_a_merge_whose_history_insert_fails_leaves_no_record(db, monkeypatch):
    path = git_path()

    def failing(**kwargs):
        raise RuntimeError('the history insert failed')

    monkeypatch.setattr(ArtifactStatusChange.objects, 'create', failing)
    with pytest.raises(RuntimeError):
        with transaction.atomic():
            announce.register_git_file(path, commit='c' * 40, actor='alice', document_type=PRD_TYPE)
    assert not Artifact.objects.filter(file=path).exists()


def test_an_agent_without_the_status_scope_that_hands_in_a_specification_gets_draft_as_its_creator(library_env):
    issued = issue(AGENT)

    response = register(issued.token, write_incoming(library_env, AGENT, 'spec.md'),
                        documentType=FEATURE_TYPE, governingPrd=new_prd())

    assert response.status_code == 201, response.content
    artifact = Artifact.objects.get(pk=json.loads(response.content)['id'])
    assert artifact.status == 'Draft'
    assert rows(artifact.pk) == [(None, 'Draft', artifact.uploaded_by)]
    assert artifact.uploaded_by.startswith(f'{AGENT}:')


def test_an_agent_s_hand_in_without_a_type_has_no_status(library_env):
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(library_env, AGENT, 'note.md'))
    assert response.status_code == 201, response.content
    artifact = Artifact.objects.get(pk=json.loads(response.content)['id'])
    assert artifact.status is None and rows(artifact.pk) == []


def test_the_helper_adds_nothing_to_a_record_that_has_a_status_or_no_specification_type(db):
    brief = untyped(BRIEF_TYPE)
    assert start_as_draft(brief, actor='alice') is False
    prd = untyped(PRD_TYPE)
    Artifact.objects.filter(pk=prd.pk).update(status='WIP')
    prd.refresh_from_db()
    assert start_as_draft(prd, actor='alice') is False
    assert rows(brief.pk) == [] and rows(prd.pk) == []


# ------------------------------------------------------------- a retype

def test_a_retype_from_no_type_to_a_prd_gives_draft(db):
    artifact = untyped()
    assert apply_metadata(artifact.pk, actor='typist', document_type=PRD_TYPE)
    assert Artifact.objects.get(pk=artifact.pk).status == 'Draft'
    assert rows(artifact.pk) == [(None, 'Draft', 'typist')]


def test_a_retype_from_a_guide_to_a_feature_specification_gives_draft(db):
    artifact = untyped(BRIEF_TYPE)
    assert apply_metadata(artifact.pk, actor='typist', document_type=FEATURE_TYPE, governing_prd=new_prd())
    assert Artifact.objects.get(pk=artifact.pk).status == 'Draft'
    assert rows(artifact.pk) == [(None, 'Draft', 'typist')]


@pytest.mark.parametrize('status', [None, 'WIP'])
def test_a_retype_between_the_two_specification_types_keeps_the_status(db, status):
    artifact = untyped(PRD_TYPE)
    Artifact.objects.filter(pk=artifact.pk).update(status=status)

    assert apply_metadata(artifact.pk, actor='typist', document_type=FEATURE_TYPE, governing_prd=new_prd())

    assert Artifact.objects.get(pk=artifact.pk).status == status
    assert rows(artifact.pk) == []


def test_a_retype_that_names_a_status_follows_the_present_rules(db):
    artifact = untyped()
    assert apply_metadata(artifact.pk, actor='typist', caller=artifact_models.CALLER_PERSON,
                          document_type=PRD_TYPE, status='Ready for Audit')
    assert Artifact.objects.get(pk=artifact.pk).status == 'Ready for Audit'
    assert rows(artifact.pk) == [(None, 'Ready for Audit', 'typist')]


def test_an_existing_draft_gets_no_second_history_row(db):
    with transaction.atomic():
        artifact = announce.register_git_file(git_path(), commit='d' * 40, actor='alice', document_type=PRD_TYPE)
    assert not apply_metadata(artifact.pk, actor='reshape', caller=artifact_models.CALLER_PERSON, status='Draft')
    assert rows(artifact.pk) == [(None, 'Draft', 'alice')]

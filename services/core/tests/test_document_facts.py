"""
Facts about a Document, track A1 — the Document ID and the target version on
Core's record (REQ-02): the two columns and their history, the one write that
sets them (``apply_metadata``, REQ-05), its refusals, the admin save that must
not overwrite them, and the record read that returns them.

Every case runs through ``apply_metadata``, the admin's ``save_model``, the
record read (``GET /artifacts/<id>?record=true``), or the database itself where
a test says the DATABASE refuses. No test starts an agent.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib import admin
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.test import Client, RequestFactory

from artifacts import models
from artifacts.events import ARTIFACT_METADATA_CHANGED
from artifacts.models import (SOURCE_AGENT, SOURCE_GIT, Artifact, ArtifactFactChange, MetadataRefused, apply_metadata,
                              clean_fact, document_id_holder)
from tests.artifacts_support import (  # noqa: F401 - artifact_env is a fixture
    MARKDOWN_BYTES, admin_client, artifact_env, read_events, retrieve_url, upload,
)
from tests.test_artifacts_metadata import types  # noqa: F401 - types is a fixture

DOC_ID = 'documentIdentifier'
TARGET = 'targetVersion'
# The column of each fact, which is also the name of its argument to ``apply_metadata``.
COLUMN = ARGUMENT = {DOC_ID: 'document_identifier', TARGET: 'target_version'}


@pytest.fixture
def env(artifact_env, types):  # noqa: F811
    return artifact_env


def record(artifact) -> dict:
    return json.loads(Client().get(retrieve_url(artifact.id), {'record': 'true'}).content)


def new_artifact(filename: str = 'spec.md') -> Artifact:
    return upload(admin_client(f'curator-{uuid.uuid4().hex[:8]}'), content=MARKDOWN_BYTES, filename=filename)


def in_git(path: str) -> Artifact:
    return Artifact.objects.create(file=path, original_filename=path.rsplit('/', 1)[-1], source=SOURCE_GIT,
                                   uploaded_by='merger')


def fact_events(env, artifact) -> list[list[str]]:
    """The ``changed`` list of every metadata event of ``artifact``."""
    return [event['payload']['changed'] for event in read_events(env)
            if event['payload']['eventType'] == ARTIFACT_METADATA_CHANGED
            and event['payload']['artifactId'] == str(artifact.id)]


def history(artifact) -> list[tuple]:
    return [(c.fact, c.previous_value, c.new_value, c.actor)
            for c in ArtifactFactChange.objects.filter(artifact=artifact).order_by('id')]


def snapshot(artifact) -> tuple:
    artifact.refresh_from_db()
    return (artifact.document_identifier, artifact.target_version, artifact.updated_at,
            ArtifactFactChange.objects.filter(artifact=artifact).count())


# ------------------------------------------------------------------ REQ-02

@pytest.mark.parametrize('fact, first, second', [(DOC_ID, 'VRT-PRD-9', 'VRT-PRD-10'),
                                                 (TARGET, 'Work in the UI', 'v9.4')])
def test_a_fact_is_set_changed_repeated_and_cleared_with_its_history_and_events(env, fact, first, second):
    artifact = new_artifact()
    updated_at = Artifact.objects.get(pk=artifact.pk).updated_at
    argument = ARGUMENT[fact]

    assert apply_metadata(artifact.id, actor='alice', **{argument: first}) is True
    # The later of two changes stands, and the history shows both.
    assert apply_metadata(artifact.id, actor='bob', **{argument: f'  {second}  '}) is True
    assert apply_metadata(artifact.id, actor='carol', **{argument: second}) is False
    assert apply_metadata(artifact.id, actor='dave', **{argument: ''}) is True
    assert apply_metadata(artifact.id, actor='erin', **{argument: None}) is False

    stored = Artifact.objects.get(pk=artifact.pk)
    assert getattr(stored, COLUMN[fact]) == ''
    assert stored.updated_at == updated_at
    assert history(artifact) == [(fact, '', first, 'alice'), (fact, first, second, 'bob'), (fact, second, '', 'dave')]
    assert fact_events(env, artifact) == [[fact], [fact], [fact]]


def test_both_facts_in_one_call_are_one_event_naming_both(env):
    artifact = new_artifact()

    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1', target_version='Work in the UI')

    assert fact_events(env, artifact) == [[DOC_ID, TARGET]]
    rec = record(artifact)
    assert (rec['documentIdentifier'], rec['targetVersion']) == ('DOC-1', 'Work in the UI')


@pytest.mark.parametrize('fact, value, code', [
    (DOC_ID, 'D' * 101, 'DOCUMENT_ID_INVALID'),
    (DOC_ID, 'two words', 'DOCUMENT_ID_INVALID'),
    (DOC_ID, 'two\twords', 'DOCUMENT_ID_INVALID'),
    (TARGET, 'V' * 201, 'TARGET_VERSION_INVALID'),
    (TARGET, 'first line\nsecond line', 'TARGET_VERSION_INVALID'),
    (TARGET, 17, 'TARGET_VERSION_INVALID'),
])
def test_a_fact_outside_its_form_is_refused_and_nothing_changes(env, fact, value, code):
    artifact = new_artifact()
    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1', target_version='v1')
    before = snapshot(artifact)

    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(artifact.id, actor='bob', **{ARGUMENT[fact]: value})

    assert (refused.value.code, refused.value.http_status) == (code, 400)
    assert str(refused.value) == {
        DOC_ID: 'A Document ID is one word without spaces, at most 100 characters.',
        TARGET: 'A target version is one line of at most 200 characters.',
    }[fact]
    assert snapshot(artifact) == before


def test_the_longest_values_are_held(env):
    artifact = new_artifact()

    apply_metadata(artifact.id, actor='alice', document_identifier='D' * 100, target_version='V ' * 99 + 'VV')

    artifact.refresh_from_db()
    assert (len(artifact.document_identifier), len(artifact.target_version)) == (100, 200)


def test_clean_fact_strips_the_ends_and_gives_the_empty_value_for_none():
    assert clean_fact(DOC_ID, '  DOC-1 ') == 'DOC-1'
    assert clean_fact(TARGET, ' Work in the UI ') == 'Work in the UI'
    assert clean_fact(DOC_ID, None) == clean_fact(TARGET, '   ') == ''


def test_a_used_document_id_is_refused_naming_the_path_of_the_document_in_git(env):
    holder = in_git('strategy/x/PRD.md')
    apply_metadata(holder.id, actor='alice', document_identifier='VRT-PRD-9')
    artifact = new_artifact()
    before = snapshot(artifact)

    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(artifact.id, actor='bob', document_identifier='VRT-PRD-9', target_version='v1')

    assert (refused.value.code, refused.value.http_status) == ('DOCUMENT_ID_IN_USE', 409)
    assert str(refused.value) == 'The Document ID VRT-PRD-9 is already used by strategy/x/PRD.md.'
    assert snapshot(artifact) == before


def test_a_used_document_id_of_an_uploaded_document_names_its_original_filename(env):
    holder = new_artifact('notes.md')
    apply_metadata(holder.id, actor='alice', document_identifier='NOTE-1')
    artifact = new_artifact()

    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(artifact.id, actor='bob', document_identifier='NOTE-1')

    assert refused.value.http_status == 409
    assert str(refused.value) == 'The Document ID NOTE-1 is already used by notes.md.'


def test_a_used_document_id_of_a_document_without_an_original_filename_names_its_path(env):
    holder = Artifact.objects.create(file='agents/x/draft.md', original_filename='', source=SOURCE_AGENT,
                                     uploaded_by='backend-agent:s1')
    apply_metadata(holder.id, actor='alice', document_identifier='DRAFT-1')
    artifact = new_artifact()

    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(artifact.id, actor='bob', document_identifier='DRAFT-1')

    assert str(refused.value) == 'The Document ID DRAFT-1 is already used by agents/x/draft.md.'


def test_the_same_document_id_on_the_same_document_is_no_change(env):
    artifact = new_artifact()
    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1')

    assert apply_metadata(artifact.id, actor='bob', document_identifier='DOC-1') is False
    assert document_id_holder('DOC-1', besides=artifact.pk) is None
    assert document_id_holder('DOC-1').pk == artifact.pk
    assert len(history(artifact)) == 1


def test_documents_without_a_document_id_are_allowed_together(env):
    first, second = new_artifact('a.md'), new_artifact('b.md')

    apply_metadata(first.id, actor='alice', target_version='v1')
    apply_metadata(second.id, actor='alice', target_version='v1')
    apply_metadata(first.id, actor='alice', document_identifier='DOC-1')
    apply_metadata(first.id, actor='alice', document_identifier='')

    assert Artifact.objects.filter(pk__in=[first.pk, second.pk], document_identifier='').count() == 2
    assert document_id_holder('') is None


def test_the_database_refuses_a_second_document_with_the_same_document_id(env):
    first, second = new_artifact('a.md'), new_artifact('b.md')
    Artifact.objects.filter(pk=first.pk).update(document_identifier='DOC-1')

    with pytest.raises(IntegrityError, match='uq_artifact_document_identifier'), transaction.atomic():
        Artifact.objects.filter(pk=second.pk).update(document_identifier='DOC-1')


def test_an_integrity_error_at_the_save_is_the_same_refusal(env, monkeypatch):
    """Two calls can pass the check together; the database refuses the later
    one. The check is made to pass here, so the save meets the constraint."""
    holder = in_git('strategy/x/PRD.md')
    apply_metadata(holder.id, actor='alice', document_identifier='VRT-PRD-9')
    artifact = new_artifact()
    before = snapshot(artifact)
    monkeypatch.setattr(models, 'document_id_holder', lambda value, *, besides=None: None)

    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(artifact.id, actor='bob', document_identifier='VRT-PRD-9', target_version='v1')

    assert (refused.value.code, refused.value.http_status) == ('DOCUMENT_ID_IN_USE', 409)
    assert str(refused.value) == 'The Document ID VRT-PRD-9 is already used by strategy/x/PRD.md.'
    assert snapshot(artifact) == before
    assert fact_events(env, artifact) == []


def test_a_change_of_type_keeps_both_facts_and_an_untyped_document_holds_them(env):
    artifact = new_artifact()
    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1', target_version='Work in the UI')
    assert Artifact.objects.get(pk=artifact.pk).document_type_id is None

    apply_metadata(artifact.id, actor='alice', document_type='Build Brief')
    apply_metadata(artifact.id, actor='alice', document_type='Test Plan')
    apply_metadata(artifact.id, actor='alice', document_type=None)

    rec = record(artifact)
    assert (rec['documentType'], rec['documentIdentifier'], rec['targetVersion']) == (
        None, 'DOC-1', 'Work in the UI')
    assert len(rec['factHistory']) == 2


def test_an_admin_save_of_a_stale_form_keeps_a_fact_set_in_between(env):
    """The form's record is read before a call sets both facts; its save
    writes every column, so it reads the facts again first."""
    client = admin_client('curator')
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    stale = Artifact.objects.get(pk=artifact.pk)
    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1', target_version='Work in the UI')

    model_admin = admin.site._registry[Artifact]
    request = RequestFactory().post('/')
    request.user = get_user_model().objects.get(username='curator')
    form = model_admin.get_form(request, stale, change=True)(data={'original_filename': 'renamed.md'},
                                                             instance=stale)
    assert form.is_valid(), form.errors
    with transaction.atomic():
        model_admin.save_model(request, form.save(commit=False), form, True)

    stored = Artifact.objects.get(pk=artifact.pk)
    assert (stored.original_filename, stored.document_identifier, stored.target_version) == (
        'renamed.md', 'DOC-1', 'Work in the UI')


def test_the_record_gives_both_facts_and_their_history(env):
    artifact = new_artifact()
    assert {key: record(artifact)[key] for key in (DOC_ID, TARGET, 'factHistory')} == {
        DOC_ID: None, TARGET: None, 'factHistory': []}

    apply_metadata(artifact.id, actor='alice', document_identifier='DOC-1')
    apply_metadata(artifact.id, actor='bob', target_version='v1')
    apply_metadata(artifact.id, actor='carol', target_version='')

    rec = record(artifact)
    changes = list(ArtifactFactChange.objects.filter(artifact=artifact).order_by('id'))
    assert (rec[DOC_ID], rec[TARGET]) == ('DOC-1', None)
    assert rec['factHistory'] == [
        {'fact': DOC_ID, 'previousValue': None, 'newValue': 'DOC-1', 'actor': 'alice',
         'changedAt': changes[0].changed_at.isoformat()},
        {'fact': TARGET, 'previousValue': None, 'newValue': 'v1', 'actor': 'bob',
         'changedAt': changes[1].changed_at.isoformat()},
        {'fact': TARGET, 'previousValue': 'v1', 'newValue': None, 'actor': 'carol',
         'changedAt': changes[2].changed_at.isoformat()},
    ]


def test_the_database_refuses_a_history_row_of_another_fact(env):
    artifact = new_artifact()

    with pytest.raises(IntegrityError, match='ck_artifact_fact_change_fact'), transaction.atomic():
        ArtifactFactChange.objects.create(artifact=artifact, fact='title', actor='alice')

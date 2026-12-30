"""
Features View REQ-01: ``store.set_story_feature``, the one write of a story's
feature link for a person and for the fill, against the real store, write
gate and database. The two routes that call it are tested in
``test_library_work_item_changes.py`` and ``test_library_new_work_item.py``,
which share the helpers of this file.
"""

from __future__ import annotations

import uuid

import pytest

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SOURCE_GIT, Artifact, ArtifactSupersession
from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import lib
from tests.test_library_work_item import PROJECT, new_item
from tests.test_library_work_item_record import STORY_FIELDS
from workitems import project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemSpecificationLink

__all__ = ['lib', 'permissive_jira']

UPDATED = 'work_item.updated'
RECORDED = 'work_item.specification_link_recorded'
# The five story fields, filled, so that a story may stand past `proposed`.
FILLED = {key: STORY_FIELDS[key] for key in ('behavior', 'acceptanceCriteria', 'constraints', 'edgeCases',
                                             'outOfScope')}


# ------------------------------------------------------------------ helpers

def document(name: str = 'features/export.md', document_type: str | None = FEATURE_TYPE, *,
             repository: str = PROJECT) -> Artifact:
    """A document's record: the file ``name`` of a library repository, a
    Feature Specification of the test project unless told otherwise."""
    return Artifact.objects.create(file=f'git/{repository}/{name}', original_filename=name.rsplit('/', 1)[-1],
                                   uploaded_by='tester', document_type_id=document_type, source=SOURCE_GIT)


def replaced(old: Artifact) -> Artifact:
    """``old``, replaced by a new Feature Specification."""
    new = document(f'features/{uuid.uuid4()}.md')
    ArtifactSupersession.objects.create(superseding=new, superseded=old, actor='tester')
    return old


def linked(item_id: str) -> tuple | None:
    """The item's stored link: its document id and its requirement."""
    link = WorkItemSpecificationLink.objects.filter(work_item_id=item_id).first()
    return None if link is None else (str(link.artifact_id), link.requirement_id)


def feature_rows(item_id: str) -> list[tuple]:
    """The item's ``feature`` history rows: old value, new value, actor."""
    rows = WorkItemHistory.objects.filter(work_item_id=item_id, field='feature').order_by('occurred_at', 'id')
    return [(row.old_value, row.new_value, row.actor) for row in rows]


def updated_events(item_id: str) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(work_item_id=item_id, event_type=UPDATED))


def recorded_events(item_id: str) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(work_item_id=item_id, event_type=RECORDED))


def stored(item_id: str) -> tuple:
    """What the write can change: the link, the item's status and time, the
    history rows and the events."""
    item = WorkItem.all_objects.get(id=item_id)
    return (linked(item_id), item.status, item.updated_at, WorkItemHistory.objects.count(),
            OutboxEvent.objects.count())


# ------------------------------------------------------------------- tests

def test_set_change_and_remove_each_write_the_link_one_row_and_one_event(lib):
    story = new_item(type='story')
    first, second = document('features/one.md'), document('features/two.md')
    OutboxEvent.objects.all().delete()

    for document_id, old in ((first.id, None), (second.id, str(first.id)), (None, str(second.id))):
        before = WorkItem.objects.get(id=story).updated_at
        rows, events = len(feature_rows(story)), len(updated_events(story))

        item = store.set_story_feature(story, document_id, actor='alice')

        new = str(document_id) if document_id else None
        assert linked(story) == (None if new is None else (new, ''))
        assert feature_rows(story)[rows:] == [(old, new, 'alice')]
        [event] = updated_events(story)[events:]
        assert event.payload == {'id': story, 'changed': ['feature']}
        assert item.updated_at > before
        assert item.updated_at == WorkItem.objects.get(id=story).updated_at
    assert recorded_events(story) == []


def test_the_linked_document_again_writes_nothing_and_keeps_the_requirement(lib):
    story = new_item(type='story')
    spec = document()
    store.record_specification_link(story, spec.id, 'REQ-03', actor='tester')
    before = stored(story)

    store.set_story_feature(story, spec.id, actor='alice')
    store.set_story_feature(story, str(spec.id), actor='alice')

    assert stored(story) == before
    assert linked(story) == (str(spec.id), 'REQ-03')


def test_none_for_a_story_without_a_link_writes_nothing(lib):
    story = new_item(type='story')
    before = stored(story)

    store.set_story_feature(story, None, actor='alice')

    assert stored(story) == before


def test_only_if_none_writes_a_story_without_a_link_and_nothing_for_one_with_a_link(lib):
    """REQ-05: the fill never changes a link that exists. With
    ``only_if_none`` a story without a link is written as without it; a
    story with a link raises ``StoryHasFeatureError`` and nothing is
    written, whichever document is asked for."""
    without, with_link = new_item(type='story'), new_item(type='story')
    spec, other = document('features/one.md'), document('features/two.md')
    store.set_story_feature(with_link, other.id, actor='alice')
    OutboxEvent.objects.all().delete()
    before = WorkItem.objects.get(id=without).updated_at

    item = store.set_story_feature(without, spec.id, actor='feature-fill', only_if_none=True)

    assert linked(without) == (str(spec.id), '')
    assert feature_rows(without) == [(None, str(spec.id), 'feature-fill')]
    [event] = updated_events(without)
    assert event.payload == {'id': without, 'changed': ['feature']}
    assert item.updated_at > before

    kept = stored(with_link)
    for document_id in (spec.id, other.id):
        with pytest.raises(store.StoryHasFeatureError) as raised:
            store.set_story_feature(with_link, document_id, actor='feature-fill', only_if_none=True)
        assert raised.value.document_id == str(other.id)
        assert stored(with_link) == kept
    assert feature_rows(with_link) == [(None, str(other.id), 'alice')]
    assert updated_events(with_link) == []


def test_a_link_to_a_prd_is_replaced_and_its_id_is_the_old_value(lib):
    story = new_item(type='story')
    prd = document('PRD.md', PRD_TYPE)
    spec = document()
    store.record_specification_link(story, prd.id, 'REQ-01', actor='tester')

    store.set_story_feature(story, spec.id, actor='alice')

    assert linked(story) == (str(spec.id), '')
    assert feature_rows(story) == [(str(prd.id), str(spec.id), 'alice')]


@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_a_finished_story_takes_a_feature_and_keeps_its_status(lib, status):
    story = new_item(type='story', status=status, storyDetail=FILLED)
    items = WorkItem.all_objects.count()
    spec = document()

    store.set_story_feature(story, spec.id, actor='alice')

    assert WorkItem.objects.get(id=story).status == status
    assert linked(story) == (str(spec.id), '')
    assert WorkItem.all_objects.count() == items


def test_the_store_does_not_check_the_document_beyond_its_existence(lib):
    """The caller decides whether a document may be chosen
    (``feature_refusal``); the store accepts a replaced document and one of
    another project, as the fill may need."""
    story = new_item(type='story')
    elsewhere = replaced(document(repository='other-project'))

    store.set_story_feature(story, elsewhere.id, actor='fill')

    assert linked(story) == (str(elsewhere.id), '')


def test_an_item_that_is_not_a_story_is_refused_and_nothing_is_written(lib):
    task = new_item()
    before = stored(task)

    with pytest.raises(store.ValidationError):
        store.set_story_feature(task, document().id, actor='alice')

    assert stored(task) == before


def test_a_deleted_story_and_a_missing_item_are_refused(lib):
    story = new_item(type='story')
    store.mark_work_item_deleted(story, actor='tester')
    spec = document()

    for item_id in (story, str(uuid.uuid4())):
        with pytest.raises(store.ValidationError):
            store.set_story_feature(item_id, spec.id, actor='alice')
    assert linked(story) is None


def test_a_document_that_does_not_exist_is_refused(lib):
    story = new_item(type='story')
    before = stored(story)

    with pytest.raises(store.UnresolvedArtifactError):
        store.set_story_feature(story, uuid.uuid4(), actor='alice')

    assert stored(story) == before


def test_a_project_kept_by_an_outside_tracker_is_refused_by_the_write_gate(lib, permissive_jira):
    story = new_item(type='story', externalKey='TP-1')
    spec = document()
    project_config.set_mode(PROJECT, 'jira')
    before = stored(story)

    with pytest.raises(write_gate.WriteGateRejectedError):
        store.set_story_feature(story, spec.id, actor='alice', origin=write_gate.Origins.ADMIN_UI)

    assert stored(story) == before
    assert permissive_jira.received == []

"""
Story Foundry REQ-10 and REQ-11 (v8.2): Definition Work Tracking REQ-16's
Delivered task. A work item with a specification link that reaches ``done``
by any path, a caller's transition or Core's parent rollup (which stops a
story at ``in-review`` until a person accepts it), gets one task for
``pm-drafting-agent``, linked to it by ``delivery-check-for``; none in a
project whose agents list does not name ``pm-drafting-agent`` (Decision 4);
none while one is open.

Feature View REQ-15: the task is made only when the linked document can
become Delivered at that moment, a Feature Specification In Progress whose
own basis passes or a governing Major-version PRD, not Delivered, the basis of
whose Feature Specifications passes. Reshape Features REQ-12: a replaced
Feature Specification is left out of that basis. ``story()`` gives the fixture's feature
the type and the status of the first case unless a test shapes its document
itself. The tests with two database connections run with real transactions.

Items are made through ``store.create_work_item`` and moved through
``store.transition_status``, the functions Core's command consumer and
routes call.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import transaction

from artifacts.models import FEATURE_TYPE, PRD_TYPE, STATUS_DELIVERED, Artifact, ArtifactSupersession
from tests.acceptance_support import accept
from tests.test_library_app_support import _library_env, import_folder, record_for
from tests.test_library_work_item_comment import finish, in_thread
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    BARE_PROJECT, DRAFTING, FEATURE_PATH, HELLO_WORLD, PRD_PATH, audit_env, configure_pm_agents, item, make, own_project,
    move, shipped_project,
)
from workitems import registry, store
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemLink

STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'a', 'constraints': 'c', 'edgeCases': 'e',
                'outOfScope': 'o'}


IN_PROGRESS = 'In Progress'
FEATURE_IN_PROGRESS = (FEATURE_TYPE, IN_PROGRESS)


def story(env, name='Story one', *, project=None, spec=True, status='ready', parent=None, document=None,
          requirement='REQ-01', shape=FEATURE_IN_PROGRESS):
    """A story linking ``document``, the fixture's feature by default. REQ-15:
    the linked document is given ``shape``, its type and its status, unless
    ``shape`` is None, which leaves it as the test made it."""
    extra = {'storyDetail': STORY_DETAIL}
    if spec:
        document = document or env.feature
        if shape is not None:
            Artifact.objects.filter(pk=document.pk).update(document_type=shape[0], status=shape[1])
        extra['specificationLink'] = {'artifactId': str(document.id), 'requirementId': requirement}
    if project:
        extra['project'] = project
        own_project(env.prd, env.feature, project)
    return make('story', name, status=status, parent=parent, **extra)


@pytest.fixture
def older_link(monkeypatch):
    """A link from before the shared library. A specification without a PRD belongs to the project that its library is named
    after, and this library has no project's name, so the store refuses a new link to it (Shared Library REQ-11)."""
    monkeypatch.setattr(store, '_refuse_specification_of_another_project', lambda item, artifact_id: None)


def delivered_tasks(story_id) -> list[WorkItem]:
    ids = WorkItemLink.objects.filter(to_work_item_id=story_id, link_type='delivery-check-for') \
        .values_list('from_work_item_id', flat=True)
    return list(WorkItem.objects.filter(id__in=ids).order_by('created_at', 'id'))


def test_req10_a_story_moved_to_done_gets_one_delivered_task(audit_env):
    story_id = story(audit_env)
    move(story_id, 'in-progress', 'done')

    (task,) = delivered_tasks(story_id)
    assert task.type == 'task' and task.status == 'ready' and task.parent_id is None
    assert task.assignee_agent_id == DRAFTING
    assert task.project == item(story_id).project
    assert list(WorkItemArtifactLink.objects.filter(work_item=task).values_list('artifact_id', flat=True)) == [
        audit_env.feature.id]
    assert 'Story one' in task.description and str(story_id) in task.description
    assert str(audit_env.feature.id) in task.description and 'REQ-01' in task.description
    assert 'delivered-condition-not-met' in task.description
    assert task.history.filter(field='status').get().actor == 'platform:core'
    assert not WorkItem.objects.filter(parent_id=story_id).exists()


def test_req10_a_story_whose_work_is_finished_gets_one_when_a_person_accepts_it(audit_env):
    story_id = story(audit_env, status='in-progress')
    child = make('task', 'implement', parent=story_id, agent='backend-agent', status='ready')
    move(child, 'in-progress', 'done')

    assert item(story_id).status == 'in-progress'
    assert delivered_tasks(story_id) == []

    accept(story_id)
    (task,) = delivered_tasks(story_id)
    assert task.parent_id is None and task.assignee_agent_id == DRAFTING


def test_req10_no_task_for_a_status_other_than_done_or_without_a_specification_link(audit_env):
    with_spec = story(audit_env)
    move(with_spec, 'in-progress', 'in-review')
    move(with_spec, 'cancelled')
    assert delivered_tasks(with_spec) == []

    without = story(audit_env, 'No spec', spec=False)
    move(without, 'in-progress', 'done')
    assert item(without).status == 'done'
    assert not WorkItemLink.objects.filter(link_type='delivery-check-for').exists()


def test_req10_a_project_without_pm_drafting_agent_moves_the_story_and_creates_no_task(audit_env):
    story_id = story(audit_env, project=BARE_PROJECT)
    move(story_id, 'in-progress', 'done')
    assert item(story_id).status == 'done'
    assert delivered_tasks(story_id) == []
    assert not WorkItem.objects.filter(display_name__startswith='Delivered check: ').exists()


def test_req10_hello_world_as_shipped_moves_the_story_and_creates_no_task(audit_env):
    assert DRAFTING not in shipped_project(HELLO_WORLD)['agents']
    story_id = story(audit_env, project=HELLO_WORLD)
    move(story_id, 'in-progress', 'done')
    assert item(story_id).status == 'done'
    assert delivered_tasks(story_id) == []


def test_req11_no_second_task_while_one_is_open_and_a_new_one_after_it_closed(audit_env):
    story_id = story(audit_env)
    move(story_id, 'in-progress', 'done')
    (first,) = delivered_tasks(story_id)

    move(story_id, 'in-progress', 'done')
    assert delivered_tasks(story_id) == [first]

    move(first.id, 'in-progress', 'done')
    move(story_id, 'in-progress', 'done')
    tasks = delivered_tasks(story_id)
    assert len(tasks) == 2 and tasks[0].id == first.id and tasks[1].status == 'ready'


# ------------------------------------------------- Feature View REQ-15

def shaped(artifact, type_=FEATURE_TYPE, status=None, prd=None) -> Artifact:
    """The document with this type, status and governing PRD, set directly."""
    Artifact.objects.filter(pk=artifact.pk).update(document_type=type_, status=status, governing_prd=prd)
    return Artifact.objects.get(pk=artifact.pk)


def new_document(type_=FEATURE_TYPE, status=None, prd=None) -> Artifact:
    return Artifact.objects.create(file=f'tests/fv-a2-{uuid.uuid4().hex}.md', original_filename='other.md',
                                   uploaded_by='tester', document_type_id=type_, status=status, governing_prd=prd)


def finished(env, document, name) -> uuid.UUID:
    """A story linking ``document``, moved to ``done``."""
    story_id = story(env, name, document=document, shape=None, status='in-progress')
    move(story_id, 'done')
    return story_id


def governed_by_prd(env, feature_status, prd_status=None) -> tuple[Artifact, Artifact]:
    """The fixture's PRD typed Major-version PRD, and its feature governed by it."""
    prd = shaped(env.prd, PRD_TYPE, prd_status)
    return prd, shaped(env.feature, FEATURE_TYPE, feature_status, prd)


def moved_to_done(env, document) -> uuid.UUID:
    story_id = story(env, 'Moved', document=document, shape=None, status='in-progress')
    move(story_id, 'done')
    assert item(story_id).status == 'done'
    return story_id


def test_req15_a_feature_in_progress_whose_other_items_are_done_and_no_prd_gets_one(audit_env, older_link):
    feature = shaped(audit_env.feature, FEATURE_TYPE, IN_PROGRESS)
    finished(audit_env, feature, 'Earlier')
    moved = moved_to_done(audit_env, feature)
    assert len(delivered_tasks(moved)) == 1


@pytest.mark.parametrize('other', ['open', 'cancelled'])
def test_req15_a_feature_with_another_item_open_or_cancelled_gets_none_and_the_move_proceeds(audit_env, other):
    prd, feature = governed_by_prd(audit_env, IN_PROGRESS)
    finished(audit_env, new_document(prd=prd), 'Other feature')
    sibling = story(audit_env, 'Sibling', document=feature, shape=None)
    if other == 'cancelled':
        move(sibling, 'cancelled')
    parent = make('task', 'Parent', status='in-progress')
    moved = story(audit_env, 'Moved', document=feature, shape=None, status='in-progress', parent=parent)
    blocked = make('task', 'Blocked', status='waiting-on-dependency')
    store.create_link(moved, blocked, 'blocks', actor='tester')

    move(moved, 'done')
    assert item(moved).status == 'done'
    assert delivered_tasks(moved) == []
    assert item(parent).status == 'done'
    assert item(blocked).status == 'ready'


def test_req15_a_feature_in_progress_whose_prd_has_another_open_feature_gets_one(audit_env):
    prd, feature = governed_by_prd(audit_env, IN_PROGRESS)
    story(audit_env, 'Open story of another feature', document=new_document(prd=prd), shape=None)
    moved = moved_to_done(audit_env, feature)
    assert len(delivered_tasks(moved)) == 1


@pytest.mark.parametrize('feature_status', [None, STATUS_DELIVERED])
def test_req15_a_prd_whose_features_are_all_done_gets_one(audit_env, feature_status):
    prd, feature = governed_by_prd(audit_env, feature_status)
    finished(audit_env, new_document(prd=prd), 'Other feature')
    finished(audit_env, new_document(status=STATUS_DELIVERED, prd=prd), 'Delivered feature')
    moved = moved_to_done(audit_env, feature)
    assert len(delivered_tasks(moved)) == 1


def replace(document: Artifact) -> None:
    """``document`` superseded by a new document without a type."""
    ArtifactSupersession.objects.create(superseding=new_document(type_=None), superseded=document, actor='tester')


@pytest.mark.parametrize('replaced', [False, True])
@pytest.mark.parametrize('feature_status', [None, STATUS_DELIVERED])
def test_req15_a_prd_with_a_feature_without_a_story_gets_none(audit_env, feature_status, replaced):
    """Reshape Features REQ-12: a replaced specification without a story no
    longer holds its PRD back, so only the one that is not replaced gives
    none."""
    prd, feature = governed_by_prd(audit_env, feature_status)
    finished(audit_env, new_document(prd=prd), 'Other feature')
    without = new_document(prd=prd)
    if replaced:
        replace(without)
    moved = moved_to_done(audit_env, feature)
    assert len(delivered_tasks(moved)) == (1 if replaced else 0)


def test_req12_a_prd_whose_new_feature_is_done_and_whose_two_replaced_features_have_no_story_gets_one(
        audit_env):
    """Reshape Features REQ-12's Acceptance: the new feature has only done
    stories, and the two old features it replaces have none."""
    prd, new = governed_by_prd(audit_env, None)
    for _ in range(2):
        replace(new_document(prd=prd))
    finished(audit_env, new, 'Earlier story of the new feature')
    moved = moved_to_done(audit_env, new)
    assert len(delivered_tasks(moved)) == 1


def test_req12_a_prd_whose_every_feature_is_replaced_has_no_basis_and_gets_none(audit_env):
    prd, feature = governed_by_prd(audit_env, None)
    other = new_document(prd=prd)
    finished(audit_env, other, 'Story of the other feature')
    replace(feature)
    replace(other)
    moved = moved_to_done(audit_env, feature)
    assert item(moved).status == 'done'
    assert delivered_tasks(moved) == []


def test_req15_a_delivered_feature_under_a_delivered_prd_gets_none(audit_env):
    prd, feature = governed_by_prd(audit_env, STATUS_DELIVERED, STATUS_DELIVERED)
    finished(audit_env, new_document(prd=prd), 'Other feature')
    moved = moved_to_done(audit_env, feature)
    assert delivered_tasks(moved) == []


def test_req15_a_feature_without_a_status_and_without_a_prd_gets_none(audit_env, older_link):
    feature = shaped(audit_env.feature, FEATURE_TYPE, None)
    moved = moved_to_done(audit_env, feature)
    assert delivered_tasks(moved) == []


@pytest.mark.parametrize('document', ['prd', 'untyped'])
def test_req15_a_prd_or_a_document_without_a_type_gets_none(audit_env, document):
    linked = shaped(audit_env.prd, PRD_TYPE) if document == 'prd' else shaped(audit_env.feature, None)
    moved = moved_to_done(audit_env, linked)
    assert delivered_tasks(moved) == []


def test_req15_a_child_and_its_parent_done_in_one_rollup_give_one_task_for_the_parent(audit_env):
    link = {'artifactId': str(audit_env.feature.id), 'requirementId': 'REQ-01'}
    parent = make('task', 'Parent', status='in-progress', specificationLink=link)
    child = story(audit_env, 'Child', status='in-progress', parent=parent)

    move(child, 'done')
    assert item(child).status == 'done' and item(parent).status == 'done'
    assert delivered_tasks(child) == []
    assert len(delivered_tasks(parent)) == 1


# ------------------------------------------------- Feature View REQ-02

def test_req02_the_description_names_the_requirement_when_there_is_one(audit_env):
    story_id = story(audit_env)
    move(story_id, 'in-progress', 'done')
    (task,) = delivered_tasks(story_id)
    assert f'({audit_env.feature.id}), requirement REQ-01.\n' in task.description


def test_req02_the_description_names_the_specification_alone_when_the_requirement_is_empty(audit_env):
    story_id = story(audit_env, requirement='')
    move(story_id, 'in-progress', 'done')
    (task,) = delivered_tasks(story_id)
    assert f'({audit_env.feature.id}).\n' in task.description
    assert 'requirement' not in task.description


# ------------------------------------- REQ-15: two moves at the same time

@pytest.fixture
def committed_audit_env(transactional_db, settings, tmp_path, redis_client, monkeypatch):
    """``audit_env`` with real transactions, for a second connection."""
    original = configure_pm_agents(settings, tmp_path)
    env = _library_env(settings, tmp_path, redis_client, monkeypatch)
    import_folder(env, {'stage/PRD.md': b'# PRD\n\nThe stage PRD.\n',
                        'stage/features/feature.md': b'# Feature\n\nThe feature.\n'})
    env.prd = record_for(PRD_PATH)
    env.feature = record_for(FEATURE_PATH)
    own_project(env.prd, env.feature)
    yield env
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def test_req15_a_move_that_finds_the_lock_held_does_not_wait_and_creates_one_task(committed_audit_env):
    first = story(committed_audit_env, 'First', status='in-progress')
    second = story(committed_audit_env, 'Second', status='in-progress')
    with transaction.atomic():
        move(first, 'done')
        assert delivered_tasks(first) == []
        # The second move runs on its own connection while the first
        # transaction holds the lock; ``finish`` fails if it waits.
        finish(*in_thread(lambda: move(second, 'done')))
        assert len(delivered_tasks(second)) == 1
    assert item(first).status == 'done' and item(second).status == 'done'
    tasks = delivered_tasks(first) + delivered_tasks(second)
    assert [t for t in tasks if t.status == 'ready']


def test_req15_the_same_moves_in_sequence_give_one_task_for_the_last_story(committed_audit_env):
    first = story(committed_audit_env, 'First', status='in-progress')
    second = story(committed_audit_env, 'Second', status='in-progress')
    move(first, 'done')
    finish(*in_thread(lambda: move(second, 'done')))
    assert item(first).status == 'done' and item(second).status == 'done'
    assert delivered_tasks(first) == []
    assert len(delivered_tasks(second)) == 1

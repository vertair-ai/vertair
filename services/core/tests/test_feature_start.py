"""
Reshape Features REQ-14 and REQ-15, and Documents by Status REQ-16:
``GET /api/build-briefs/<id>/start`` reads whether a build brief can be
started, and ``POST`` creates one story-writing task for it and sets every
specification it covers to In Progress.

The set-up is the one of ``test_features_single`` (``briefed``): a PRD, four
specifications, each Ready for Audit, an approved brief that covers Alpha
and Beta, a list of bug fixes, two briefs without an approval that cover
Gamma, and briefs that the tests type when they need them. Agent execution
is not started: the task is only created. The tests with two requests at the
same moment use real transactions (``committed_lib``), one thread and so one
database connection for each request, and a limit on every wait.

Shared Library REQ-08, at the end of this file: two projects share the one
library SHELF, whose name is its own (the brief's rule 6), with a registry
of the form of ``test_document_projects.projects`` in which both projects
have the drafting agent.
"""

from __future__ import annotations

import json
import os
import threading
import uuid

import pytest
from django.contrib.auth.models import Group
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from artifacts import in_progress
from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactStatusChange, ArtifactSupersession
from library import announce, build_brief, feature_start, gitrepo, reshape_accept
from library.prd_reviews import Refused
from tests.jira_fixture import permissive_jira  # noqa: F401 - a fixture
from tests.test_document_projects import NAMED, OTHER, SHELF
from tests.test_feature_requests import FOLDER as REQUESTS_FOLDER, _make_library
from tests.test_features_list import FOLDER, _add_features, story, typed
from tests.test_features_single import (  # noqa: F401 - briefed and briefed_without_agent are fixtures
    APPROVED_BY_ANN, READY, START_FILES, _brief_text, _make_start_library, brief_entry, briefed,
    briefed_without_agent, briefs, no_drafting_agent, story_task,
)
from tests.test_library_app_support import committed_lib, csrf, lib, merge, person  # noqa: F401 - fixtures
from tests.test_library_decision_put import manager, pm_agents  # noqa: F401 - pm_agents is a fixture
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from tests.test_library_work_item_comment import WAIT_S, in_thread, wait_for_a_blocked_backend
from tests.test_reshape_accept_checks import drafted, the_manager
from tests.test_v82_audit_story_support import DRAFTING
from workitems import assignment, project_config, registry, store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemArtifactLink, WorkItemHistory

REPLACED = 'This build brief was replaced.'
REQUESTED = 'The stories of this build brief are already requested.'
NOT_APPROVED = 'This build brief is not approved yet, or its approval is not merged.'
COVERS_NOTHING = 'This build brief covers no feature.'
START_DELETED = ('The story-writing task for this brief was deleted, so this brief cannot be started again. '
                 'Create a story-writing task for this brief by hand.')
BRIEF_CHANGED = 'The features of this build brief changed. Check the list and press again.'
MAY_NOT_START = 'Starting a build needs the permission workitems.add_workitem.'


# ------------------------------------------------------------------ helpers

def url(brief_id) -> str:
    return f'/api/build-briefs/{brief_id}/start'


def read(brief: Artifact, client: Client | None = None) -> dict:
    response = (client or manager(f'reader-{uuid.uuid4()}')).get(url(brief.id))
    assert response.status_code == 200, response.content
    return response.json()


def post(client: Client, brief_id, body=None, *, raw: str | None = None, token: str | None = None):
    data = raw if raw is not None else json.dumps(body)
    return client.post(url(brief_id), data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def start(client: Client, brief: Artifact, *features: Artifact, token: str | None = None):
    """The start of the brief with these features, by default those that its
    read lists."""
    keys = [str(f.id) for f in features] if features else [c['key'] for c in read(brief)['covers']]
    return post(client, brief.id, {'features': keys}, token=token)


def state() -> tuple:
    """Every work item, its links and history, every document's status and
    status history, and the outbox."""
    rows = (
        WorkItem.all_objects.values_list('id', 'status', 'deleted_at', 'updated_at'),
        WorkItemArtifactLink.objects.values_list('work_item', 'artifact', 'position'),
        WorkItemHistory.objects.values_list('id'),
        Artifact.objects.values_list('id', 'status', 'updated_at'),
        ArtifactStatusChange.objects.values_list('id'),
        OutboxEvent.objects.values_list('id'),
    )
    return tuple(sorted(map(repr, query)) for query in rows)


def status_of(document: Artifact) -> str | None:
    return Artifact.objects.get(id=document.id).status


def set_status(document: Artifact, status: str | None) -> None:
    Artifact.objects.filter(id=document.id).update(status=status)


def last_change(document: Artifact) -> ArtifactStatusChange | None:
    return ArtifactStatusChange.objects.filter(artifact_id=document.id).order_by('changed_at', 'id').last()


def held_in_progress(monkeypatch):
    """``set_in_progress`` that waits, at its first call, until ``go`` is
    set: the start then holds the library's lock and its transaction, after
    its row locks. Returns (reached, go)."""
    reached, go = threading.Event(), threading.Event()
    original = in_progress.set_in_progress

    def held(specification_id):
        if not reached.is_set():
            reached.set()
            assert go.wait(WAIT_S)
        return original(specification_id)

    monkeypatch.setattr(in_progress, 'set_in_progress', held)
    return reached, go


def joined(thread, outcome) -> dict:
    thread.join(WAIT_S)
    assert not thread.is_alive()
    return outcome


def _refused(response, status: int, code: str, message: str | None = None) -> None:
    assert response.status_code == status, response.content
    body = response.json()
    assert body['error'] == code, body
    if message is not None:
        assert body['message'] == message, body


def refused_with(answer: dict, sentence: str) -> None:
    assert answer['offered'] is False, answer
    assert answer['missing'] == sentence, answer


def entry(feature: Artifact, name: str, state: str | None = 'planned', status: str | None = READY) -> dict:
    return {'key': str(feature.id), 'name': name, 'state': state, 'status': status}


# ------------------------------------------------------------ the read (REQ-14)

def test_req14_an_approved_brief_of_planned_ready_features_is_offered(briefed):
    assert read(briefed['approved']) == {
        'offered': True, 'missing': None, 'approval': 'Ann, December 30',
        'covers': [entry(briefed['alpha'], 'Alpha'), entry(briefed['beta'], 'Beta')], 'task': None,
    }


def test_req14_one_ready_for_audit_and_one_audited_is_offered(briefed):
    set_status(briefed['beta'], 'Audited')
    answer = read(briefed['approved'])
    assert answer['offered'] is True
    assert answer['covers'] == [entry(briefed['alpha'], 'Alpha'), entry(briefed['beta'], 'Beta', status='Audited')]


def test_req14_task_ids_are_version_5_from_the_one_namespace(briefed):
    brief_id = briefed['approved'].id
    assert feature_start.STORY_TASKS == uuid.uuid5(uuid.NAMESPACE_URL, 'vertair:story-writing-task')
    assert feature_start.task_id(brief_id) == uuid.uuid5(feature_start.STORY_TASKS, str(brief_id))
    assert feature_start.task_id(brief_id).version == 5
    assert feature_start.task_id(brief_id) == feature_start.task_id(str(brief_id))


# Row 1

def test_req14_row_1_a_replaced_brief(briefed):
    ArtifactSupersession.objects.create(superseding=briefed['draft'], superseded=briefed['approved'],
                                        actor='tester')
    refused_with(read(briefed['approved']), REPLACED)


# Row 2

def test_req14_row_2_a_start_already_created_the_task_and_task_names_it(briefed):
    task = story_task(briefed['approved'])
    answer = read(briefed['approved'])
    refused_with(answer, REQUESTED)
    assert answer['task'] == task


def test_req14_row_2_a_deleted_task_gives_the_sentence_of_start_deleted_and_no_task(briefed):
    store.mark_work_item_deleted(story_task(briefed['approved']), actor='tester')
    answer = read(briefed['approved'])
    refused_with(answer, START_DELETED)
    assert answer['task'] is None


def test_req14_row_2_a_task_of_another_id_is_not_searched_for(briefed):
    store.create_work_item({'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'task', 'status': 'proposed',
                            'displayName': 'Write stories: A Build Brief',
                            'artifactLinks': [str(briefed['approved'].id)]}, actor='tester')
    answer = read(briefed['approved'])
    assert answer['offered'] is True and answer['task'] is None


# Row 3

def test_req14_row_3_a_brief_that_is_not_approved(briefed):
    answer = read(briefed['draft'])
    refused_with(answer, NOT_APPROVED)
    assert answer['approval'] is None
    assert answer['covers'] == [entry(briefed['gamma'], 'Gamma')]


def test_req14_row_3_a_brief_without_text_on_main_is_not_approved(briefed):
    missing = Artifact.objects.create(file=f'git/{PROJECT}/{FOLDER}/prds/sp/brief-only-here.md',
                                      original_filename='brief-only-here.md', uploaded_by='tester', source='git',
                                      document_type_id=feature_start.BRIEF_TYPE)
    answer = read(missing)
    refused_with(answer, NOT_APPROVED)
    assert answer['covers'] == []


# Row 4

@pytest.mark.parametrize('name', ['no_column', 'no_link', 'fixes_only'])
def test_req14_row_4_a_brief_that_covers_nothing(briefed, name):
    brief = typed(briefed[name].path.split(f'{FOLDER}/', 1)[1], feature_start.BRIEF_TYPE)
    answer = read(brief)
    refused_with(answer, COVERS_NOTHING)
    assert answer['approval'] == 'Ann, December 30' and answer['covers'] == []


def test_req14_row_4_a_replaced_specification_and_a_document_of_another_type_cover_nothing(briefed):
    ArtifactSupersession.objects.create(superseding=briefed['delta'], superseded=briefed['beta'], actor='tester')
    assert read(briefed['approved'])['covers'] == [entry(briefed['alpha'], 'Alpha')]
    ArtifactSupersession.objects.create(superseding=briefed['delta'], superseded=briefed['alpha'], actor='tester')
    refused_with(read(briefed['approved']), COVERS_NOTHING)


# Row 5

def test_req14_row_5_one_feature_that_is_not_planned(briefed):
    set_status(briefed['alpha'], 'In Progress')
    refused_with(read(briefed['approved']), 'This feature is not Planned: Alpha (In progress).')


def test_req14_row_5_two_features_that_are_not_planned(briefed):
    set_status(briefed['alpha'], 'In Progress')
    set_status(briefed['beta'], 'Delivered')
    answer = read(briefed['approved'])
    refused_with(answer, 'These features are not Planned: Alpha (In progress), Beta (Delivered).')
    # Not offered, and covers still holds the state and the status of each.
    assert answer['covers'] == [entry(briefed['alpha'], 'Alpha', 'in-progress', 'In Progress'),
                                entry(briefed['beta'], 'Beta', 'delivered', 'Delivered')]


# Row 6

def test_req14_row_6_one_feature_with_a_story(briefed):
    story(briefed['alpha'], 'proposed')
    refused_with(read(briefed['approved']), 'This feature already has stories: Alpha.')


def test_req14_row_6_two_features_with_stories(briefed):
    story(briefed['alpha'], 'proposed')
    story(briefed['beta'], 'proposed')
    refused_with(read(briefed['approved']), 'These features already have stories: Alpha, Beta.')


def test_req14_row_6_a_cancelled_story_is_left_aside(briefed):
    story(briefed['alpha'], 'cancelled')
    assert read(briefed['approved'])['offered'] is True


# Row 7 (Documents by Status REQ-16)

@pytest.mark.parametrize('status, shown', [('Draft', 'Draft'), ('WIP', 'WIP'), (None, 'no status')])
def test_req14_row_7_one_specification_that_is_not_ready(briefed, status, shown):
    set_status(briefed['beta'], status)
    refused_with(read(briefed['approved']), f'This specification is not ready to build: Beta ({shown}).')


def test_req14_row_7_two_specifications_that_are_not_ready(briefed):
    set_status(briefed['alpha'], 'Draft')
    set_status(briefed['beta'], None)
    refused_with(read(briefed['approved']),
                 'These specifications are not ready to build: Alpha (Draft), Beta (no status).')


@pytest.mark.parametrize('status, sentence', [('In Progress', 'This feature is not Planned: Beta (In progress).'),
                                              ('Delivered', 'This feature is not Planned: Beta (Delivered).')])
def test_req16_in_progress_and_delivered_are_named_by_row_5(briefed, status, sentence):
    set_status(briefed['beta'], status)
    refused_with(read(briefed['approved']), sentence)


def test_req14_a_brief_that_fails_two_rows_gives_the_earlier_sentence(briefed):
    set_status(briefed['alpha'], 'In Progress')
    set_status(briefed['beta'], 'Draft')
    refused_with(read(briefed['approved']), 'This feature is not Planned: Alpha (In progress).')
    ArtifactSupersession.objects.create(superseding=briefed['draft_two'], superseded=briefed['draft'],
                                        actor='tester')
    refused_with(read(briefed['draft']), REPLACED)


# Row 8

def test_req14_row_8_a_project_without_the_drafting_agent(briefed_without_agent):
    answer = read(briefed_without_agent['approved'])
    assert answer['offered'] is False
    assert DRAFTING in answer['missing'] and answer['missing'].endswith('You cannot start a build there.')


def test_req14_row_8_a_project_whose_gate_does_not_record(briefed, permissive_jira):  # noqa: F811
    project_config.set_mode(PROJECT, 'jira')
    answer = read(briefed['approved'])
    assert answer['offered'] is False and 'starting a build' in answer['missing']
    assert permissive_jira.received == []


def test_req14_row_8_a_reader_who_may_not_add_work_items(briefed):
    answer = read(briefed['approved'], person('may-not-add'))
    refused_with(answer, MAY_NOT_START)
    assert [c['key'] for c in answer['covers']] == [str(briefed['alpha'].id), str(briefed['beta'].id)]


def test_req14_row_8_rows_1_to_7_come_before_the_permission(briefed):
    refused_with(read(briefed['draft'], person('may-not-add')), NOT_APPROVED)


def test_req14_a_reader_who_may_add_work_items_and_cannot_be_assigned_one_is_offered_the_start(briefed):
    client = manager('not-assignable')
    Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.clear()
    assert read(briefed['approved'], client)['offered'] is True


def test_req14_start_of_leaves_out_the_readers_permission(briefed):
    assert feature_start.start_of(briefed['approved'].id)['offered'] is True
    assert feature_start.start_of(uuid.uuid4()) is None


@pytest.mark.parametrize('kind', ['unknown', 'specification', 'untyped'])
def test_req14_an_id_that_names_no_build_brief_is_404(briefed, kind):
    brief_id = {'unknown': uuid.uuid4(), 'specification': briefed['alpha'].id,
                'untyped': briefed['second'].id}[kind]
    assert manager('reader').get(url(brief_id)).status_code == 404


def test_req14_a_read_without_a_session_is_401_and_writes_nothing(briefed):
    before = state()
    assert Client().get(url(briefed['approved'].id)).status_code == 401
    read(briefed['approved'])
    assert state() == before


def _read_statements(client: Client, brief: Artifact) -> int:
    with CaptureQueriesContext(connection) as queries:
        assert client.get(url(brief.id)).status_code == 200
    return len(queries)


def test_req14_the_statements_of_the_read_do_not_grow_with_the_covered_features(briefed):
    """A brief of one covered feature and one of three read with the same
    number of statements, and so do 3 and 30 features in the project."""
    client = manager('counter')
    client.get('/api/me')
    second = typed('prds/sp/brief-second.md', feature_start.BRIEF_TYPE)
    one = _read_statements(client, second)
    assert _read_statements(client, briefed['approved']) == one
    _add_features(briefed['prd'], 3)
    small = _read_statements(client, briefed['approved'])
    _add_features(briefed['prd'], 27)
    assert _read_statements(client, briefed['approved']) == small


# The approval forms of the library's present briefs.

@pytest.mark.parametrize('header, approval', [
    ('| Field | Value |\n| --- | --- |\n| Approved by | Ann, December 30 |', 'Ann, December 30'),
    ('| Field | Value |\n| --- | --- |\n| Approved by | Not yet. Decision 4 first. |', None),
    ('| Field | Value |\n| --- | --- |\n| Approved by | `<human>` |', None),
    ('| Field | Value |\n| --- | --- |\n| Approved by |  |', None),
    ('| Field | Value |\n| --- | --- |\n| Approved by | — |\n'
     '| Document status | Approved — by the coordinator, January 1 |', 'Approved — by the coordinator, January 1'),
    ('| Field | Value |\n| --- | --- |\n| Status | Approved by Ann |', 'Approved by Ann'),
    ('**Status:** Approved by Ann', 'Approved by Ann'),
])
def test_req14_the_approval_forms(header, approval):
    assert build_brief.approval(_brief_text(header, '[a.md](a.md)').decode()) == approval


# ------------------------------------------------------- the start (REQ-15)

def test_req15_a_start_creates_the_task_with_its_four_properties(briefed, monkeypatch):
    origins = []
    original = store.create_work_item

    def spy(input, **kwargs):
        origins.append(kwargs.get('origin'))
        return original(input, **kwargs)

    monkeypatch.setattr(store, 'create_work_item', spy)
    response = start(manager('starter'), briefed['approved'])

    assert response.status_code == 201, response.content
    expected = str(feature_start.task_id(briefed['approved'].id))
    assert response.json() == {'task': expected}
    task = WorkItem.objects.get(id=expected)
    assert task.parent_id is None
    assert task.status == 'ready' and task.assignee_agent_id == DRAFTING
    assert task.description == feature_start.STORY_CONTRACT
    links = list(WorkItemArtifactLink.objects.filter(work_item_id=task.id).order_by('position')
                 .values_list('artifact_id', flat=True))
    assert links == [briefed['approved'].id]
    assert task.display_name == 'Write stories: A Build Brief'
    assert task.project == PROJECT and task.type == 'task'
    actors = set(WorkItemHistory.objects.filter(work_item_id=task.id).values_list('actor', flat=True))
    assert actors == {'starter'}
    # The history has no origin column: the origin is the one given to the write.
    assert origins == [write_gate.Origins.ADMIN_UI]


def test_req15_every_covered_specification_is_in_progress_as_core(briefed):
    set_status(briefed['beta'], 'Audited')
    response = start(manager('starter'), briefed['approved'])

    assert response.status_code == 201, response.content
    for feature in (briefed['alpha'], briefed['beta']):
        assert status_of(feature) == 'In Progress'
        change = last_change(feature)
        assert change.new_status == 'In Progress' and change.actor == 'platform:core'
    # Not covered: as it was.
    assert status_of(briefed['gamma']) == READY and status_of(briefed['delta']) == READY


def test_req15_the_order_of_the_keys_does_not_matter_and_their_case_neither(briefed):
    response = post(manager('starter'), briefed['approved'].id,
                    {'features': [str(briefed['beta'].id).upper(), str(briefed['alpha'].id)]})
    assert response.status_code == 201, response.content


def test_req15_the_title_is_the_first_heading_of_the_brief(briefed):
    second = typed('prds/sp/brief-second.md', feature_start.BRIEF_TYPE)
    response = start(manager('starter'), second)
    assert response.status_code == 201, response.content
    assert WorkItem.objects.get(id=response.json()['task']).display_name == 'Write stories: A Build Brief'
    assert response.json()['task'] == str(feature_start.task_id(second.id))


# The repeat

def test_req15_a_second_start_answers_200_with_the_same_id_and_writes_nothing(briefed):
    client = manager('starter')
    first = start(client, briefed['approved'])
    assert first.status_code == 201, first.content
    before = state()

    again = start(client, briefed['approved'], briefed['alpha'], briefed['beta'])
    assert again.status_code == 200 and again.json() == first.json()
    # An older list of features is a repeat too.
    older = start(client, briefed['approved'], briefed['alpha'])
    assert older.status_code == 200 and older.json() == first.json()
    assert state() == before


def test_req15_a_task_that_an_earlier_release_left_under_the_id_answers_200(briefed):
    task = story_task(briefed['approved'])
    before = state()
    response = start(manager('starter'), briefed['approved'], briefed['alpha'], briefed['beta'])
    assert response.status_code == 200 and response.json() == {'task': task}
    assert state() == before


def test_req15_a_deleted_task_gives_start_deleted(briefed):
    store.mark_work_item_deleted(story_task(briefed['approved']), actor='tester')
    before = state()
    response = start(manager('starter'), briefed['approved'], briefed['alpha'], briefed['beta'])
    _refused(response, 409, 'START_DELETED', START_DELETED)
    assert state() == before


def test_req15_a_task_that_a_person_made_by_hand_does_not_stop_the_start(briefed):
    by_hand = str(uuid.uuid4())
    store.create_work_item({'id': by_hand, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'displayName': 'Write stories: A Build Brief', 'assigneeAgentId': DRAFTING,
                            'description': feature_start.STORY_CONTRACT,
                            'artifactLinks': [str(briefed['approved'].id)]}, actor='tester')

    response = start(manager('starter'), briefed['approved'])
    assert response.status_code == 201, response.content
    assert response.json()['task'] == str(feature_start.task_id(briefed['approved'].id)) != by_hand
    assert status_of(briefed['alpha']) == 'In Progress' and status_of(briefed['beta']) == 'In Progress'
    assert WorkItem.objects.filter(id=by_hand).exists()


# Two briefs for one feature

def test_req15_two_approved_briefs_of_one_feature_one_after_the_other_give_one_task(briefed):
    second = typed('prds/sp/brief-second.md', feature_start.BRIEF_TYPE)
    client = manager('starter')
    assert start(client, second).status_code == 201
    before = state()
    response = start(client, briefed['approved'], briefed['alpha'], briefed['beta'])
    _refused(response, 409, 'NOT_OFFERED', 'This feature is not Planned: Alpha (In progress).')
    # Beta, which only the refused brief covers, keeps its status.
    assert status_of(briefed['beta']) == READY
    assert state() == before


# Refusals

def test_req15_a_feature_added_to_or_removed_from_the_brief_is_brief_changed(briefed):
    """The body holds the features that the page listed: one less than the
    brief covers now, as after an addition on main, or one more, as after a
    removal."""
    client = manager('starter')
    before = state()
    _refused(start(client, briefed['approved'], briefed['alpha']), 409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    _refused(start(client, briefed['approved'], briefed['alpha'], briefed['beta'], briefed['gamma']),
             409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    assert state() == before


def test_req15_a_specification_set_to_wip_between_the_read_and_the_press_is_not_offered(briefed):
    client = manager('starter')
    assert read(briefed['approved'], client)['offered'] is True
    set_status(briefed['beta'], 'WIP')
    before = state()
    response = start(client, briefed['approved'], briefed['alpha'], briefed['beta'])
    _refused(response, 409, 'NOT_OFFERED', 'This specification is not ready to build: Beta (WIP).')
    assert state() == before


def test_req15_not_offered_comes_before_brief_changed(briefed):
    set_status(briefed['alpha'], 'Draft')
    _refused(start(manager('starter'), briefed['approved'], briefed['gamma']), 409, 'NOT_OFFERED',
             'This specification is not ready to build: Alpha (Draft).')


def test_req15_a_brief_without_an_approval_is_not_offered(briefed):
    before = state()
    _refused(start(manager('starter'), briefed['draft'], briefed['gamma']), 409, 'NOT_OFFERED', NOT_APPROVED)
    assert state() == before


def test_req15_a_person_without_the_permission_is_refused_before_the_body(briefed):
    before = state()
    _refused(post(person('may-not-add'), briefed['approved'].id, raw='not json'), 403, 'MAY_NOT_REQUEST',
             MAY_NOT_START)
    _refused(start(person('may-not-add-two'), briefed['approved'], briefed['alpha'], briefed['beta']),
             403, 'MAY_NOT_REQUEST', MAY_NOT_START)
    assert state() == before


def _features(*keys) -> str:
    return json.dumps({'features': list(keys)})


KEY = str(uuid.uuid4())


@pytest.mark.parametrize('raw, message', [
    ('{', None),
    ('[]', 'The request body could not be read: body must be a JSON object.'),
    ('{}', "The request is missing the key 'features'."),
    (_features(), 'The key features must be a list of at least one feature key.'),
    (json.dumps({'features': KEY}), 'The key features must be a list of at least one feature key.'),
    (_features('not-a-uuid'), 'Each key of features must be a UUID.'),
    (_features(5), 'Each key of features must be a UUID.'),
    (_features(None), 'Each key of features must be a UUID.'),
    (_features(KEY, KEY), f'The key {KEY} stands twice in features.'),
    (_features(KEY, KEY.upper()), f'The key {KEY.upper()} stands twice in features.'),
    (json.dumps({'features': [KEY], 'brief': KEY}), "The request has unknown keys: ['brief']."),
])
def test_req15_a_body_in_another_form_is_invalid_request(briefed, raw, message):
    before = state()
    response = post(manager('starter'), briefed['approved'].id, raw=raw)
    _refused(response, 400, 'INVALID_REQUEST', message)
    if message is None:
        assert response.json()['message'].startswith('The request body could not be read: ')
    assert state() == before


def test_req15_the_body_comes_before_the_brief(briefed):
    _refused(post(manager('starter'), uuid.uuid4(), raw='{}'), 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('kind', ['unknown', 'specification'])
def test_req15_an_id_that_names_no_build_brief_is_404_as_the_read(briefed, kind):
    brief_id = str(uuid.uuid4()) if kind == 'unknown' else str(briefed['alpha'].id)
    client = manager('starter')
    before = state()
    response = post(client, brief_id, {'features': [str(briefed['alpha'].id)]})
    assert response.status_code == 404
    assert response.json() == client.get(url(brief_id)).json()
    assert state() == before


def test_req15_no_session_is_401_and_another_method_is_405(briefed):
    response = Client().post(url(briefed['approved'].id), data=_features(str(briefed['alpha'].id)),
                             content_type='application/json')
    assert response.status_code == 401
    client = manager('starter')
    response = client.delete(url(briefed['approved'].id), headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 405


def test_req15_the_start_of_a_feature_is_gone_and_answers_404(briefed):
    client = manager('starter')
    before = state()
    response = client.post(f'/api/features/{briefed["alpha"].id}/start',
                           data=json.dumps({'brief': str(briefed['approved'].id)}),
                           content_type='application/json', headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 404
    assert state() == before


def test_req15_an_error_after_the_task_was_created_rolls_back_the_task_and_each_status(briefed, monkeypatch):
    original = in_progress.set_in_progress
    calls = []

    def fails_second(specification_id):
        calls.append(specification_id)
        if len(calls) == 2:
            raise RuntimeError('stopped by the test')
        return original(specification_id)

    client = manager('starter')
    token = csrf(client)
    keys = [briefed['alpha'], briefed['beta']]
    monkeypatch.setattr(in_progress, 'set_in_progress', fails_second)
    before = state()

    with pytest.raises(RuntimeError, match='stopped by the test'):
        start(client, briefed['approved'], *keys, token=token)

    # In the order of the ids.
    assert calls == sorted([briefed['alpha'].id, briefed['beta'].id])
    assert state() == before
    assert not WorkItem.all_objects.filter(id=feature_start.task_id(briefed['approved'].id)).exists()


# ------------------------------------------------------- at the same moment

@pytest.fixture
def committed_briefed(committed_lib, pm_agents):  # noqa: F811
    return _make_start_library(committed_lib)


def test_req15_two_starts_of_one_brief_at_the_same_moment_create_one_task(committed_briefed, monkeypatch):
    """The first start holds the library's lock and its transaction in its
    first ``set_in_progress`` until PostgreSQL reports the second one
    waiting."""
    briefed = committed_briefed
    one, two = manager('starter-one'), manager('starter-two')
    tokens = csrf(one), csrf(two)
    keys = briefed['alpha'], briefed['beta']
    reached, go = held_in_progress(monkeypatch)
    try:
        first = in_thread(lambda: start(one, briefed['approved'], *keys, token=tokens[0]))
        assert reached.wait(WAIT_S)
        second = in_thread(lambda: start(two, briefed['approved'], *keys, token=tokens[1]))
        wait_for_a_blocked_backend()
        assert second[1] == {}
    finally:
        go.set()

    first_outcome, second_outcome = joined(*first), joined(*second)
    assert 'error' not in first_outcome and 'error' not in second_outcome, (first_outcome, second_outcome)
    first_answer, second_answer = first_outcome['result'], second_outcome['result']
    assert first_answer.status_code == 201, first_answer.content
    assert second_answer.status_code == 200, second_answer.content
    assert first_answer.json() == second_answer.json() == {
        'task': str(feature_start.task_id(briefed['approved'].id))}
    assert WorkItem.all_objects.filter(display_name__startswith=feature_start.TASK_PREFIX).count() == 1
    assert ArtifactStatusChange.objects.filter(artifact_id=briefed['alpha'].id, new_status='In Progress').count() == 1


def test_req15_two_briefs_of_one_feature_at_the_same_moment_give_one_task(committed_briefed, monkeypatch):
    briefed = committed_briefed
    second = typed('prds/sp/brief-second.md', feature_start.BRIEF_TYPE)
    one, two = manager('starter-one'), manager('starter-two')
    tokens = csrf(one), csrf(two)
    reached, go = held_in_progress(monkeypatch)
    try:
        first = in_thread(lambda: start(one, second, briefed['alpha'], token=tokens[0]))
        assert reached.wait(WAIT_S)
        other = in_thread(lambda: start(two, briefed['approved'], briefed['alpha'], briefed['beta'],
                                        token=tokens[1]))
        wait_for_a_blocked_backend()
        assert other[1] == {}
    finally:
        go.set()

    first_outcome, other_outcome = joined(*first), joined(*other)
    assert 'error' not in first_outcome and 'error' not in other_outcome, (first_outcome, other_outcome)
    assert first_outcome['result'].status_code == 201, first_outcome['result'].content
    _refused(other_outcome['result'], 409, 'NOT_OFFERED', 'This feature is not Planned: Alpha (In progress).')
    assert WorkItem.all_objects.filter(display_name__startswith=feature_start.TASK_PREFIX).count() == 1
    assert status_of(briefed['beta']) == READY


BRIEF = 'prds/pay/brief.md'


def _merge_and_brief(env) -> tuple[dict, Artifact, dict]:
    """The library of ``test_feature_requests``, an approved brief that covers
    Billing, Billing Ready for Audit, and a merge of Billing and Invoices
    drafted and ready for acceptance."""
    library = _make_library(env)
    import_into(env, PROJECT, {BRIEF: _brief_text(APPROVED_BY_ANN, '[billing.md](features/billing.md)')},
                folder=REQUESTS_FOLDER, name='brief')
    briefs = Artifact.objects.filter(file=f'git/{PROJECT}/{REQUESTS_FOLDER}/{BRIEF}')
    briefs.update(document_type_id=feature_start.BRIEF_TYPE)
    set_status(library['billing'], READY)
    draft = drafted(env, manager(), library)
    return library, briefs.get(), draft


def test_req15_a_start_then_an_acceptance_at_the_same_moment_exactly_one_succeeds(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    library, brief, draft = _merge_and_brief(committed_lib)
    starter = manager('starter')
    token = csrf(starter)
    reached, go = held_in_progress(monkeypatch)
    try:
        started = in_thread(lambda: start(starter, brief, library['billing'], token=token))
        assert reached.wait(WAIT_S)
        accepted = in_thread(lambda: reshape_accept.accept(draft['review'], the_manager()))
        wait_for_a_blocked_backend()
        assert accepted[1] == {}
    finally:
        go.set()

    started_outcome, accepted_outcome = joined(*started), joined(*accepted)
    assert 'error' not in started_outcome, started_outcome
    assert started_outcome['result'].status_code == 201, started_outcome['result'].content
    assert isinstance(accepted_outcome.get('error'), Refused), accepted_outcome
    assert status_of(library['billing']) == 'In Progress'
    assert WorkItem.objects.get(id=draft['review']).status != 'done'


def test_req15_an_acceptance_then_a_start_at_the_same_moment_exactly_one_succeeds(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    """The acceptance holds the library's lock and its open transaction in
    its announcement, after its commit, as in ``test_reshape_accept_commit``.
    Billing is then replaced, so the brief covers nothing."""
    library, brief, draft = _merge_and_brief(committed_lib)
    starter = manager('starter')
    token = csrf(starter)
    reached, go = threading.Event(), threading.Event()
    original = announce.announce_change

    def held(*args, **kwargs):
        if not reached.is_set():
            reached.set()
            assert go.wait(WAIT_S)
        return original(*args, **kwargs)

    monkeypatch.setattr(announce, 'announce_change', held)
    try:
        accepted = in_thread(lambda: reshape_accept.accept(draft['review'], the_manager()))
        assert reached.wait(WAIT_S)
        started = in_thread(lambda: start(starter, brief, library['billing'], token=token))
        wait_for_a_blocked_backend()
        assert started[1] == {}
    finally:
        go.set()

    accepted_outcome, started_outcome = joined(*accepted), joined(*started)
    assert 'error' not in accepted_outcome and 'error' not in started_outcome, (accepted_outcome, started_outcome)
    _refused(started_outcome['result'], 409, 'NOT_OFFERED', COVERS_NOTHING)
    assert not WorkItem.all_objects.filter(id=feature_start.task_id(brief.id)).exists()
    assert status_of(library['billing']) != 'In Progress'
    assert WorkItem.objects.get(id=draft['review']).status == 'done'


def test_req15_a_start_and_a_library_merge_of_the_brief_and_a_specification_at_the_same_moment(
        committed_briefed, monkeypatch):
    """The start holds the library's lock and its transaction while the
    merge of a changed brief and a changed covered specification waits for
    the lock; both end without a database error."""
    briefed = committed_briefed
    repo = gitrepo.Repo(PROJECT)
    repo.ensure_work_tree()
    for path, extra in (('prds/sp/brief-approved.md', b'\nA later line.\n'),
                        ('prds/sp/features/alpha.md', b'\nMore of Alpha.\n')):
        with open(os.path.join(repo.work_dir, FOLDER, path), 'wb') as fh:
            fh.write(START_FILES[path] + extra)
    starter, merger = manager('starter'), person('merger')
    tokens = csrf(starter), csrf(merger)
    reached, go = held_in_progress(monkeypatch)
    try:
        started = in_thread(lambda: start(starter, briefed['approved'], briefed['alpha'], briefed['beta'],
                                          token=tokens[0]))
        assert reached.wait(WAIT_S)
        merged = in_thread(lambda: merge(merger, {'repo': PROJECT}, token=tokens[1]))
        wait_for_a_blocked_backend()
        assert merged[1] == {}
    finally:
        go.set()

    started_outcome, merged_outcome = joined(*started), joined(*merged)
    assert 'error' not in started_outcome and 'error' not in merged_outcome, (started_outcome, merged_outcome)
    assert started_outcome['result'].status_code == 201, started_outcome['result'].content
    response = merged_outcome['result']
    assert response.status_code == 200, response.content
    assert response.json()['result'] == 'merged' and response.json()['coreNotified'] == 'yes'
    assert status_of(briefed['alpha']) == 'In Progress'
    assert Artifact.objects.get(id=briefed['alpha'].id).document_type_id == FEATURE_TYPE


# ---------------------------------------------------- Shared Library REQ-08

SHELF_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    + ''.join(f'| {name.title()} | Required | [{name}.md](features/{name}.md) |\n'
              for name in ('alpha', 'beta', 'gamma', 'delta', 'epsilon'))
)
SHELF_FILES = {
    'two/PRD.md': ('# Two projects\n\n' + SHELF_TABLE).encode(),
    **{f'two/features/{name}.md': f'# Feature Specification: {name.title()}\n'.encode()
       for name in ('alpha', 'beta', 'gamma', 'delta', 'epsilon')},
    'two/brief-other.md': _brief_text(APPROVED_BY_ANN, '[beta.md](features/beta.md) REQ-01',
                                      '[gamma.md](features/gamma.md) REQ-01'),
    'two/brief-both.md': _brief_text(APPROVED_BY_ANN, '[alpha.md](features/alpha.md) REQ-01',
                                     '[beta.md](features/beta.md) REQ-01'),
    'two/brief-missing-one.md': _brief_text(APPROVED_BY_ANN, '[beta.md](features/beta.md) REQ-01',
                                            '[delta.md](features/delta.md) REQ-01'),
    'two/brief-missing-two.md': _brief_text(APPROVED_BY_ANN, '[delta.md](features/delta.md) REQ-01',
                                            '[epsilon.md](features/epsilon.md) REQ-01'),
    'two/brief-three.md': _brief_text(APPROVED_BY_ANN, '[alpha.md](features/alpha.md) REQ-01',
                                      '[beta.md](features/beta.md) REQ-01', '[delta.md](features/delta.md) REQ-01'),
}


def _registry(settings, tmp_path, drafting: dict):
    """The registry with NAMED and OTHER, read again as at a restart, and the
    present one restored after the test. ``drafting`` says for each project
    whether it has the drafting agent."""
    path = tmp_path / 'projects-shared-start.json'
    path.write_text(json.dumps({'projects': [
        {'name': name, 'jiraProjectKey': key,
         'agents': ['backend-agent', DRAFTING] if drafting[name] else ['backend-agent']}
        for name, key in ((NAMED, 'AT'), (OTHER, 'BO'))]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


@pytest.fixture
def drafting_projects(settings, tmp_path):
    yield from _registry(settings, tmp_path, {NAMED: True, OTHER: True})


@pytest.fixture
def other_without_drafting(settings, tmp_path):
    yield from _registry(settings, tmp_path, {NAMED: True, OTHER: False})


def shelf(path: str, document_type: str, *, prd: Artifact | None = None, projects=(),
          status: str | None = None) -> Artifact:
    Artifact.objects.filter(file=f'git/{SHELF}/{FOLDER}/{path}').update(
        document_type_id=document_type, governing_prd=prd, projects=list(projects), status=status)
    return Artifact.objects.get(file=f'git/{SHELF}/{FOLDER}/{path}')


def _make_shelf(env) -> dict:
    """A PRD of OTHER and NAMED; Alpha of NAMED, Beta and Gamma of OTHER,
    Delta and Epsilon without a project (their project is missing), each
    Ready for Audit; five approved briefs."""
    import_into(env, SHELF, SHELF_FILES, folder=FOLDER)
    prd = shelf('two/PRD.md', PRD_TYPE, projects=[OTHER, NAMED])
    made = {'prd': prd}
    for name, projects in (('alpha', [NAMED]), ('beta', [OTHER]), ('gamma', [OTHER]), ('delta', []),
                           ('epsilon', [])):
        made[name] = shelf(f'two/features/{name}.md', FEATURE_TYPE, prd=prd, projects=projects, status=READY)
    for name in ('other', 'both', 'missing-one', 'missing-two', 'three'):
        made[f'brief_{name.replace("-", "_")}'] = shelf(f'two/brief-{name}.md', feature_start.BRIEF_TYPE)
    return made


@pytest.fixture
def shelved(lib, drafting_projects):  # noqa: F811
    return _make_shelf(lib)


@pytest.fixture
def shelved_without_drafting(lib, other_without_drafting):  # noqa: F811
    return _make_shelf(lib)


SEVERAL = ('This build brief covers specifications of the projects {}. '
           'Write one build brief for each project, and have each approved.')


def shelf_story(document: Artifact, project: str) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': project, 'type': 'story', 'displayName': 'a story',
                            'status': 'proposed',
                            'specificationLink': {'artifactId': str(document.id), 'requirementId': 'REQ-01'}},
                           actor='tester')
    return item_id


def test_shared_req08_a_brief_for_features_of_the_second_project_gives_its_task(shelved):
    brief = shelved['brief_other']
    assert read(brief) == {
        'offered': True, 'missing': None, 'approval': 'Ann, December 30',
        'covers': [entry(shelved['beta'], 'Beta'), entry(shelved['gamma'], 'Gamma')], 'task': None,
    }
    response = start(manager('starter'), brief)
    assert response.status_code == 201, response.content
    task = WorkItem.objects.get(id=response.json()['task'])
    # The project of the specifications; neither the library's name nor the
    # first registered project.
    assert task.project == OTHER
    assert task.display_name == 'Write stories: A Build Brief'
    assert status_of(shelved['beta']) == status_of(shelved['gamma']) == 'In Progress'


def test_shared_req08_a_brief_for_both_projects_is_not_offered_and_covers_both(shelved):
    brief = shelved['brief_both']
    answer = read(brief)
    refused_with(answer, SEVERAL.format(f'{NAMED}, {OTHER}'))
    assert answer['covers'] == [entry(shelved['alpha'], 'Alpha'), entry(shelved['beta'], 'Beta')]
    before = state()
    _refused(start(manager('starter'), brief, shelved['alpha'], shelved['beta']), 409, 'NOT_OFFERED',
             SEVERAL.format(f'{NAMED}, {OTHER}'))
    assert state() == before


def test_shared_req08_a_replaced_specification_does_not_count(shelved):
    brief = shelved['brief_both']
    ArtifactSupersession.objects.create(superseding=shelved['gamma'], superseded=shelved['alpha'],
                                        actor='tester')
    answer = read(brief)
    assert answer['offered'] is True, answer
    assert answer['covers'] == [entry(shelved['beta'], 'Beta')]
    response = start(manager('starter'), brief)
    assert response.status_code == 201, response.content
    assert WorkItem.objects.get(id=response.json()['task']).project == OTHER


def test_shared_req08_the_missing_project_of_one_covered_specification(shelved):
    brief = shelved['brief_missing_one']
    sentence = 'The project of this specification is missing: Delta. Choose its project there.'
    answer = read(brief)
    refused_with(answer, sentence)
    assert answer['covers'] == [entry(shelved['beta'], 'Beta'), entry(shelved['delta'], 'Delta')]
    before = state()
    _refused(start(manager('starter'), brief, shelved['beta'], shelved['delta']), 409, 'NOT_OFFERED', sentence)
    assert state() == before


def test_shared_req08_the_missing_project_of_two_covered_specifications(shelved):
    brief = shelved['brief_missing_two']
    sentence = ('The project of these specifications is missing: Delta, Epsilon. '
                'Choose the project of each there.')
    answer = read(brief)
    refused_with(answer, sentence)
    assert answer['covers'] == [entry(shelved['delta'], 'Delta'), entry(shelved['epsilon'], 'Epsilon')]
    _refused(start(manager('starter'), brief, shelved['delta'], shelved['epsilon']), 409, 'NOT_OFFERED',
             sentence)


def test_shared_req08_the_missing_project_is_checked_before_the_projects(shelved):
    # Alpha and Beta are of two projects, and the project of Delta is missing.
    answer = read(shelved['brief_three'])
    refused_with(answer, 'The project of this specification is missing: Delta. Choose its project there.')
    assert answer['covers'] == [entry(shelved['alpha'], 'Alpha'), entry(shelved['beta'], 'Beta'),
                                entry(shelved['delta'], 'Delta')]


def test_shared_req08_row_6_comes_before_a_new_check(shelved):
    shelf_story(shelved['alpha'], NAMED)
    refused_with(read(shelved['brief_both']), 'This feature already has stories: Alpha.')


def test_shared_req08_a_new_check_comes_before_row_7(shelved):
    set_status(shelved['beta'], 'Draft')
    refused_with(read(shelved['brief_both']), SEVERAL.format(f'{NAMED}, {OTHER}'))
    set_status(shelved['delta'], 'Draft')
    refused_with(read(shelved['brief_missing_one']),
                 'The project of this specification is missing: Delta. Choose its project there.')


def test_shared_req08_row_8_checks_the_project_of_the_specifications(shelved_without_drafting):
    refused_with(read(shelved_without_drafting['brief_other']),
                 f'The agent {DRAFTING} is not enabled in the project {OTHER}. You cannot start a build there.')


def test_shared_req08_a_project_that_changes_between_the_read_and_the_press(shelved):
    brief = shelved['brief_other']
    client = manager('starter')
    assert read(brief, client)['offered'] is True
    Artifact.objects.filter(id=shelved['gamma'].id).update(projects=[NAMED])
    before = state()
    _refused(start(client, brief, shelved['beta'], shelved['gamma']), 409, 'NOT_OFFERED',
             SEVERAL.format(f'{OTHER}, {NAMED}'))
    assert state() == before
    Artifact.objects.filter(id=shelved['beta'].id).update(projects=[NAMED])
    response = start(client, brief, shelved['beta'], shelved['gamma'])
    assert response.status_code == 201, response.content
    assert WorkItem.objects.get(id=response.json()['task']).project == NAMED


def test_shared_req08_a_project_missing_between_the_read_and_the_press(shelved):
    brief = shelved['brief_other']
    client = manager('starter')
    assert read(brief, client)['offered'] is True
    Artifact.objects.filter(id=shelved['gamma'].id).update(projects=[])
    _refused(start(client, brief, shelved['beta'], shelved['gamma']), 409, 'NOT_OFFERED',
             'The project of this specification is missing: Gamma. Choose its project there.')


def test_shared_req08_the_briefs_of_a_feature_of_the_second_project_and_of_one_without_a_project(shelved):
    assert briefs(shelved['beta']) == [brief_entry(shelved[name]) for name in (
        'brief_both', 'brief_missing_one', 'brief_other', 'brief_three')]
    assert briefs(shelved['delta']) == [brief_entry(shelved[name]) for name in (
        'brief_missing_one', 'brief_missing_two', 'brief_three')]

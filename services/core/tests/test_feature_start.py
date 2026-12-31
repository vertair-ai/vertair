"""
Reshape Features REQ-15: ``POST /api/features/<key>/start`` creates one
story-writing task for the feature's approved build brief and sets every
specification it covers to In Progress.

The set-up is the one of ``test_features_single`` (``briefed``): a PRD, four
Draft specifications, an approved brief that covers Alpha and Beta, a second
brief that is not a Build Brief, and two briefs without an approval that cover
Gamma. Agent execution is not started: the task is only created. The tests
with two requests at the same moment use real transactions
(``committed_lib``), one thread and so one connection for each request, and
a limit on every wait.
"""

from __future__ import annotations

import json
import os
import threading
import uuid

import pytest
from django.test import Client

from artifacts import in_progress
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactStatusChange
from library import announce, feature_start, gitrepo, reshape_accept
from library.prd_reviews import Refused
from tests.test_feature_requests import FOLDER as REQUESTS_FOLDER, _make_library
from tests.test_features_list import FOLDER, typed
from tests.test_features_single import (  # noqa: F401 - briefed is a fixture
    APPROVED_BY_ANN, START_FILES, _brief_text, _make_start_library, briefed, story_task,
)
from tests.test_library_app_support import committed_lib, csrf, lib, merge, person  # noqa: F401 - fixtures
from tests.test_library_decision_put import manager, pm_agents  # noqa: F401 - pm_agents is a fixture
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from tests.test_library_work_item_comment import WAIT_S, in_thread, wait_for_a_blocked_backend
from tests.test_reshape_accept_checks import drafted, the_manager
from tests.test_v82_audit_story_support import DRAFTING
from workitems import store, write_gate
from workitems.models import OutboxEvent, WorkItem, WorkItemArtifactLink, WorkItemHistory

NOT_APPROVED = 'The build brief is not approved yet.'
REPLACED = 'This feature was replaced.'
BRIEF_CHANGED = 'The build brief of this feature changed. Open the feature again and check it before you start.'
MAY_NOT_START = 'Starting a feature needs the permission workitems.add_workitem.'


# ------------------------------------------------------------------ helpers

def url(key) -> str:
    return f'/api/features/{key}/start'


def post(client: Client, key, body=None, *, raw: str | None = None, token: str | None = None):
    data = raw if raw is not None else json.dumps(body)
    return client.post(url(key), data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def start(client: Client, feature: Artifact, brief: Artifact, *, token: str | None = None):
    return post(client, feature.id, {'brief': str(brief.id)}, token=token)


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


# ------------------------------------------------------------- the task

def test_req15_a_start_creates_the_task_with_its_four_properties(briefed, monkeypatch):
    origins = []
    original = store.create_work_item

    def spy(input, **kwargs):
        origins.append(kwargs.get('origin'))
        return original(input, **kwargs)

    monkeypatch.setattr(store, 'create_work_item', spy)
    response = start(manager('starter'), briefed['alpha'], briefed['approved'])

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
    Artifact.objects.filter(id=briefed['beta'].id).update(status='Delivered')
    response = start(manager('starter'), briefed['alpha'], briefed['approved'])

    assert response.status_code == 201, response.content
    assert status_of(briefed['alpha']) == 'In Progress'
    change = last_change(briefed['alpha'])
    assert change.new_status == 'In Progress' and change.actor == 'platform:core'
    # A status that the function leaves alone stays, and does not stop the start.
    assert status_of(briefed['beta']) == 'Delivered'
    assert last_change(briefed['beta']) is None
    # Not covered: as it was.
    assert status_of(briefed['gamma']) == 'Draft' and status_of(briefed['delta']) == 'Draft'


def test_req15_the_title_is_the_first_heading_of_the_brief_that_starts(briefed):
    Artifact.objects.filter(id=briefed['approved'].id).update(document_type_id=None)
    second = typed('prds/sp/brief-second.md', feature_start.BRIEF_TYPE)
    response = start(manager('starter'), briefed['alpha'], second)
    assert response.status_code == 201, response.content
    task = WorkItem.objects.get(id=response.json()['task'])
    assert task.display_name == 'Write stories: A Build Brief'
    assert response.json()['task'] == str(feature_start.task_id(second.id))


# ----------------------------------------------------------- the repeat

def test_req15_a_second_start_answers_200_with_the_same_id_and_writes_nothing(briefed):
    client = manager('starter')
    first = start(client, briefed['alpha'], briefed['approved'])
    assert first.status_code == 201, first.content
    before = state()

    again = start(client, briefed['alpha'], briefed['approved'])
    assert again.status_code == 200, again.content
    assert again.json() == first.json()
    # Beta shares the brief: its start is the same start.
    other = start(client, briefed['beta'], briefed['approved'])
    assert other.status_code == 200 and other.json() == first.json()
    assert state() == before


def test_req15_a_second_start_of_a_closed_task_answers_200_and_writes_nothing(briefed):
    client = manager('starter')
    first = start(client, briefed['alpha'], briefed['approved'])
    WorkItem.objects.filter(id=first.json()['task']).update(status='done')
    before = state()

    again = start(client, briefed['alpha'], briefed['approved'])
    assert again.status_code == 200 and again.json() == first.json()
    assert state() == before


def test_req15_a_second_start_that_would_now_be_refused_answers_200(briefed):
    client = manager('starter')
    first = start(client, briefed['alpha'], briefed['approved'])
    # The brief loses its type: no brief covers Alpha now.
    Artifact.objects.filter(id=briefed['approved'].id).update(document_type_id=None)
    before = state()

    again = start(client, briefed['alpha'], briefed['approved'])
    assert again.status_code == 200 and again.json() == first.json()
    assert state() == before


def test_req15_a_deleted_task_gives_start_deleted(briefed):
    store.mark_work_item_deleted(story_task(briefed['approved']), actor='tester')
    before = state()

    response = start(manager('starter'), briefed['alpha'], briefed['approved'])
    _refused(response, 409, 'START_DELETED', (
        'The story-writing task for this brief was deleted, so this brief cannot start a feature again. '
        'Remove the feature from this brief and write a new build brief for it.'))
    assert state() == before


def test_req15_a_task_that_a_person_made_by_hand_does_not_stop_the_start(briefed):
    by_hand = str(uuid.uuid4())
    store.create_work_item({'id': by_hand, 'project': PROJECT, 'type': 'task', 'status': 'ready',
                            'displayName': 'Write stories: A Build Brief', 'assigneeAgentId': DRAFTING,
                            'description': feature_start.STORY_CONTRACT,
                            'artifactLinks': [str(briefed['approved'].id)]}, actor='tester')

    response = start(manager('starter'), briefed['alpha'], briefed['approved'])
    assert response.status_code == 201, response.content
    assert response.json()['task'] == str(feature_start.task_id(briefed['approved'].id))
    assert response.json()['task'] != by_hand
    assert status_of(briefed['alpha']) == 'In Progress' and status_of(briefed['beta']) == 'In Progress'
    assert WorkItem.objects.filter(id=by_hand).exists()


# ------------------------------------------------------------ refusals

def test_req15_another_brief_is_brief_changed(briefed):
    before = state()
    response = start(manager('starter'), briefed['alpha'], briefed['draft'])
    _refused(response, 409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    assert state() == before


def test_req15_a_covered_specification_that_the_lock_did_not_cover_is_brief_changed(briefed, monkeypatch):
    """The first read gives a ``covers`` without Beta, as if the brief
    changed between the two reads: Beta was not locked."""
    original = feature_start.start_of
    calls = []

    def first_without_beta(feature):
        content = original(feature)
        calls.append(1)
        if len(calls) == 1:
            content = {**content, 'covers': [e for e in content['covers'] if e['key'] != str(briefed['beta'].id)]}
        return content

    monkeypatch.setattr(feature_start, 'start_of', first_without_beta)
    before = state()
    response = start(manager('starter'), briefed['alpha'], briefed['approved'])
    _refused(response, 409, 'BRIEF_CHANGED', BRIEF_CHANGED)
    assert len(calls) == 2
    assert state() == before


def test_req15_a_brief_without_an_approval_is_not_offered(briefed):
    before = state()
    response = start(manager('starter'), briefed['gamma'], briefed['draft'])
    _refused(response, 409, 'NOT_OFFERED', NOT_APPROVED)
    assert state() == before


def test_req15_a_person_without_the_permission_is_refused_before_the_body(briefed):
    before = state()
    response = post(person('may-not-add'), briefed['alpha'].id, raw='not json')
    _refused(response, 403, 'MAY_NOT_REQUEST', MAY_NOT_START)
    response = start(person('may-not-add-two'), briefed['alpha'], briefed['approved'])
    _refused(response, 403, 'MAY_NOT_REQUEST', MAY_NOT_START)
    assert state() == before


@pytest.mark.parametrize('raw, message', [
    ('{', None),
    ('[]', 'The request body could not be read: body must be a JSON object.'),
    ('{}', "The request is missing the key 'brief'."),
    ('{"brief": "not-a-uuid"}', 'The key brief must be a UUID.'),
    ('{"brief": 5}', 'The key brief must be a UUID.'),
    ('{"brief": null}', 'The key brief must be a UUID.'),
    (json.dumps({'brief': str(uuid.uuid4()), 'extra': 1}), "The request has unknown keys: ['extra']."),
])
def test_req15_a_body_in_another_form_is_invalid_request(briefed, raw, message):
    before = state()
    response = post(manager('starter'), briefed['alpha'].id, raw=raw)
    _refused(response, 400, 'INVALID_REQUEST', message)
    if message is None:
        assert response.json()['message'].startswith('The request body could not be read: ')
    assert state() == before


def test_req15_the_body_comes_before_the_key(briefed):
    _refused(post(manager('starter'), uuid.uuid4(), raw='{}'), 400, 'INVALID_REQUEST')


@pytest.mark.parametrize('kind', ['unknown', 'not-a-feature'])
def test_req15_a_key_that_names_no_feature_is_404_as_the_read(briefed, kind):
    key = str(uuid.uuid4()) if kind == 'unknown' else str(briefed['approved'].id)
    client = manager('starter')
    before = state()
    response = post(client, key, {'brief': str(briefed['approved'].id)})
    assert response.status_code == 404
    read = client.get(f'/api/features/{key}')
    assert read.status_code == 404
    assert response.json() == read.json() == {'error': f'no feature {key!r}'}
    assert state() == before


def test_req15_get_is_405_and_no_session_is_401(briefed):
    assert manager('starter').get(url(briefed['alpha'].id)).status_code == 405
    response = Client().post(url(briefed['alpha'].id), data=json.dumps({'brief': str(briefed['approved'].id)}),
                             content_type='application/json')
    assert response.status_code == 401


def test_req15_an_error_after_the_task_was_created_rolls_back_the_task_and_each_status(briefed, monkeypatch):
    original = in_progress.set_in_progress
    calls = []

    def fails_second(specification_id):
        calls.append(specification_id)
        if len(calls) == 2:
            raise RuntimeError('stopped by the test')
        return original(specification_id)

    monkeypatch.setattr(in_progress, 'set_in_progress', fails_second)
    client = manager('starter')
    token = csrf(client)
    before = state()

    with pytest.raises(RuntimeError, match='stopped by the test'):
        start(client, briefed['alpha'], briefed['approved'], token=token)

    # In the order of the ids.
    assert calls == sorted([briefed['alpha'].id, briefed['beta'].id])
    assert state() == before
    assert not WorkItem.all_objects.filter(id=feature_start.task_id(briefed['approved'].id)).exists()


# ------------------------------------------------------- at the same moment

@pytest.fixture
def committed_briefed(committed_lib, pm_agents):  # noqa: F811
    return _make_start_library(committed_lib)


def test_req15_two_starts_at_the_same_moment_create_one_task(committed_briefed, monkeypatch):
    """The first start holds the library's lock and its transaction in its
    first ``set_in_progress`` until PostgreSQL reports the second one
    waiting."""
    briefed = committed_briefed
    one, two = manager('starter-one'), manager('starter-two')
    tokens = csrf(one), csrf(two)
    reached, go = held_in_progress(monkeypatch)
    try:
        first = in_thread(lambda: start(one, briefed['alpha'], briefed['approved'], token=tokens[0]))
        assert reached.wait(WAIT_S)
        second = in_thread(lambda: start(two, briefed['beta'], briefed['approved'], token=tokens[1]))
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


BRIEF = 'prds/pay/brief.md'


def _merge_and_brief(env) -> tuple[dict, Artifact, dict]:
    """The library of ``test_feature_requests``, an approved brief that covers
    Billing, and a merge of Billing and Invoices drafted and ready for
    acceptance."""
    library = _make_library(env)
    import_into(env, PROJECT, {BRIEF: _brief_text(APPROVED_BY_ANN, '[billing.md](features/billing.md)')},
                folder=REQUESTS_FOLDER, name='brief')
    briefs = Artifact.objects.filter(file=f'git/{PROJECT}/{REQUESTS_FOLDER}/{BRIEF}')
    briefs.update(document_type_id=feature_start.BRIEF_TYPE)
    draft = drafted(env, manager(), library)
    return library, briefs.get(), draft


def test_req15_a_start_then_an_acceptance_at_the_same_moment_exactly_one_succeeds(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    library, brief, draft = _merge_and_brief(committed_lib)
    starter = manager('starter')
    token = csrf(starter)
    reached, go = held_in_progress(monkeypatch)
    try:
        started = in_thread(lambda: start(starter, library['billing'], brief, token=token))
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
    its announcement, after its commit, as in ``test_reshape_accept_commit``."""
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
        started = in_thread(lambda: start(starter, library['billing'], brief, token=token))
        wait_for_a_blocked_backend()
        assert started[1] == {}
    finally:
        go.set()

    accepted_outcome, started_outcome = joined(*accepted), joined(*started)
    assert 'error' not in accepted_outcome and 'error' not in started_outcome, (accepted_outcome, started_outcome)
    _refused(started_outcome['result'], 409, 'NOT_OFFERED', REPLACED)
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
        started = in_thread(lambda: start(starter, briefed['alpha'], briefed['approved'], token=tokens[0]))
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

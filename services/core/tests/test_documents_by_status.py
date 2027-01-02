"""
Documents by Status REQ-06, REQ-07, REQ-08, Core's part of REQ-14 and the
"no write" of REQ-15: ``GET /api/documents/by-status`` through Core's real
HTTP routes and session, on a real library repository whose files are read
from ``main``.

Shared Library REQ-14, at the end of this file: two connected projects share
one library, whose name is its own (the brief's rule 6), with the registry
fixture of ``test_document_projects.py``.
"""

from __future__ import annotations

import subprocess
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactSupersession
from library import documents_by_status, features, gitrepo
from tests.test_document_projects import NAMED, OTHER, SHELF, projects  # noqa: F401 - projects is a fixture
from tests.test_features_list import FOLDER, record, shelf_typed, story, typed
from tests.test_library_app_support import bearer, csrf, issue, lib, person
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from workitems import store
from workitems.models import WorkItem, WorkItemApproval, WorkItemArtifactLink, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'projects']

URL = '/api/documents/by-status'
GROUPS = ['Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered', None]

TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Story gate | Required | [gate.md](features/gate.md) |\n'
    '| Batch merge | Optional | to be drafted |\n'
)


def body(client: Client | None = None) -> dict:
    response = (client or person(f'reader-{uuid.uuid4()}')).get(URL)
    assert response.status_code == 200, response.content
    return response.json()


def groups_of(answer: dict) -> dict:
    return {group['status']: [d['id'] for d in group['documents']] for group in answer['groups']}


def group_of(answer: dict, document: Artifact):
    found = [status for status, ids in groups_of(answer).items() if str(document.id) in ids]
    assert len(found) == 1, found
    return found[0]


def user(username: str):
    return get_user_model().objects.get(username=username)


def item(username: str | None = None, *, status: str = 'ready', type: str = 'task', name: str = 'an item') -> WorkItem:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': name,
                            'status': 'proposed'}, actor='tester')
    changes = {'status': status, 'type': type}
    if username is not None:
        changes['assignee_user'] = user(username)
    WorkItem.objects.filter(id=item_id).update(**changes)
    return WorkItem.objects.get(id=item_id)


def link_document(work_item: WorkItem, document: Artifact, position: int = 0) -> None:
    WorkItemArtifactLink.objects.create(work_item=work_item, artifact=document, position=position)


def approval(username: str, document: Artifact, **item_fields) -> WorkItem:
    asked = item(username, name='Approve it', **item_fields)
    WorkItemApproval.objects.create(work_item=asked, artifact=document, document_path=document.path, commit='c0',
                                    sha256='0' * 64, allows='a', does_not_allow='b', requested_by='manager')
    return asked


def review(username: str, document: Artifact, **item_fields) -> WorkItem:
    reviewing = item(username, name='Review it', **item_fields)
    drafting = item(None, name='Draft it')
    step = item(None, name='The step')
    WorkItemLink.objects.create(from_work_item=reviewing, to_work_item=drafting, link_type='reviews')
    WorkItemLink.objects.create(from_work_item=drafting, to_work_item=step, link_type='drafts')
    link_document(step, document)
    return reviewing


def decision(username: str, *documents: Artifact, **item_fields) -> WorkItem:
    deciding = item(username, name='Decide it', **item_fields)
    record_task = item(None, name='Record it')
    WorkItemLink.objects.create(from_work_item=record_task, to_work_item=deciding, link_type=store.RECORDS_LINK_TYPE)
    for position, document in enumerate(documents):
        link_document(deciding, document, position)
    return deciding


@pytest.fixture
def library(lib):
    """One specification in each of the seven groups, and three plain
    documents for the first group."""
    import_into(lib, PROJECT, {
        'prds/ui/PRD.md': ('# Vertair \u2014 Work in the UI\n\n' + TABLE).encode(),
        'prds/ui/features/gate.md': b'# Feature Specification: Story gate\n',
        'prds/ui/features/draft.md': b'# Feature Specification: Drafted\n',
        'prds/ui/features/wip.md': b'# Feature Specification: Half done\n',
        'prds/ui/features/ready.md': b'# Feature Specification: Ready one\n',
        'prds/ui/features/audited.md': b'# Feature Specification: Audited one\n',
        'prds/ui/features/done.md': b'# Feature Specification: Finished\n',
        'prds/ui/features/none.md': b'No heading.\n',
        'prds/ui/features/old.md': b'# Feature Specification: Old\n',
        'notes/brief.md': b'# A brief\n',
        'notes/review.md': b'# A draft under review\n',
        'notes/question.md': b'Nothing but text.\n',
    }, folder=FOLDER)
    ui = typed('prds/ui/PRD.md', PRD_TYPE, status='Audited')
    docs = {'ui': ui}
    for key, path, status in [('gate', 'gate.md', 'Audited'), ('draft', 'draft.md', 'Draft'),
                              ('wip', 'wip.md', 'WIP'), ('ready', 'ready.md', 'Ready for Audit'),
                              ('audited', 'audited.md', 'Audited'), ('done', 'done.md', 'Draft'),
                              ('none', 'none.md', None), ('old', 'old.md', 'WIP')]:
        # Without a status and stories, "none" has no state, so it has no PRD:
        # a feature without a state would keep the PRD at its own status.
        docs[key] = typed(f'prds/ui/features/{path}', FEATURE_TYPE, prd=None if key == 'none' else ui,
                          status=status)
    story(docs['gate'], 'ready')  # In Progress
    story(docs['done'], 'done')  # Delivered
    ArtifactSupersession.objects.create(superseding=docs['wip'], superseded=docs['old'], actor='tester')
    for key in ('brief', 'review', 'question'):
        docs[key] = record(f'notes/{key}.md')
    return docs


# ----------------------------------------------------------------- REQ-06

def test_req06_the_body_has_the_contract_and_seven_groups_in_order(library):
    answer = body()
    assert set(answer) == {'attention', 'groups', 'failures'}
    assert answer['attention'] == [] and answer['failures'] == []
    assert [group['status'] for group in answer['groups']] == GROUPS
    found = groups_of(answer)
    assert found == {
        'Draft': [str(library['draft'].id)],
        'WIP': [str(library['wip'].id)],
        'Ready for Audit': [str(library['ready'].id)],
        'Audited': [str(library['audited'].id)],
        # The PRD: one feature In Progress, one Delivered, one planned row.
        'In Progress': [str(library['gate'].id), str(library['ui'].id)],  # "Story gate", "Work in the UI"
        'Delivered': [str(library['done'].id)],
        None: [str(library['none'].id)],
    }
    draft = answer['groups'][0]['documents'][0]
    assert draft == {'id': str(library['draft'].id), 'ref': f'git/{PROJECT}/{FOLDER}/prds/ui/features/draft.md',
                     'title': 'Drafted', 'type': FEATURE_TYPE, 'prdTitle': 'Work in the UI'}
    prd = next(d for d in answer['groups'][4]['documents'] if d['id'] == str(library['ui'].id))
    assert prd['prdTitle'] is None and prd['type'] == PRD_TYPE and prd['title'] == 'Work in the UI'
    # The file name in words for a specification without a heading, and
    # no PRD title for a specification without a PRD.
    lone = answer['groups'][6]['documents'][0]
    assert lone['title'] == 'None' and lone['prdTitle'] is None


def test_req06_a_replaced_specification_is_not_listed(library):
    ids = [i for ids in groups_of(body()).values() for i in ids]
    assert str(library['old'].id) not in ids
    assert len(ids) == len(set(ids))


def test_req06_access(library):
    assert Client().get(URL).status_code == 401
    assert person('nobody', permitted=False).get(URL).status_code == 403
    assert Client().get(URL, headers=bearer(issue().token)).status_code == 403
    alice = person('alice')
    assert alice.post(URL, headers={'X-CSRFToken': csrf(alice)}).status_code == 405
    # The catch-all of the documents still answers for a document.
    assert alice.get(f'/api/documents/{library["draft"].id}').status_code == 200


def test_req06_the_statements_do_not_grow_with_the_specifications(lib):
    files = {f'many/features/f{n}.md': f'# Feature Specification: F{n}\n'.encode() for n in range(30)}
    files['many/PRD.md'] = ('# A PRD\n\n' + TABLE).encode()
    import_into(lib, PROJECT, files, folder=FOLDER)
    prd = typed('many/PRD.md', PRD_TYPE)
    client = person('counter')

    def typed_up_to(count: int) -> int:
        for n in range(count):
            spec = typed(f'many/features/f{n}.md', FEATURE_TYPE, prd=prd, status='Draft')
            if not WorkItem.objects.filter(specification_link__artifact_id=spec.id).exists():
                story(spec, 'ready')
        assert client.get(URL).status_code == 200  # the session's first read
        with CaptureQueriesContext(connection) as queries:
            answer = client.get(URL)
        assert answer.status_code == 200
        assert len(groups_of(answer.json())['In Progress']) == count + 1  # and the PRD
        return len(queries)

    assert typed_up_to(3) == typed_up_to(30)


def test_req06_git_runs_once_for_the_repository_without_attention(library, monkeypatch):
    runs = []
    real = gitrepo.Repo.git

    def counted(self, *args, **kwargs):
        runs.append((self.name, args[:1]))
        return real(self, *args, **kwargs)

    monkeypatch.setattr(gitrepo.Repo, 'git', counted)
    body()
    assert [run for run in runs if run[1] == ('cat-file',)] == [(PROJECT, ('cat-file',))]


def test_req06_the_answer_of_api_features_does_not_change(library):
    client = person('features-reader')
    answer = client.get('/api/features', {'project': PROJECT}).json()
    assert set(answer) == {'projects', 'project', 'prds', 'features', 'unreadable', 'storiesWithoutFeature'}
    assert all(set(f) == {'key', 'name', 'document', 'prd', 'state', 'stories', 'needsAttention', 'shippedIn',
                          'replaced'} for f in answer['features'])


# ----------------------------------------------------------------- REQ-07

@pytest.fixture
def prds(lib):
    import_into(lib, PROJECT, {
        'a/PRD.md': ('# A\n\n' + TABLE).encode(),
        'a/features/gate.md': b'# Feature Specification: Gate\n',
        'a/features/other.md': b'# Feature Specification: Other\n',
        'b/PRD.md': b'# B\n\nNo table.\n',
        'b/features/one.md': b'# Feature Specification: One\n',
        'c/PRD.md': b'# C\n',
    }, folder=FOLDER)
    return lib


@pytest.mark.parametrize('stories, status, group', [
    (['proposed'], 'Audited', 'Audited'),
    (['ready'], None, 'In Progress'),
    (['done', 'done'], 'Draft', 'Delivered'),
    (['cancelled'], 'WIP', 'WIP'),
    (['proposed'], 'In Progress', 'In Progress'),
])
def test_req07_a_feature_specification(prds, stories, status, group):
    spec = typed('a/features/gate.md', FEATURE_TYPE, status=status)
    for baseline in stories:
        story(spec, baseline)
    assert group_of(body(), spec) == group


def test_req07_a_prd_without_features_has_its_own_status(prds):
    prd = typed('c/PRD.md', PRD_TYPE, status='WIP')
    assert group_of(body(), prd) == 'WIP'


def test_req07_a_prd_with_a_delivered_feature_and_a_planned_row_is_in_progress(prds):
    prd = typed('a/PRD.md', PRD_TYPE, status='Audited')
    spec = typed('a/features/gate.md', FEATURE_TYPE, prd=prd)
    story(spec, 'done')
    assert group_of(body(), prd) == 'In Progress'


def test_req07_a_prd_with_a_delivered_feature_and_one_without_a_state_has_its_own_status(prds):
    prd = typed('a/PRD.md', PRD_TYPE, status='Ready for Audit')
    story(typed('a/features/gate.md', FEATURE_TYPE, prd=prd), 'done')
    typed('a/features/other.md', FEATURE_TYPE, prd=prd)  # no stories, no status: no state
    assert group_of(body(), prd) == 'Ready for Audit'


def test_req07_a_prd_with_a_feature_in_progress_in_another_repository(prds):
    prd = typed('a/PRD.md', PRD_TYPE, status='Audited')
    typed('a/features/gate.md', FEATURE_TYPE, prd=prd, status='Audited')
    outside = typed('b/features/one.md', FEATURE_TYPE, prd=prd)
    # Moved outside every project's repository; its state still counts.
    Artifact.objects.filter(id=outside.id).update(file='git/elsewhere/one.md')
    story(outside, 'ready')
    answer = body()
    assert group_of(answer, prd) == 'In Progress'
    assert group_of(answer, outside) == 'In Progress'


def test_req07_a_prd_without_a_capability_table_has_its_own_status(prds):
    prd = typed('b/PRD.md', PRD_TYPE, status='Audited')
    spec = typed('b/features/one.md', FEATURE_TYPE, prd=prd)
    story(spec, 'done')
    assert group_of(body(), prd) == 'Audited'


def test_req07_a_delivered_prd_with_planned_features_keeps_its_status(prds):
    prd = typed('a/PRD.md', PRD_TYPE, status='Delivered')
    typed('a/features/gate.md', FEATURE_TYPE, prd=prd, status='Audited')
    assert group_of(body(), prd) == 'Delivered'


def test_req07_a_replaced_feature_does_not_count(prds):
    prd = typed('a/PRD.md', PRD_TYPE, status='Audited')
    spec = typed('a/features/gate.md', FEATURE_TYPE, prd=prd)
    story(spec, 'ready')
    other = typed('b/features/one.md', FEATURE_TYPE)
    ArtifactSupersession.objects.create(superseding=other, superseded=spec, actor='tester')
    # The planned row "Batch merge" stays: Planned, so the PRD keeps its status.
    assert group_of(body(), prd) == 'Audited'


def test_req07_the_group_and_the_features_view_agree(prds):
    prd = typed('a/PRD.md', PRD_TYPE)
    spec = typed('a/features/gate.md', FEATURE_TYPE, prd=prd)
    story(spec, 'ready')
    story(spec, 'done')
    view = {f['key']: f for f in person('viewer').get('/api/features', {'project': PROJECT}).json()['features']}
    assert view[str(spec.id)]['state'] == 'in-progress'
    assert group_of(body(), spec) == 'In Progress'


# ----------------------------------------------------------------- REQ-08

def test_req08_three_documents_for_the_person_and_none_for_another(library):
    alice = person('alice')
    approval('alice', library['brief'])
    review('alice', library['review'])
    decision('alice', library['question'])
    answer = body(alice)
    assert [entry['document']['title'] for entry in answer['attention']] == [
        'A brief', 'A draft under review', 'question.md']
    assert [[i['kind'] for i in entry['items']] for entry in answer['attention']] == [
        ['approval'], ['review'], ['decision']]
    brief = answer['attention'][0]['document']
    assert brief == {'id': str(library['brief'].id), 'ref': f'git/{PROJECT}/{FOLDER}/notes/brief.md',
                     'title': 'A brief', 'type': brief['type']}
    assert body(person('bob'))['attention'] == []


def test_req08_one_entry_with_all_its_items_in_order(library):
    alice = person('alice')
    second = decision('alice', library['brief'])
    first = decision('alice', library['brief'])
    WorkItem.objects.filter(id=first.id).update(created_at=second.created_at.replace(year=2020))
    asked = approval('alice', library['brief'])
    entry, = body(alice)['attention']
    assert [(i['kind'], i['id']) for i in entry['items']] == [
        ('approval', str(asked.id)), ('decision', str(first.id)), ('decision', str(second.id))]


def test_req08_a_specification_stays_in_its_status_group(library):
    alice = person('alice')
    approval('alice', library['draft'])
    answer = body(alice)
    assert answer['attention'][0]['document']['id'] == str(library['draft'].id)
    assert group_of(answer, library['draft']) == 'Draft'


def test_req08_a_document_leaves_when_its_item_is_closed(library):
    alice = person('alice')
    asked = approval('alice', library['brief'])
    reviewing = review('alice', library['review'])
    deciding = decision('alice', library['question'])
    assert len(body(alice)['attention']) == 3
    WorkItemApproval.objects.filter(work_item_id=asked.id).update(
        outcome='approved', answered_by='alice', answered_at=timezone.now())
    WorkItem.objects.filter(id=reviewing.id).update(status='done')
    WorkItem.objects.filter(id=deciding.id).update(status='done')
    assert body(alice)['attention'] == []


def record_tasks_of(deciding: WorkItem) -> list:
    return list(WorkItemLink.objects.filter(to_work_item=deciding, link_type=store.RECORDS_LINK_TYPE)
                .values_list('from_work_item_id', flat=True))


def test_status_req07_a_document_of_a_decision_that_went_back_is_absent_and_returns_with_the_new_one(library):
    alice = person('alice')
    deciding = decision('alice', library['question'], status='needs-clarification')
    # The record task of ``decision`` is at ``ready``: the answer was taken.
    assert body(alice)['attention'] == []

    again = decision('alice', library['question'])

    entry, = body(alice)['attention']
    assert entry['document']['id'] == str(library['question'].id)
    assert [(i['kind'], i['id']) for i in entry['items']] == [('decision', str(again.id))]
    assert str(deciding.id) not in {i['id'] for i in entry['items']}


def test_status_req07_a_decision_set_to_needs_clarification_by_hand_keeps_its_document(library):
    alice = person('alice')
    deciding = decision('alice', library['question'], status='needs-clarification')
    WorkItem.objects.filter(id__in=record_tasks_of(deciding)).update(status='proposed')
    entry, = body(alice)['attention']
    assert [(i['kind'], i['id']) for i in entry['items']] == [('decision', str(deciding.id))]


def test_req08_an_approval_closed_by_a_status_change_leaves(library):
    alice = person('alice')
    approval('alice', library['brief'], status='cancelled')
    assert body(alice)['attention'] == []


def test_req08_a_story_that_links_a_document_adds_nothing(library):
    alice = person('alice')
    linked = item('alice', type='story')
    link_document(linked, library['brief'])
    assert body(alice)['attention'] == []


# ----------------------------------------------------------------- REQ-14

def _fails(monkeypatch, module, name):
    def broken(*args, **kwargs):
        raise RuntimeError('broken')
    monkeypatch.setattr(module, name, broken)


@pytest.mark.parametrize('part', ['_approval_items', '_review_items', '_decision_items'])
def test_req14_a_failed_part_of_the_first_group(library, monkeypatch, part):
    _fails(monkeypatch, documents_by_status, part)
    answer = body()
    assert answer['attention'] is None
    assert answer['failures'] == [{'part': 'attention', 'project': None,
                                   'reason': documents_by_status.ATTENTION_REASON}]
    assert groups_of(answer)['Draft'] == [str(library['draft'].id)]


def test_req14_one_of_two_projects_fails(library, lib, monkeypatch):
    monkeypatch.setattr(features, 'library_projects', lambda: ['broken', PROJECT])
    real = features._features_of

    def features_of(project):
        if project == 'broken':
            raise RuntimeError('no repository')
        return real(project)

    monkeypatch.setattr(features, '_features_of', features_of)
    answer = body()
    assert answer['failures'] == [{'part': 'specifications', 'project': 'broken',
                                   'reason': documents_by_status.PROJECT_REASON}]
    assert groups_of(answer)['Draft'] == [str(library['draft'].id)]


OUTSIDE_FAILURE = {'part': 'specifications', 'project': None, 'reason': documents_by_status.OUTSIDE_REASON}
ONE_ROW = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Story gate | Required | [gate.md](features/gate.md) |\n'
)


@pytest.fixture
def delivered(lib):
    """Two PRDs whose one planned row is a Delivered feature in the project:
    "mixed" has an unfinished feature outside the projects' repositories
    too, "plain" has none."""
    import_into(lib, PROJECT, {
        'mixed/PRD.md': ('# Mixed\n\n' + ONE_ROW).encode(),
        'mixed/features/gate.md': b'# Feature Specification: Mixed gate\n',
        'mixed/features/away.md': b'# Feature Specification: Away\n',
        'mixed/features/new.md': b'# Feature Specification: New\n',
        'plain/PRD.md': ('# Plain\n\n' + ONE_ROW).encode(),
        'plain/features/gate.md': b'# Feature Specification: Plain gate\n',
    }, folder=FOLDER)
    docs = {}
    for key in ('mixed', 'plain'):
        docs[key] = typed(f'{key}/PRD.md', PRD_TYPE, status='Audited')
        docs[f'{key}-gate'] = typed(f'{key}/features/gate.md', FEATURE_TYPE, prd=docs[key])
        story(docs[f'{key}-gate'], 'done')
    away = typed('mixed/features/away.md', FEATURE_TYPE, prd=docs['mixed'], status='Draft')  # Planned
    Artifact.objects.filter(id=away.id).update(file='git/elsewhere/away.md')
    docs['away'] = Artifact.objects.get(id=away.id)
    docs['new'] = typed('mixed/features/new.md', FEATURE_TYPE)
    return docs


def _outside_fails(monkeypatch):
    def broken(prefixes):
        raise documents_by_status._GitFailed(['elsewhere'])
    monkeypatch.setattr(documents_by_status, '_outside', broken)


def _counted_unknown(monkeypatch) -> list:
    """The number of statements of each call of ``_unknown_features``."""
    counts = []
    real = documents_by_status._unknown_features

    def counted(*args, **kwargs):
        with CaptureQueriesContext(connection) as queries:
            found = real(*args, **kwargs)
        counts.append(len(queries))
        return found

    monkeypatch.setattr(documents_by_status, '_unknown_features', counted)
    return counts


def test_req07_a_prd_whose_features_are_all_delivered_is_delivered_whatever_its_own_status(delivered):
    answer = body()
    assert answer['failures'] == []
    assert group_of(answer, delivered['plain']) == 'Delivered'  # its own status is Audited
    assert group_of(answer, delivered['mixed']) == 'In Progress'  # one feature is still Planned


def test_req07_a_feature_of_a_project_that_cannot_be_read_has_no_state(delivered, monkeypatch):
    Artifact.objects.filter(id=delivered['away'].id).update(file='git/broken/away.md')
    monkeypatch.setattr(features, 'library_projects', lambda: ['broken', PROJECT])
    # The project's library is the repository "broken" (Shared Library REQ-01 gives it, not the name).
    real_repository = documents_by_status.project_repository
    monkeypatch.setattr(documents_by_status, 'project_repository',
                        lambda project: gitrepo.Repo('broken') if project == 'broken' else real_repository(project))
    real = features._features_of

    def features_of(project):
        if project == 'broken':
            raise RuntimeError('no repository')
        return real(project)

    monkeypatch.setattr(features, '_features_of', features_of)
    answer = body()
    assert [failure['project'] for failure in answer['failures']] == ['broken']
    assert group_of(answer, delivered['mixed']) == 'Audited'
    assert group_of(answer, delivered['plain']) == 'Delivered'


def test_req14_a_prd_with_a_feature_outside_keeps_its_status_when_the_outside_fails(delivered, monkeypatch):
    _outside_fails(monkeypatch)
    counts = _counted_unknown(monkeypatch)
    answer = body()
    assert answer['failures'] == [OUTSIDE_FAILURE]
    # Its feature outside has no state, so rows 2 and 3 do not apply.
    assert group_of(answer, delivered['mixed']) == 'Audited'
    assert group_of(answer, delivered['mixed-gate']) == 'Delivered'
    assert counts == [1]


def test_req14_a_prd_without_a_feature_outside_keeps_its_group_when_the_outside_fails(delivered, monkeypatch):
    _outside_fails(monkeypatch)
    answer = body()
    assert answer['failures'] == [OUTSIDE_FAILURE]
    assert group_of(answer, delivered['plain']) == 'Delivered'


def test_req14_a_replaced_specification_outside_does_not_count_when_the_outside_fails(delivered, monkeypatch):
    ArtifactSupersession.objects.create(superseding=delivered['new'], superseded=delivered['away'], actor='tester')
    _outside_fails(monkeypatch)
    answer = body()
    assert answer['failures'] == [OUTSIDE_FAILURE]
    assert group_of(answer, delivered['mixed']) == 'Delivered'


def test_req14_the_answer_comes_when_the_features_of_the_failed_part_cannot_be_read(delivered, monkeypatch):
    _outside_fails(monkeypatch)
    _fails(monkeypatch, documents_by_status, '_unknown_features')
    answer = body()
    assert answer['failures'] == [OUTSIDE_FAILURE]
    # No PRD can be known to have all its features.
    assert group_of(answer, delivered['mixed']) == 'Audited'
    assert group_of(answer, delivered['plain']) == 'Audited'
    assert group_of(answer, delivered['plain-gate']) == 'Delivered'


def test_req14_without_a_failure_the_statements_stay_as_they_were(delivered, monkeypatch):
    client = person('counter')
    assert client.get(URL).status_code == 200  # the session's first read

    def statements() -> int:
        with CaptureQueriesContext(connection) as queries:
            answer = client.get(URL)
        assert answer.status_code == 200 and answer.json()['failures'] == []
        return len(queries)

    counts = _counted_unknown(monkeypatch)
    now = statements()
    assert counts == [0]
    # As before the outside part could fail: no read of unknown features.
    monkeypatch.setattr(documents_by_status, '_unknown_features', lambda *args, **kwargs: set())
    assert statements() == now
    assert group_of(body(), delivered['plain']) == 'Delivered'


def test_req14_a_failed_run_of_git_is_a_failure_of_the_project(library, monkeypatch):
    real = gitrepo.Repo.git

    def failing(self, *args, **kwargs):
        if args[:1] == ('cat-file',):
            return subprocess.CompletedProcess(args, 128, b'', b'fatal: broken')
        return real(self, *args, **kwargs)

    monkeypatch.setattr(gitrepo.Repo, 'git', failing)
    answer = body()
    assert answer['failures'] == [{'part': 'specifications', 'project': PROJECT,
                                   'reason': documents_by_status.PROJECT_REASON}]
    assert all(group['documents'] == [] for group in answer['groups'])


def test_req14_a_file_missing_from_main_keeps_its_row(library):
    Artifact.objects.filter(id=library['draft'].id).update(file=f'git/{PROJECT}/{FOLDER}/prds/ui/features/gone.md')
    answer = body()
    assert answer['failures'] == []
    draft = answer['groups'][0]['documents'][0]
    assert draft['id'] == str(library['draft'].id) and draft['title'] == 'Gone'


def test_read_main_checked_tells_a_missing_file_from_a_failed_git(library, monkeypatch):
    repo = gitrepo.Repo(PROJECT)
    assert features.read_main_checked(repo, [f'{FOLDER}/nothing.md']) == ({f'{FOLDER}/nothing.md': None}, True)
    monkeypatch.setattr(gitrepo.Repo, 'git',
                        lambda self, *a, **k: subprocess.CompletedProcess(a, 128, b'', b'fatal'))
    assert features.read_main_checked(repo, [f'{FOLDER}/nothing.md']) == ({f'{FOLDER}/nothing.md': None}, False)


# ----------------------------------------------------------------- REQ-15

def test_req15_the_read_writes_nothing(library):
    alice = person('alice')
    approval('alice', library['brief'])
    before = (Artifact.objects.count(), WorkItem.all_objects.count(), WorkItemHistory.objects.count(),
              list(Artifact.objects.order_by('id').values_list('id', 'status')))
    with CaptureQueriesContext(connection) as queries:
        body(alice)
    writes = [q['sql'] for q in queries.captured_queries
              if q['sql'].lstrip().upper().startswith(('INSERT', 'UPDATE', 'DELETE'))
              and 'django_session' not in q['sql']]
    assert writes == []
    assert before == (Artifact.objects.count(), WorkItem.all_objects.count(), WorkItemHistory.objects.count(),
                      list(Artifact.objects.order_by('id').values_list('id', 'status')))


# ---------------------------------------------------- Shared Library REQ-14

SHELF_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Alpha | Required | [alpha.md](features/alpha.md) |\n'
    '| Beta | Required | [beta.md](features/beta.md) |\n'
    '| Loose | Required | [loose.md](features/loose.md) |\n'
    '| Gamma | Optional | to be drafted |\n'
)
OTHER_TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Omega | Required | [omega.md](features/omega.md) |\n'
    '| Psi | Optional | to be drafted |\n'
)


@pytest.fixture
def shelf(lib, projects):  # noqa: F811
    """The one library SHELF, which no project is named after, and the two
    connected projects NAMED and OTHER. A PRD of both, with a planned row,
    a specification of each project and one without a project; a PRD of
    OTHER alone, with a planned row and one specification."""
    import_into(lib, SHELF, {
        'both/PRD.md': ('# Both\n\n' + SHELF_TABLE).encode(),
        'both/features/alpha.md': b'# Feature Specification: Alpha\n',
        'both/features/beta.md': b'# Feature Specification: Beta\n',
        'both/features/loose.md': b'# Feature Specification: Loose\n',
        'other/PRD.md': ('# Other only\n\n' + OTHER_TABLE).encode(),
        'other/features/omega.md': b'# Feature Specification: Omega\n',
    }, folder=FOLDER)
    both = shelf_typed('both/PRD.md', PRD_TYPE, projects=[NAMED, OTHER])
    other = shelf_typed('other/PRD.md', PRD_TYPE, projects=[OTHER])
    docs = {
        'both': both, 'other': other,
        'alpha': shelf_typed('both/features/alpha.md', FEATURE_TYPE, prd=both, projects=[NAMED]),
        'beta': shelf_typed('both/features/beta.md', FEATURE_TYPE, prd=both, projects=[OTHER]),
        'loose': shelf_typed('both/features/loose.md', FEATURE_TYPE, prd=both),
        'omega': shelf_typed('other/features/omega.md', FEATURE_TYPE, prd=other),
    }
    statuses = {'both': 'Audited', 'other': 'Audited', 'alpha': 'Draft', 'beta': 'WIP', 'loose': 'Draft',
                'omega': 'Draft'}
    for key, status in statuses.items():
        Artifact.objects.filter(id=docs[key].id).update(status=status)
    return {key: Artifact.objects.get(id=doc.id) for key, doc in docs.items()}


def _reads(monkeypatch) -> list:
    """The projects whose lists ``_features_of`` reads, in order."""
    calls = []
    real = features._features_of

    def counted(project, *args, **kwargs):
        calls.append(project)
        return real(project, *args, **kwargs)

    monkeypatch.setattr(features, '_features_of', counted)
    return calls


def _cat_files(monkeypatch) -> list:
    runs = []
    real = gitrepo.Repo.git

    def counted(self, *args, **kwargs):
        if args[:1] == ('cat-file',):
            runs.append(self.name)
        return real(self, *args, **kwargs)

    monkeypatch.setattr(gitrepo.Repo, 'git', counted)
    return runs


def test_shared_req14_each_document_of_the_library_is_listed_once(shelf):
    answer = body()
    assert answer['failures'] == []
    expected = {'both': 'Audited', 'other': 'Audited', 'alpha': 'Draft', 'beta': 'WIP', 'loose': 'Draft',
                'omega': 'Draft'}
    # ``group_of`` asserts that each is in one group, once.
    assert {key: group_of(answer, shelf[key]) for key in expected} == expected
    listed = [document_id for ids in groups_of(answer).values() for document_id in ids]
    assert sorted(listed) == sorted(str(doc.id) for doc in shelf.values())
    titles = {d['id']: d['prdTitle'] for group in answer['groups'] for d in group['documents']}
    # The specification without a project is listed, under its PRD.
    assert titles[str(shelf['loose'].id)] == titles[str(shelf['alpha'].id)] == 'Both'
    assert titles[str(shelf['omega'].id)] == 'Other only'


def test_shared_req14_a_library_whose_prds_have_its_first_project_is_read_once(shelf, monkeypatch):
    Artifact.objects.filter(id=shelf['other'].id).update(projects=[NAMED, OTHER])
    reads, runs = _reads(monkeypatch), _cat_files(monkeypatch)
    answer = body()
    assert answer['failures'] == []
    assert reads == [NAMED]
    assert runs == [SHELF]
    assert sorted(i for ids in groups_of(answer).values() for i in ids) == sorted(str(d.id) for d in shelf.values())


def test_shared_req14_a_prd_of_the_second_project_alone_counts_its_planned_row(shelf, monkeypatch):
    """The list of NAMED does not read the table of OTHER's PRD, so the list
    of OTHER is read too, and the planned row Psi keeps the PRD from
    Delivered."""
    story(shelf['omega'], 'done')
    reads = _reads(monkeypatch)
    answer = body()
    assert reads == [NAMED, OTHER]
    assert group_of(answer, shelf['other']) == 'In Progress'
    assert group_of(answer, shelf['omega']) == 'Delivered'


def test_shared_req14_the_group_of_a_shared_prd_counts_the_features_of_all_its_projects(shelf):
    assert group_of(body(), shelf['both']) == 'Audited'
    story(shelf['beta'], 'done')  # a feature of OTHER, the second project
    answer = body()
    assert group_of(answer, shelf['both']) == 'In Progress'
    assert group_of(answer, shelf['beta']) == 'Delivered'


def test_shared_req14_a_planned_row_of_a_shared_prd_counts_when_every_document_is_delivered(shelf):
    """The features of both projects and the one without a project are
    Delivered; the planned row Gamma, in the list of each project, keeps
    the PRD In Progress."""
    for key in ('alpha', 'beta', 'loose'):
        story(shelf[key], 'done')
    answer = body()
    assert group_of(answer, shelf['both']) == 'In Progress'
    assert [group_of(answer, shelf[key]) for key in ('alpha', 'beta', 'loose')] == ['Delivered'] * 3


@pytest.mark.parametrize('how', ['raises', 'git fails'])
def test_shared_req14_one_library_that_cannot_be_read_is_one_failure(shelf, monkeypatch, how):
    if how == 'raises':
        _fails(monkeypatch, features, '_features_of')
    else:
        real = gitrepo.Repo.git

        def failing(self, *args, **kwargs):
            if args[:1] == ('cat-file',):
                return subprocess.CompletedProcess(args, 128, b'', b'fatal: broken')
            return real(self, *args, **kwargs)

        monkeypatch.setattr(gitrepo.Repo, 'git', failing)
    answer = body()
    assert answer['failures'] == [{'part': 'specifications', 'project': NAMED,
                                   'reason': documents_by_status.PROJECT_REASON}]
    # Its documents are not read again as documents outside the libraries.
    assert all(group['documents'] == [] for group in answer['groups'])

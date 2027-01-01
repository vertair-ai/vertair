"""
Features View REQ-08 (the list), REQ-09 and the test of REQ-04:
``GET /api/features?project=`` through Core's real HTTP routes and session,
on a real library repository whose files are read from ``main``, and the
state function ``features.feature_state`` by a table test.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactSupersession
from library import features, gitrepo
from tests.test_library_app_support import csrf, lib, person
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from workitems import project_config, store
from workitems.models import WorkItem, WorkItemSpecificationLink

__all__ = ['lib']

URL = '/api/features'
FOLDER = 'strategy'

TABLE = (
    '| Capability | Classification | Detailed specification |\n'
    '| --- | --- | --- |\n'
    '| Story gate | Required | [story-gate.md](features/story-gate.md) |\n'
    '| Batch merge | Optional | to be drafted |\n'
)


def record(path: str) -> Artifact:
    return Artifact.objects.get(file=f'git/{PROJECT}/{FOLDER}/{path}')


def typed(path: str, document_type: str, *, prd: Artifact | None = None, status: str | None = None) -> Artifact:
    Artifact.objects.filter(file=f'git/{PROJECT}/{FOLDER}/{path}').update(
        document_type_id=document_type, governing_prd=prd, status=status)
    return record(path)


def story(document: Artifact | None, status: str = 'proposed', *, type: str = 'story',
          project: str = PROJECT) -> str:
    item_id = str(uuid.uuid4())
    fields = {'id': item_id, 'project': PROJECT, 'type': type, 'displayName': 'a story', 'status': 'proposed'}
    if document is not None:
        fields['specificationLink'] = {'artifactId': str(document.id), 'requirementId': 'REQ-01'}
    store.create_work_item(fields, actor='tester')
    # The status and another project are set directly: the write gate asks a
    # story for its fields before it leaves 'proposed', and it knows only the
    # configured projects.
    WorkItem.objects.filter(id=item_id).update(status=status, project=project)
    return item_id


def body(client: Client | None = None, **params) -> dict:
    response = (client or person(f'reader-{uuid.uuid4()}')).get(URL, params or {'project': PROJECT})
    assert response.status_code == 200, response.content
    return response.json()


def by_key(answer: dict) -> dict:
    return {feature['key']: feature for feature in answer['features']}


@pytest.fixture
def library(lib):
    """A PRD with a capability table that names one missing file and one row
    without a file; a second PRD titled with the prefix "Vertair — "; one
    specification of each PRD and one without a PRD."""
    import_into(lib, PROJECT, {
        'prds/ui/PRD.md': ('# Vertair \u2014 Work in the UI\n\n' + TABLE).encode(),
        'prds/ui/features/feature-view.md': b'# Feature Specification: Features View\n',
        'prds/know/PRD.md': b'# Knowing\n\nNo table here.\n',
        'prds/know/features/recall.md': b'No heading.\n',
        'loose/features/lone-spec.md': b'# Lone\n',
    }, folder=FOLDER)
    ui = typed('prds/ui/PRD.md', PRD_TYPE)
    know = typed('prds/know/PRD.md', PRD_TYPE)
    view = typed('prds/ui/features/feature-view.md', FEATURE_TYPE, prd=ui, status='In Progress')
    recall = typed('prds/know/features/recall.md', FEATURE_TYPE, prd=know)
    lone = typed('loose/features/lone-spec.md', FEATURE_TYPE)
    return {'ui': ui, 'know': know, 'view': view, 'recall': recall, 'lone': lone}


# ------------------------------------------------------------- read_main

def test_read_main_reads_every_file_in_one_batch_and_gives_none_for_a_missing_one(library):
    repo = gitrepo.Repo(PROJECT)
    texts = features.read_main(repo, [f'{FOLDER}/prds/ui/features/feature-view.md', f'{FOLDER}/nothing.md'])
    assert texts == {f'{FOLDER}/prds/ui/features/feature-view.md': '# Feature Specification: Features View\n',
                     f'{FOLDER}/nothing.md': None}


def test_read_main_counts_sizes_in_bytes(lib):
    text = '# Caf\u00e9 \u2014 \u00fcber\n\u2014\u2014\u2014\n'
    import_into(lib, PROJECT, {'a.md': text.encode(), 'b.md': b'# B\n'}, folder=FOLDER)
    texts = features.read_main(gitrepo.Repo(PROJECT), [f'{FOLDER}/a.md', f'{FOLDER}/b.md'])
    assert texts == {f'{FOLDER}/a.md': text, f'{FOLDER}/b.md': '# B\n'}


# ----------------------------------------------------------------- REQ-08

def test_req08_the_body_of_the_list(library):
    answer = body()
    assert set(answer) == {'projects', 'project', 'prds', 'features', 'unreadable', 'storiesWithoutFeature'}
    assert PROJECT in answer['projects'] and answer['project'] == PROJECT
    ui, know, view = library['ui'], library['know'], library['view']
    assert answer['prds'] == [
        {'id': str(know.id), 'name': f'{PROJECT}/{FOLDER}/prds/know/PRD.md', 'title': 'Knowing'},
        {'id': str(ui.id), 'name': f'{PROJECT}/{FOLDER}/prds/ui/PRD.md', 'title': 'Work in the UI'},
    ]
    assert answer['unreadable'] == [{'prd': str(know.id), 'reason': answer['unreadable'][0]['reason']}]
    assert answer['unreadable'][0]['reason']
    listed = by_key(answer)
    assert listed[str(view.id)] == {
        'key': str(view.id), 'name': 'Features View',
        'document': {'id': str(view.id), 'name': f'{PROJECT}/{FOLDER}/prds/ui/features/feature-view.md'},
        'prd': str(ui.id), 'state': 'in-progress', 'stories': {'done': 0, 'total': 0},
        'needsAttention': False, 'shippedIn': None, 'replaced': False,
    }
    planned = listed[f'{ui.id}:story-gate']
    assert planned['document'] is None and planned['state'] == 'planned' and planned['name'] == 'Story gate'
    assert listed[f'{ui.id}:batch-merge']['name'] == 'Batch merge'
    assert listed[str(library['recall'].id)]['name'] == 'Recall'
    assert listed[str(library['recall'].id)]['state'] is None


def test_req08_order_by_prd_title_then_name_with_the_features_without_a_prd_last(library):
    names = [feature['name'] for feature in body()['features']]
    assert names == ['Recall', 'Batch merge', 'Features View', 'Story gate', 'Lone']
    assert body()['features'][-1]['prd'] is None


def test_req08_the_title_with_and_without_the_prefix(library):
    titles = {prd['id']: prd['title'] for prd in body()['prds']}
    assert titles[str(library['ui'].id)] == 'Work in the UI'
    assert titles[str(library['know'].id)] == 'Knowing'


def test_req08_a_replaced_feature_is_listed_and_a_replaced_prd_only_while_it_governs_one(library):
    ArtifactSupersession.objects.create(superseding=library['lone'], superseded=library['view'], actor='tester')
    ArtifactSupersession.objects.create(superseding=library['ui'], superseded=library['know'], actor='tester')
    answer = body()
    assert by_key(answer)[str(library['view'].id)]['replaced'] is True
    assert str(library['know'].id) in {prd['id'] for prd in answer['prds']}
    Artifact.objects.filter(pk=library['recall'].pk).update(governing_prd=None)
    assert str(library['know'].id) not in {prd['id'] for prd in body()['prds']}


def test_req08_without_the_parameter_the_first_project_is_used_and_an_unknown_one_is_404(library):
    client = person('alice')
    answer = client.get(URL).json()
    assert answer['project'] == answer['projects'][0]
    assert client.get(URL, {'project': 'no-such-project'}).status_code == 404


def test_req08_401_without_a_session_and_405_for_post(library):
    assert Client().get(URL, {'project': PROJECT}).status_code == 401
    alice = person('alice')
    assert alice.post(URL, headers={'X-CSRFToken': csrf(alice)}).status_code == 405


def test_req08_a_get_writes_no_row(library):
    story(library['view'], 'done')
    client = person('alice')
    client.get('/api/me')
    with CaptureQueriesContext(connection) as queries:
        assert client.get(URL, {'project': PROJECT}).status_code == 200
    writes = [q['sql'] for q in queries if q['sql'].lstrip().split(' ', 1)[0].upper() in ('INSERT', 'UPDATE', 'DELETE')
              and 'django_session' not in q['sql']]
    assert writes == []


def test_req08_stories_without_feature_is_what_the_task_view_shows_for_story_and_no_feature(library):
    story(library['view'])
    story(library['ui'])
    story(None)
    story(None, type='task')
    deleted = story(None)
    store.mark_work_item_deleted(deleted, actor='tester')
    client = person('alice')
    shown = [item for item in client.get('/api/work-items', {'project': PROJECT, 'type': 'story'}).json()
             if item['feature'] is None]
    assert body(client)['storiesWithoutFeature'] == len(shown) == 2


def test_req08_a_story_counts_by_its_link_whatever_its_project_and_a_deleted_story_does_not(library):
    story(library['view'], 'done', project='another-project')
    gone = story(library['view'], 'proposed')
    store.mark_work_item_deleted(gone, actor='tester')
    feature = by_key(body())[str(library['view'].id)]
    assert feature['stories'] == {'done': 1, 'total': 1} and feature['state'] == 'delivered'


def _statements(client: Client) -> int:
    with CaptureQueriesContext(connection) as queries:
        assert client.get(URL, {'project': PROJECT}).status_code == 200
    return len(queries)


def _add_features(prd: Artifact, count: int) -> list[Artifact]:
    return [Artifact.objects.create(file=f'git/{PROJECT}/{FOLDER}/prds/ui/features/extra-{uuid.uuid4()}.md',
                                    original_filename='extra.md', uploaded_by='tester', source='git',
                                    document_type_id=FEATURE_TYPE, governing_prd=prd)
            for _ in range(count)]


def test_req08_the_statements_are_the_same_for_3_features_and_for_30(library):
    client = person('alice')
    client.get('/api/me')
    _add_features(library['ui'], 3)
    small = _statements(client)
    _add_features(library['ui'], 27)
    assert _statements(client) == small


def test_req08_the_statements_are_the_same_for_2_stories_and_for_20(library):
    client = person('alice')
    client.get('/api/me')
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    for _ in range(2):
        story(library['view'], 'shipped')
        story(None)
    small = _statements(client)
    for _ in range(18):
        story(library['view'], 'in-progress', project='another-project')
        story(None)
    assert _statements(client) == small


# ----------------------------------------------------------------- REQ-09

def test_req09_a_custom_status_with_the_baseline_done_counts_as_done(library):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story(library['view'], 'shipped')
    story(library['view'], 'done')
    feature = by_key(body())[str(library['view'].id)]
    assert feature['state'] == 'delivered' and feature['stories'] == {'done': 2, 'total': 2}


def test_req09_a_linked_bug_and_a_linked_task_do_not_count(library):
    story(library['recall'], 'done', type='bug')
    story(library['recall'], 'done', type='task')
    feature = by_key(body())[str(library['recall'].id)]
    assert feature['stories'] == {'done': 0, 'total': 0} and feature['state'] is None


def test_req09_moving_the_last_open_story_to_done_makes_the_next_read_delivered(library):
    story(library['view'], 'done')
    last = story(library['view'], 'in-progress')
    assert by_key(body())[str(library['view'].id)]['state'] == 'in-progress'
    WorkItem.objects.filter(id=last).update(status='done')
    assert by_key(body())[str(library['view'].id)]['state'] == 'delivered'


STATE_TABLE = [
    # (stories, status, has_document) -> (state, reason)
    (['done'] * 5, None, True, 'delivered', 'All 5 stories are done.'),
    (['done'], None, True, 'delivered', 'The 1 story is done.'),
    (['done'] * 3 + ['in-progress', 'proposed'], None, True, 'in-progress', '3 of 5 stories are done.'),
    (['in-progress'], None, True, 'in-progress', '0 of 1 story is done.'),
    (['proposed'] * 5, None, True, 'planned', 'None of its 5 stories has started.'),
    ([], 'Delivered', True, 'delivered', "It has no stories. Its document's status is Delivered."),
    ([], 'In Progress', True, 'in-progress', "It has no stories. Its document's status is In Progress."),
    ([], 'Audited', True, 'planned', "It has no stories. Its document's status is Audited."),
    ([], None, True, None, 'It has no stories, and its document has no status.'),
    ([], None, False, 'planned', "It is a row of its PRD's capability table. It has no specification yet."),
    # A cancelled story beside a done one.
    (['cancelled', 'done'], None, True, 'delivered', 'The 1 story is done.'),
    # Only cancelled stories: a feature without stories.
    (['cancelled', 'cancelled'], 'In Progress', True, 'in-progress',
     "It has no stories. Its document's status is In Progress."),
    # A failed story has left proposed and is not done.
    (['failed', 'proposed'], None, True, 'in-progress', '0 of 2 stories are done.'),
    (['failed', 'done'], None, True, 'in-progress', '1 of 2 stories are done.'),
    # A story whose status Core no longer knows (the baseline None) counts,
    # has started and is not done (build audit F3).
    ([None], None, True, 'in-progress', '0 of 1 story is done.'),
    ([None, 'done'], None, True, 'in-progress', '1 of 2 stories are done.'),
    ([None, 'cancelled'], 'Delivered', True, 'in-progress', '0 of 1 story is done.'),
]


@pytest.mark.parametrize('stories,status,has_document,state,reason', STATE_TABLE)
def test_req09_the_state_table(stories, status, has_document, state, reason):
    assert features.feature_state(stories, status, has_document) == (state, reason)


def test_req09_the_counts_leave_cancelled_stories_out():
    assert features.story_counts(['cancelled', 'done', 'failed']) == {'done': 1, 'total': 2}


def test_req09_the_counts_keep_a_story_without_a_baseline():
    assert features.story_counts([None, 'done', 'cancelled']) == {'done': 1, 'total': 2}


def test_req09_a_story_whose_custom_status_has_no_row_any_more_counts_and_is_not_done(library):
    """Build audit F3: the specification leaves out only a deleted story and
    a cancelled one, so the feature does not read Delivered too early."""
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story(library['view'], 'shipped')
    story(library['view'], 'done')
    assert project_config.remove_custom_status(PROJECT, 'shipped')

    feature = by_key(body())[str(library['view'].id)]
    assert feature['state'] == 'in-progress' and feature['stories'] == {'done': 1, 'total': 2}
    assert feature['needsAttention'] is False and feature['shippedIn'] is None
    response = person('alice').get(f"{URL}/{library['view'].id}")
    assert response.status_code == 200, response.content
    assert response.json()['stateReason'] == '1 of 2 stories are done.'


def test_req09_a_deleted_story_is_not_a_member_so_the_feature_has_no_stories(library):
    gone = story(library['recall'], 'done')
    store.mark_work_item_deleted(gone, actor='tester')
    feature = by_key(body())[str(library['recall'].id)]
    assert feature['stories'] == {'done': 0, 'total': 0} and feature['state'] is None


# ----------------------------------------------------------------- REQ-04

def test_req04_a_story_created_through_the_store_with_its_specification_link_is_counted(library):
    item_id = str(uuid.uuid4())
    store.create_work_item({
        'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'drafted from a brief',
        'status': 'proposed',
        'specificationLink': {'artifactId': str(library['view'].id), 'requirementId': 'REQ-02'},
    }, actor='pm-drafting-agent')
    feature = by_key(body())[str(library['view'].id)]
    assert feature['stories'] == {'done': 0, 'total': 1}
    assert WorkItemSpecificationLink.objects.get(work_item_id=item_id).requirement_id == 'REQ-02'

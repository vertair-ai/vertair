"""
Shared Library REQ-11: a new link from a story to a Feature Specification
names a specification of the story's own project.

Both doors are covered: the library's rule ``feature_refusal`` (a person's
change, a new work item and the fill), and the store's
``_record_specification_link`` (an agent's story, through the command
consumer). The check is by project, by the answer of
``document_projects.of``, never by the name of the library repository.

The library here is ``LIBRARY``, a repository that no project is named
after, and the two registered projects are those of the registry fixture of
``test_document_projects.py`` (the brief's rules 6 and 7). With one library
repository every registered project is connected to it (REQ-01), so the
projects of a specification come from its PRD.
"""

from __future__ import annotations

import uuid

import pytest

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SOURCE_UPLOAD, Artifact
from library.management.commands.fill_features import Command as FillFeatures
from library.management.commands.fill_features import Specification
from library.work_item_changes import feature_refusal
from tests.test_document_projects import NAMED, OTHER, doc, projects, set_record  # noqa: F401 - projects
from tests.test_library_app_support import lib  # noqa: F401 - a fixture
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from tests.test_library_work_item_changes import change, changer
from workitems import command_consumer, store
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemSpecificationLink

__all__ = ['lib', 'projects']

FIRST, SECOND = NAMED, OTHER
LIBRARY = 'common-shelf'   # the one library repository; no project has its name

FILES = {name: f'# {name}\n'.encode() for name in (
    'first/PRD.md', 'first/spec.md', 'second/PRD.md', 'second/spec.md',
    'shared/PRD.md', 'shared/first.md', 'shared/second.md', 'shared/missing.md', 'lone/spec.md',
)}


@pytest.fixture
def shelf(lib):  # noqa: F811
    """A PRD of FIRST and its specification, a PRD of SECOND and its
    specification, a shared PRD of both with a specification of each and
    one whose project is missing, and a specification without a PRD, which
    belongs to no project."""
    import_into(lib, LIBRARY, FILES)
    env = lib
    env.first_prd = set_record(doc(LIBRARY, 'first/PRD.md'), document_type_id=PRD_TYPE, projects=[FIRST])
    env.first = set_record(doc(LIBRARY, 'first/spec.md'), document_type_id=FEATURE_TYPE, governing_prd=env.first_prd)
    env.second_prd = set_record(doc(LIBRARY, 'second/PRD.md'), document_type_id=PRD_TYPE, projects=[SECOND])
    env.second = set_record(doc(LIBRARY, 'second/spec.md'), document_type_id=FEATURE_TYPE,
                            governing_prd=env.second_prd)
    env.shared = set_record(doc(LIBRARY, 'shared/PRD.md'), document_type_id=PRD_TYPE, projects=[FIRST, SECOND])
    env.shared_first = set_record(doc(LIBRARY, 'shared/first.md'), document_type_id=FEATURE_TYPE,
                                  governing_prd=env.shared, projects=[FIRST])
    env.shared_second = set_record(doc(LIBRARY, 'shared/second.md'), document_type_id=FEATURE_TYPE,
                                   governing_prd=env.shared, projects=[SECOND])
    env.shared_missing = set_record(doc(LIBRARY, 'shared/missing.md'), document_type_id=FEATURE_TYPE,
                                    governing_prd=env.shared)
    env.lone = set_record(doc(LIBRARY, 'lone/spec.md'), document_type_id=FEATURE_TYPE)
    return env


def link_input(document: Artifact, requirement: str = '') -> dict:
    return {'artifactId': str(document.id), 'requirementId': requirement}


def story_input(project: str, document: Artifact | None = None, **fields) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': project, 'type': 'story', 'displayName': 'a story',
            'status': 'proposed', **fields}
    if document is not None:
        body['specificationLink'] = link_input(document)
    return body


def new_story(project: str, document: Artifact | None = None) -> str:
    body = story_input(project, document)
    store.create_work_item(body, actor='tester')
    return body['id']


def linked(item_id: str) -> str | None:
    link = WorkItemSpecificationLink.objects.filter(work_item_id=item_id).first()
    return None if link is None else str(link.artifact_id)


def refused_in_the_store(body: dict) -> str:
    """The store's refusal of a new story, after checking that no item was
    written."""
    with pytest.raises(store.ValidationError) as excinfo:
        store.create_work_item(body, actor='drafting-agent')
    assert not WorkItem.all_objects.filter(id=body['id']).exists()
    return str(excinfo.value)


def outside_the_library() -> list[Artifact]:
    """Two specifications outside every library repository: an upload, and
    a file of a repository that does not exist."""
    upload = Artifact.objects.create(file=f'artifacts/{uuid.uuid4()}/spec.md', original_filename='spec.md',
                                     uploaded_by='tester', document_type_id=FEATURE_TYPE, source=SOURCE_UPLOAD)
    elsewhere = Artifact.objects.create(file='git/no-such-library/features/spec.md', original_filename='spec.md',
                                        uploaded_by='tester', document_type_id=FEATURE_TYPE, source=SOURCE_UPLOAD)
    return [upload, elsewhere]


# ------------------------------------------------------------ the rule

def test_a_story_takes_a_specification_of_its_project_and_is_refused_one_of_another_with_both_names(
        shelf, projects):  # noqa: F811
    assert feature_refusal(SECOND, shelf.second.id) is None
    reason = feature_refusal(SECOND, shelf.first.id)
    assert reason is not None and SECOND in reason and FIRST in reason
    assert LIBRARY not in reason


def test_under_a_shared_prd_a_story_takes_its_projects_specification_only(shelf, projects):  # noqa: F811
    assert feature_refusal(SECOND, shelf.shared_second.id) is None
    assert feature_refusal(FIRST, shelf.shared_first.id) is None
    reason = feature_refusal(SECOND, shelf.shared_first.id)
    assert reason is not None and SECOND in reason and FIRST in reason


def test_a_specification_whose_project_is_missing_is_refused_and_the_reason_names_the_prds_projects(
        shelf, projects):  # noqa: F811
    reason = feature_refusal(SECOND, shelf.shared_missing.id)
    assert reason is not None and 'missing' in reason
    assert f'{FIRST}, {SECOND}' in reason


def test_a_specification_of_no_project_is_refused(shelf, projects):  # noqa: F811
    reason = feature_refusal(SECOND, shelf.lone.id)
    assert reason is not None and SECOND in reason and 'no project' in reason


def test_a_person_changing_a_story_gets_the_refusal_with_both_names(shelf, projects):  # noqa: F811
    alice = changer()
    story = new_story(SECOND)

    response = change(alice, story, feature=str(shelf.first.id))

    assert response.status_code == 409, response.content
    assert response.json()['error'] == 'FEATURE_NOT_OFFERED'
    assert FIRST in response.json()['message'] and SECOND in response.json()['message']
    assert linked(story) is None

    response = change(alice, story, feature=str(shelf.second.id))

    assert response.status_code == 200, response.content
    assert linked(story) == str(shelf.second.id)


# ------------------------------------------------------------ the store

def test_the_store_records_a_story_with_a_specification_of_its_project(shelf, projects):  # noqa: F811
    for document in (shelf.second, shelf.shared_second):
        story = new_story(SECOND, document)
        assert linked(story) == str(document.id)


def test_the_store_refuses_a_story_with_a_specification_of_another_project_with_both_names(
        shelf, projects):  # noqa: F811
    for document in (shelf.first, shelf.shared_first):
        reason = refused_in_the_store(story_input(SECOND, document))
        assert SECOND in reason and FIRST in reason


def test_the_store_refuses_a_missing_project_and_names_the_prds_projects(shelf, projects):  # noqa: F811
    reason = refused_in_the_store(story_input(SECOND, shelf.shared_missing))
    assert 'missing' in reason and f'{FIRST}, {SECOND}' in reason


def test_a_new_link_of_an_existing_story_is_refused_by_the_same_rule(shelf, projects):  # noqa: F811
    story = new_story(SECOND, shelf.second)

    with pytest.raises(store.ValidationError) as excinfo:
        store.record_specification_link(story, shelf.first.id, 'REQ-01', actor='drafting-agent')

    assert FIRST in str(excinfo.value) and SECOND in str(excinfo.value)
    assert linked(story) == str(shelf.second.id)


def test_an_agents_story_through_the_command_consumer_is_refused_once_and_not_tried_again(
        shelf, projects):  # noqa: F811
    body = story_input(SECOND, shelf.first)
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, SECOND,
                              payload={'command': 'create', 'actor': 'drafting-agent', 'input': body})

    with pytest.raises(store.ValidationError) as excinfo:
        command_consumer._handler(envelope)

    assert command_consumer.is_permanent_rejection(excinfo.value)
    assert getattr(excinfo.value, 'permanent', False) is True
    assert FIRST in str(excinfo.value) and SECOND in str(excinfo.value)
    assert not WorkItem.all_objects.filter(id=body['id']).exists()


def test_an_older_link_across_projects_stays_and_its_subtasks_are_created_with_it(shelf, projects):  # noqa: F811
    story = new_story(SECOND)
    # A link written before REQ-11, as an older release left it.
    WorkItemSpecificationLink.objects.create(work_item_id=story, artifact=shelf.first, requirement_id='REQ-01')

    store.assign_work_item(story, 'backend-agent', actor='tester')
    store.record_specification_link(story, shelf.first.id, 'REQ-01', actor='drafting-agent')
    store.record_specification_link(story, shelf.first.id, 'REQ-02', actor='drafting-agent')

    assert linked(story) == str(shelf.first.id)
    subtask = {'id': str(uuid.uuid4()), 'project': SECOND, 'type': 'subtask', 'displayName': 'a subtask',
               'parentId': story, 'specificationLink': link_input(shelf.first, 'REQ-02')}
    store.create_work_item(subtask, actor='refinement-agent')
    assert linked(subtask['id']) == str(shelf.first.id)


def test_a_subtask_is_not_checked(shelf, projects):  # noqa: F811
    parent = new_story(SECOND, shelf.second)
    subtask = {'id': str(uuid.uuid4()), 'project': SECOND, 'type': 'subtask', 'displayName': 'a subtask',
               'parentId': parent, 'specificationLink': link_input(shelf.first)}

    store.create_work_item(subtask, actor='refinement-agent')

    assert linked(subtask['id']) == str(shelf.first.id)


def test_a_specification_outside_the_library_is_not_checked_by_the_store(shelf, projects):  # noqa: F811
    for document in outside_the_library():
        story = new_story(SECOND, document)
        assert linked(story) == str(document.id)
        # A person's change keeps its own check.
        assert feature_refusal(SECOND, document.id) is not None


def test_a_document_that_is_not_a_specification_is_not_checked_by_the_store(shelf, projects):  # noqa: F811
    story = new_story(SECOND, shelf.first_prd)
    assert linked(story) == str(shelf.first_prd.id)


def test_with_one_registered_project_the_store_makes_no_check(shelf):
    """The default registry has the one project ``PROJECT``. A person's
    change keeps its check."""
    story = new_story(PROJECT, shelf.second)

    assert linked(story) == str(shelf.second.id)
    assert feature_refusal(PROJECT, shelf.second.id) is not None


# ------------------------------------------------------------ the fill

def test_the_fill_offers_a_project_the_specifications_of_its_answer(shelf, projects):  # noqa: F811
    specifications = [Specification(str(record.id), LIBRARY, record.path.split('/', 2)[2], record.path)
                      for record in (shelf.first, shelf.second, shelf.shared_first, shelf.shared_second,
                                     shelf.shared_missing, shelf.lone)]

    own = FillFeatures._own(SECOND, specifications)

    assert [spec.id for spec in own] == [str(shelf.second.id), str(shelf.shared_second.id)]

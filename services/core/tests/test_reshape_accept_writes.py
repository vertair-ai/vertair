"""
Reshape Features REQ-09, writes 1 to 3, and REQ-11: what
``library.reshape_accept.accept`` writes after its checks pass, in the one
transaction, with the person as actor.

The set-up is the one of ``test_reshape_accept_checks``: a request made
through its route, a draft imported to ``main`` and linked to the step item,
and the review task Core creates when the drafting task stops. Write 4, the
commit on ``main``, is proved in ``test_reshape_accept_commit``.
"""

from __future__ import annotations

import uuid

import pytest
from django.utils import timezone

from artifacts.models import (
    FEATURE_TYPE, Artifact, ArtifactGoverningPrdChange, ArtifactProjectsChange, ArtifactStatusChange,
    ArtifactSupersession,
)
from library import document_projects, features, gitrepo, reshape_accept
from tests.test_feature_requests import NAMED, OTHER, key, refunds, row, shared_registry, shelf
from tests.test_library_app_support import committed_lib, lib
from tests.test_library_decision_put import pm_agents
from tests.test_library_work_item import PROJECT
from tests.test_reshape_accept_checks import (
    FEATURES, MERGED, drafted, imported, library, requested, session, shelf_drafted, state,
    the_manager,
)
from workitems import store
from workitems.models import WorkItem, WorkItemComment, WorkItemHistory, WorkItemSpecificationLink

__all__ = ['lib', 'committed_lib', 'pm_agents', 'library', 'session', 'requested', 'shared_registry', 'shelf']

# The old specification Billing of a merge, with three numbered
# requirements, and the new document of the merge: REQ-01 and REQ-03 go to
# it, and REQ-02 is left out. Invoices, the other old specification, has no
# numbered requirement.
BILLING_NUMBERED = ('# Feature Specification: Billing\n\n## REQ-01 Charge a card\n\n'
                    '## REQ-02 Retry\n\n## REQ-03 Receipts\n')
WHERE = ('## Where the old requirements went\n\n'
         '| Old specification | Requirement | Where it went | Reason and PRD passage |\n'
         '| --- | --- | --- | --- |\n')
PAYMENTS_NUMBERED = ('# Feature Specification: Payments\n\n## REQ-01 Charge a card\n\n## REQ-02 Receipts\n\n'
                     + WHERE
                     + '| [billing.md](billing.md) | REQ-01 | REQ-01 | |\n'
                     + '| [billing.md](billing.md) | REQ-02 | Left out | Nobody retries. PRD: None |\n'
                     + '| [billing.md](billing.md) | REQ-03 | REQ-02 | |\n')


# ------------------------------------------------------------------ helpers

def story(document, requirement: str = 'REQ-01', *, kind: str = 'story', **changes) -> str:
    """A story that links ``document`` with ``requirement``. It is created
    as ``proposed``, because the store refuses a story that leaves
    ``proposed`` without its detail fields; ``changes`` (a status, a
    deletion) are then set with a queryset update."""
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': kind, 'displayName': 'a story',
                            'status': 'proposed',
                            'specificationLink': {'artifactId': key(document), 'requirementId': requirement}},
                           actor='tester')
    if changes:
        WorkItem.all_objects.filter(id=item_id).update(**changes)
    return item_id


def link(item_id) -> tuple[str | None, str | None]:
    """The story's feature and requirement, or (None, None) without a link."""
    found = WorkItemSpecificationLink.objects.filter(work_item_id=item_id).first()
    return (str(found.artifact_id), found.requirement_id) if found else (None, None)


def comments(item_id) -> list[tuple[str, str]]:
    return list(WorkItemComment.objects.filter(work_item_id=item_id).values_list('author', 'body'))


def accepted(draft) -> None:
    assert reshape_accept.accept(draft['review'], the_manager()) is None


def numbered_merge(env, session, library, text: str = PAYMENTS_NUMBERED) -> dict:
    """A merge of Billing, with numbered requirements, and Invoices into
    the payments, whose table lists where Billing's requirements went."""
    imported(env, {f'{FEATURES}/billing.md': BILLING_NUMBERED}, 'numbered')
    return drafted(env, session, library, {MERGED: text})


def main_rev():
    return gitrepo.Repo(PROJECT).rev(gitrepo.MAIN_BRANCH)


# ------------------------------------------------------ REQ-09, write 1

def test_req09_a_merge_of_two_features_types_the_new_document_and_supersedes_both(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']

    accepted(draft)

    new = Artifact.objects.get(id=new.id)
    assert new.document_type_id == FEATURE_TYPE
    assert new.status == 'Draft'
    assert new.governing_prd_id == library['pay'].id
    superseded = ArtifactSupersession.objects.filter(superseding_id=new.id)
    assert set(superseded.values_list('superseded_id', flat=True)) == {library['billing'].id, library['invoices'].id}
    assert set(superseded.values_list('actor', flat=True)) == {'manager'}
    assert list(ArtifactStatusChange.objects.filter(artifact_id=new.id).values_list('new_status', 'actor')) \
        == [('Draft', 'manager')]
    assert list(ArtifactGoverningPrdChange.objects.filter(artifact_id=new.id).values_list('new_prd', 'actor')) \
        == [(library['pay'].id, 'manager')]


def test_req09_a_merge_of_a_feature_with_a_document_and_a_row_without_one(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    [new] = draft['documents']

    accepted(draft)

    new = Artifact.objects.get(id=new.id)
    assert (new.document_type_id, new.status, new.governing_prd_id) == (FEATURE_TYPE, 'Draft', library['pay'].id)
    # The row without a document has nothing to supersede.
    assert list(ArtifactSupersession.objects.filter(superseding_id=new.id).values_list('superseded_id', flat=True)) \
        == [library['billing'].id]


def test_req11_the_old_documents_keep_their_status_and_their_prd(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    old_ids = [library['billing'].id, library['invoices'].id]
    before = {old.id: (old.status, old.governing_prd_id, old.document_type_id)
              for old in Artifact.objects.filter(id__in=old_ids)}

    accepted(draft)

    after = {old.id: (old.status, old.governing_prd_id, old.document_type_id)
             for old in Artifact.objects.filter(id__in=old_ids)}
    assert after == before
    assert not ArtifactStatusChange.objects.filter(artifact_id__in=old_ids).exists()
    assert not ArtifactGoverningPrdChange.objects.filter(artifact_id__in=old_ids).exists()


# ------------------------------------------------------ REQ-11, the stories

def test_req11_row1_a_story_of_a_merge_gets_the_new_feature(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    item = story(library['billing'])

    accepted(draft)

    assert link(item) == (key(new), '')
    assert list(WorkItemHistory.objects.filter(work_item_id=item, field='feature')
                .values_list('new_value', 'actor')) == [(key(new), 'manager')]
    assert comments(item) == []


@pytest.mark.parametrize('requirement', ['REQ-01', 'REQ-0001', 'REQ-02', 'REQ-03', '', 'REQ-9', 'the receipts'])
def test_req11_row2_a_merge_moves_the_stories_of_both_old_ones_empties_their_requirement_and_comments_nothing(
        lib, library, session, requirement):  # noqa: F811
    """A requirement that went to the new document (REQ-01, also written
    REQ-0001, and REQ-03), one that was left out (REQ-02), an empty one, a
    number that the old document does not have, and a text that is not one
    requirement number: each story of either old specification gets the
    one new document, with an empty requirement."""
    draft = numbered_merge(lib, session, library)
    [new] = draft['documents']
    billing, invoices = story(library['billing'], requirement), story(library['invoices'], requirement)
    without = features.features_of(PROJECT)['storiesWithoutFeature']

    accepted(draft)

    assert link(billing) == link(invoices) == (key(new), '')
    assert comments(billing) == comments(invoices) == []
    assert features.features_of(PROJECT)['storiesWithoutFeature'] == without


def test_req11_after_a_merge_the_new_feature_counts_the_proposed_stories_of_both(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    first, second = story(library['billing']), story(library['invoices'], 'REQ-02')

    accepted(draft)

    listed = {feature['key']: feature for feature in features.features_of(PROJECT)['features']}
    assert listed[key(new)]['stories'] == {'done': 0, 'total': 2}
    assert listed[key(library['billing'])]['replaced'] and listed[key(library['invoices'])]['replaced']
    assert link(first) == link(second) == (key(new), '')


def test_req11_a_cancelled_story_moves_and_keeps_its_status(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']
    item = story(library['billing'], status='cancelled')

    accepted(draft)

    assert link(item) == (key(new), '')
    assert WorkItem.objects.get(id=item).status == 'cancelled'


def test_req11_a_deleted_story_stays_as_it_is_and_does_not_stop_the_acceptance(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    item = story(library['billing'], deleted_at=timezone.now())

    accepted(draft)

    assert link(item) == (key(library['billing']), 'REQ-01')
    assert WorkItem.objects.get(id=draft['review']).status == 'done'


def test_req11_a_linked_item_that_is_no_story_keeps_its_link(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    item = story(library['billing'], kind='task')

    accepted(draft)

    assert link(item) == (key(library['billing']), 'REQ-01')


# ------------------------------------------------------ REQ-09, write 3

def test_req09_the_review_task_and_the_step_item_are_done_and_main_has_one_commit_more(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    rev = main_rev()

    accepted(draft)

    assert WorkItem.objects.get(id=draft['review']).status == 'done'
    assert WorkItem.objects.get(id=draft['step']).status == 'done'
    # Write 4 commits the PRD's new cells on main (REQ-09).
    assert gitrepo.Repo(PROJECT).out('rev-parse', f'{gitrepo.MAIN_BRANCH}^') == rev


def test_req10_a_second_accept_after_a_finished_one_writes_nothing(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    story(library['billing'])
    accepted(draft)
    before = state()

    accepted(draft)

    assert state() == before


def test_req09_a_failure_in_write_3_leaves_every_record_as_before(lib, library, session, monkeypatch):  # noqa: F811
    draft = drafted(lib, session, library)
    item = story(library['billing'])
    before = state()

    class Broken(Exception):
        pass

    def broken(*args, **kwargs):
        raise Broken()

    monkeypatch.setattr(store, 'transition_status', broken)
    with pytest.raises(Broken):
        reshape_accept.accept(draft['review'], the_manager())

    assert state() == before
    assert link(item) == (key(library['billing']), 'REQ-01')
    assert Artifact.objects.get(id=draft['documents'][0].id).document_type_id is None


# ----------------------------------------- Shared Library REQ-09, write 1

def test_shared_req09_an_accepted_merge_under_a_shared_prd_gives_a_specification_of_the_requests_project(
        lib, shelf):  # noqa: F811
    draft = shelf_drafted(lib, shelf, [key(shelf['alpha']), row(shelf, 'gamma')])
    [new] = draft['documents']

    accepted(draft)

    new = Artifact.objects.select_related('governing_prd').get(id=new.id)
    assert (new.document_type_id, new.status, new.governing_prd_id) == (FEATURE_TYPE, 'Draft', shelf['prd'].id)
    assert new.projects == [NAMED]
    assert document_projects.of(new) == document_projects.DocumentProjects((NAMED,), False, (OTHER, NAMED))
    assert list(ArtifactProjectsChange.objects.filter(artifact_id=new.id)
                .values_list('previous_projects', 'new_projects', 'actor')) == [([], [NAMED], 'manager')]


def test_shared_req09_an_accepted_merge_under_a_prd_of_one_project_stores_no_project(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']

    accepted(draft)

    assert Artifact.objects.get(id=new.id).projects == []
    assert not ArtifactProjectsChange.objects.filter(artifact_id=new.id).exists()

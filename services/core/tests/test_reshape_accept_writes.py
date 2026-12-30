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
    FEATURE_TYPE, Artifact, ArtifactGoverningPrdChange, ArtifactStatusChange, ArtifactSupersession,
)
from library import features, gitrepo, reshape_accept
from tests.test_feature_requests import key, refunds
from tests.test_library_app_support import committed_lib, lib
from tests.test_library_decision_put import pm_agents
from tests.test_library_work_item import PROJECT
from tests.test_reshape_accept_checks import (
    BANK, CARDS, FEATURES, drafted, imported, library, requested, session, state, the_manager,
)
from workitems import store
from workitems.models import WorkItem, WorkItemComment, WorkItemHistory, WorkItemSpecificationLink

__all__ = ['lib', 'committed_lib', 'pm_agents', 'library', 'session', 'requested']

COMMENT = "This story's feature was split. Choose its new feature."

# The old specification of a split, with three numbered requirements, and
# two new documents: REQ-01 goes to the cards only, REQ-02 is left out, and
# REQ-03 goes to both.
BILLING_NUMBERED = ('# Feature Specification: Billing\n\n## REQ-01 Charge a card\n\n'
                    '## REQ-02 Retry\n\n## REQ-03 Receipts\n')
WHERE = ('## Where the old requirements went\n\n'
         '| Old specification | Requirement | Where it went | Reason and PRD passage |\n'
         '| --- | --- | --- | --- |\n')
CARDS_TEXT = ('# Feature Specification: Cards\n\n## REQ-01 Charge a card\n\n## REQ-02 Receipts\n\n' + WHERE
              + '| [billing.md](billing.md) | REQ-01 | REQ-01 | |\n'
              + '| [billing.md](billing.md) | REQ-02 | Left out | Nobody retries. PRD: None |\n'
              + '| [billing.md](billing.md) | REQ-03 | REQ-02 | |\n')
BANK_TEXT = ('# Feature Specification: Bank\n\n## REQ-01 Receipts\n\n' + WHERE
             + '| [billing.md](billing.md) | REQ-03 | REQ-01 | |\n')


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


def split(env, session, library) -> dict:
    """A split of Billing into the cards and the bank."""
    imported(env, {f'{FEATURES}/billing.md': BILLING_NUMBERED}, 'numbered')
    return drafted(env, session, library, {CARDS: CARDS_TEXT, BANK: BANK_TEXT}, action='split',
                   features=[key(library['billing'])], text='Cards apart from bank transfers.')


def cards_of(draft) -> Artifact:
    return next(document for document in draft['documents'] if document.path.endswith(CARDS))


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


def test_req09_a_split_types_both_documents_and_each_supersedes_the_old_one(lib, library, session):  # noqa: F811
    draft = split(lib, session, library)

    accepted(draft)

    for document in draft['documents']:
        record = Artifact.objects.get(id=document.id)
        assert (record.document_type_id, record.status, record.governing_prd_id) \
            == (FEATURE_TYPE, 'Draft', library['pay'].id)
        assert list(ArtifactSupersession.objects.filter(superseding_id=document.id)
                    .values_list('superseded_id', flat=True)) == [library['billing'].id]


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


def test_req11_row2_a_story_whose_requirement_went_to_one_new_document_gets_it(lib, library, session):  # noqa: F811
    draft = split(lib, session, library)
    item = story(library['billing'], 'REQ-01')

    accepted(draft)

    assert link(item) == (key(cards_of(draft)), '')
    assert comments(item) == []


@pytest.mark.parametrize('requirement', ['', 'REQ-02', 'REQ-03', 'REQ-01, REQ-03', 'REQ-9', 'the receipts'])
def test_req11_row3_any_other_story_of_a_split_loses_its_feature_and_gets_the_comment_once(
        lib, library, session, requirement):  # noqa: F811
    """An empty requirement, one that was left out (REQ-02), one that went
    to two documents (REQ-03), a text that is not one requirement number,
    and a number that the old document does not have."""
    draft = split(lib, session, library)
    item = story(library['billing'], requirement)
    without = features.features_of(PROJECT)['storiesWithoutFeature']

    accepted(draft)

    assert link(item) == (None, None)
    assert comments(item) == [('manager', COMMENT)]
    assert features.features_of(PROJECT)['storiesWithoutFeature'] == without + 1


def test_req11_row4_the_old_number_is_read_before_the_change_and_the_requirement_becomes_empty(
        lib, library, session):  # noqa: F811
    draft = split(lib, session, library)
    item = story(library['billing'], 'REQ-0001')

    accepted(draft)

    # REQ-0001 is REQ-01 of the old document, which went to the cards only.
    assert link(item) == (key(cards_of(draft)), '')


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

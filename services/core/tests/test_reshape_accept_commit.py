"""
Reshape Features REQ-09, write 4, and REQ-10: the commit of the PRD's new
cells on ``main`` that ``library.reshape_accept.accept`` makes after writes 1
to 3, its announcement, the branch ``work``, and the repetition of an
interrupted acceptance.

The set-up is the one of ``test_reshape_accept_checks`` and
``test_reshape_accept_writes``: a request made through its route, a draft
imported to ``main`` and linked to the step item, and the review task Core
creates when the drafting task stops. Each import leaves the library's
working copy behind ``main``.
"""

from __future__ import annotations

import os
import threading

import pytest

from artifacts.audited import AUDITED, READY_FOR_AUDIT
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from library import announce, feature_requests, features, gitrepo, reshape_accept
from tests.test_feature_requests import FOLDER, PAY_TABLE, _make_library, key, refunds
from tests.test_library_app_support import committed_lib, lib
from tests.test_library_decision_put import manager, pm_agents
from tests.test_library_work_item import PROJECT
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_reshape_accept_checks import (
    BANK, CARDS, FEATURES, drafted, imported, library, session, state, the_manager, working_copy,
)
from tests.test_reshape_accept_writes import BANK_TEXT, BILLING_NUMBERED, CARDS_TEXT, accepted, main_rev, split, story
from workitems import store
from workitems.models import WorkItem, WorkItemSpecificationLink

__all__ = ['lib', 'committed_lib', 'pm_agents', 'library', 'session']

PRD = f'{FOLDER}/prds/pay/PRD.md'
BILLING_CELL = b'[billing.md](features/billing.md)'
INVOICES_CELL = b'[invoices.md](features/invoices.md)'
REFUNDS_ROW = '| Refunds | Optional | to be drafted |\n'
REFUNDS_CELL = b'to be drafted'
PAYMENTS_LINK = b'[Payments](features/payments.md)'
REFUNDS = f'{FEATURES}/refunds.md'
REFUNDS_TEXT = '# Feature Specification: Refunds\n'
MISSING_ROW = '| Refunds | Optional | `features/refunds.md` (not yet drafted) |\n'
MISSING_CELL = b'`features/refunds.md` (not yet drafted)'


class Interrupted(Exception):
    """Raised where a test stops the acceptance."""


# ------------------------------------------------------------------ helpers

def repo() -> gitrepo.Repo:
    return gitrepo.Repo(PROJECT)


def on_main(path: str = PRD) -> bytes:
    """The file's bytes on ``main``."""
    return repo().git('show', f'{gitrepo.MAIN_BRANCH}:{path}').stdout


def parent_of_main() -> str:
    return repo().out('rev-parse', f'{gitrepo.MAIN_BRANCH}^')


def changed_files() -> list[str]:
    """The files that ``main``'s newest commit changes."""
    out = repo().out('diff-tree', '--no-commit-id', '--name-only', '-r', gitrepo.MAIN_BRANCH)
    return out.split('\n') if out else []


def title_of(draft) -> str:
    task = WorkItem.objects.get(id=draft['task'])
    return feature_requests.reshape_request(task).title


def accept_commits(draft) -> int:
    """How many commits on ``main`` are the acceptance's."""
    return repo().out('log', '--format=%s', gitrepo.MAIN_BRANCH).split('\n').count('Accept ' + title_of(draft))


def interrupted_after_the_commit(draft, monkeypatch) -> None:
    """An acceptance that fails in the announcement: after the commit and
    before the end of its transaction."""
    def broken(*args, **kwargs):
        raise Interrupted()

    with monkeypatch.context() as patched:
        patched.setattr(announce, 'announce_change', broken)
        with pytest.raises(Interrupted):
            reshape_accept.accept(draft['review'], the_manager())


def work_is_behind_main() -> bool:
    found = repo().git('merge-base', '--is-ancestor', gitrepo.WORK_BRANCH, gitrepo.MAIN_BRANCH, check=False)
    return found.returncode == 0 and repo().rev(gitrepo.WORK_BRANCH) != repo().rev(gitrepo.MAIN_BRANCH)


def full_result_of_a_merge(draft, library, old) -> None:
    """Writes 1 and 3 of REQ-09 for a merge: the new document is typed and
    replaces each old specification in ``old``, and the review task is
    done."""
    [new] = draft['documents']
    record = Artifact.objects.get(id=new.id)
    assert (record.document_type_id, record.status, record.governing_prd_id) \
        == (FEATURE_TYPE, 'Draft', library['pay'].id)
    assert set(ArtifactSupersession.objects.filter(superseding_id=new.id).values_list('superseded_id', flat=True)) \
        == {document.id for document in old}
    assert WorkItem.objects.get(id=draft['review']).status == 'done'


def merged_cells(before: bytes) -> bytes:
    """The PRD after a merge of billing and invoices into the payments."""
    return before.replace(BILLING_CELL, PAYMENTS_LINK).replace(INVOICES_CELL, PAYMENTS_LINK)


# ------------------------------------------------ REQ-09, write 4: the cells

def test_req09_a_merge_names_the_new_file_in_both_rows_and_changes_no_other_byte(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    before = on_main()
    rev = main_rev()

    accepted(draft)

    assert on_main() == merged_cells(before)
    assert parent_of_main() == rev


def test_req09_a_prd_with_crlf_line_endings_and_a_letter_outside_ascii_keeps_both(
        lib, library, session):  # noqa: F811
    imported(lib, {'prds/pay/PRD.md': ('# Paiements \u00e9t\u00e9\n\n' + PAY_TABLE).replace('\n', '\r\n')}, 'crlf')
    draft = drafted(lib, session, library)
    before = on_main()
    assert b'\r\n' in before and '\u00e9'.encode('utf-8') in before

    accepted(draft)

    after = on_main()
    assert after == merged_cells(before)
    assert after.count(b'\r\n') == before.count(b'\r\n') and b'\n' not in after.replace(b'\r\n', b'')


def test_req09_the_commit_has_one_changed_file_the_subject_and_the_actor_trailer(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)

    accepted(draft)

    assert changed_files() == [PRD]
    lines = repo().out('log', '-1', '--format=%B', gitrepo.MAIN_BRANCH).split('\n')
    assert lines[0] == 'Accept ' + title_of(draft)
    assert lines[-1] == 'Actor: manager'
    # The commit is recorded and announced as the PRD's newest commit.
    assert Artifact.objects.get(id=library['pay'].id).latest_commit == main_rev()


def test_req09_a_merge_of_a_row_with_a_document_and_a_row_without_one(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    before = on_main()

    accepted(draft)

    assert on_main() == before.replace(BILLING_CELL, PAYMENTS_LINK).replace(REFUNDS_CELL, PAYMENTS_LINK)
    assert changed_files() == [PRD]


def test_req09_a_row_that_names_a_missing_file_gets_the_link(lib, library, session):  # noqa: F811
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE.replace(REFUNDS_ROW, MISSING_ROW)}, 'missing')
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    before = on_main()

    accepted(draft)

    assert on_main() == before.replace(BILLING_CELL, PAYMENTS_LINK).replace(MISSING_CELL, PAYMENTS_LINK)


def test_req09_a_row_that_names_a_missing_file_that_the_new_document_has_as_its_path(
        lib, library, session):  # noqa: F811
    """The row is looked up before write 1, which makes the new document at
    that path a Feature Specification."""
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE.replace(REFUNDS_ROW, MISSING_ROW)}, 'missing')
    draft = drafted(lib, session, library, {REFUNDS: REFUNDS_TEXT},
                    features=[key(library['billing']), refunds(library)])
    before = on_main()
    link = b'[Refunds](features/refunds.md)'

    accepted(draft)

    assert on_main() == before.replace(BILLING_CELL, link).replace(MISSING_CELL, link)


def test_req09_a_split_writes_the_links_in_the_order_of_the_step_item(lib, library, session):  # noqa: F811
    draft = split(lib, session, library)
    before = on_main()

    accepted(draft)

    assert on_main() == before.replace(
        BILLING_CELL, b'[Cards](features/refunds-cards.md), [Bank](features/refunds-bank.md)')


def test_req09_a_split_whose_step_item_links_the_bank_first_names_the_bank_first(
        lib, library, session):  # noqa: F811
    imported(lib, {f'{FEATURES}/billing.md': BILLING_NUMBERED}, 'numbered')
    draft = drafted(lib, session, library, {BANK: BANK_TEXT, CARDS: CARDS_TEXT}, action='split',
                    features=[key(library['billing'])], text='Cards apart from bank transfers.')
    before = on_main()

    accepted(draft)

    assert on_main() == before.replace(
        BILLING_CELL, b'[Bank](features/refunds-bank.md), [Cards](features/refunds-cards.md)')


def test_req09_a_document_saved_and_not_merged_is_not_in_the_commit_and_stays_saved(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    saved, text = 'prds/pay/notes.md', 'Saved by another person, not merged.\n'
    working_copy(saved, text)

    accepted(draft)

    assert changed_files() == [PRD]
    assert repo().git('cat-file', '-e', f'{gitrepo.MAIN_BRANCH}:{FOLDER}/{saved}', check=False).returncode != 0
    with open(os.path.join(repo().work_dir, FOLDER, saved), encoding='utf-8') as fh:
        assert fh.read() == text


# -------------------------------------------------- REQ-09, the branch work

def test_req09_work_moves_on_to_main_when_it_is_only_behind(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    assert work_is_behind_main()

    accepted(draft)

    assert repo().rev(gitrepo.WORK_BRANCH) == main_rev()
    with open(os.path.join(repo().work_dir, PRD), 'rb') as fh:
        assert fh.read() == on_main()


def test_req09_work_stays_when_it_has_a_commit_that_main_lacks(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    working_copy('prds/pay/ahead.md', 'A commit of work only.\n')
    repo().git('add', '--all', work_tree=True)
    repo().git('commit', '--quiet', '-m', 'ahead', work_tree=True)
    work = repo().rev(gitrepo.WORK_BRANCH)

    accepted(draft)

    assert repo().rev(gitrepo.WORK_BRANCH) == work
    assert changed_files() == [PRD]


# ---------------------------------------------- REQ-09, no change, the audit

def test_req09_no_commit_and_no_announcement_when_no_cell_changes(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, {CARDS: '# Cards\n', BANK: '# Bank\n'}, action='split',
                    features=[refunds(library)], text='Cards apart from bank transfers.')
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\n' + PAY_TABLE.replace(
        REFUNDS_ROW,
        '| Refunds | Optional | [Cards](features/refunds-cards.md), [Bank](features/refunds-bank.md) |\n')},
        'already')
    rev = main_rev()
    prd_commit = Artifact.objects.get(id=library['pay'].id).latest_commit

    accepted(draft)

    assert main_rev() == rev
    assert Artifact.objects.get(id=library['pay'].id).latest_commit == prd_commit
    assert WorkItem.objects.get(id=draft['review']).status == 'done'


def test_req09_an_audited_prd_returns_to_ready_for_audit(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    Artifact.objects.filter(id=library['pay'].id).update(status=AUDITED)

    accepted(draft)

    assert Artifact.objects.get(id=library['pay'].id).status == READY_FOR_AUDIT


def test_req09_after_a_merge_the_features_read_shows_one_planned_feature_and_the_old_ones_replaced(
        lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library)
    [new] = draft['documents']

    accepted(draft)

    listed = [feature for feature in features.features_of(PROJECT)['features']
              if feature['prd'] == str(library['pay'].id)]
    # The planned row "Refunds" is no feature of the request.
    assert {feature['key'] for feature in listed if not feature['replaced']} == {key(new), refunds(library)}
    assert {feature['key'] for feature in listed if feature['replaced']} \
        == {key(library['billing']), key(library['invoices'])}


# --------------------------------------------- REQ-10, a repeated acceptance

def test_req10_a_failure_before_the_commit_leaves_every_record_and_main_as_before(
        lib, library, session, monkeypatch):  # noqa: F811
    draft = drafted(lib, session, library)
    story(library['billing'])
    before = state()

    def broken(*args, **kwargs):
        raise Interrupted()

    monkeypatch.setattr(store, 'set_story_feature', broken)
    with pytest.raises(Interrupted):
        reshape_accept.accept(draft['review'], the_manager())

    assert state() == before


def test_req10_a_failure_after_the_commit_then_a_second_accept_gives_the_full_result(
        lib, library, session, monkeypatch):  # noqa: F811
    draft = drafted(lib, session, library)
    item = story(library['billing'])
    rev = main_rev()
    before = on_main()
    records = state()[0]

    interrupted_after_the_commit(draft, monkeypatch)

    # The database writes rolled back; only the PRD's cells are on main.
    assert state()[0] == records
    assert parent_of_main() == rev
    assert on_main() == merged_cells(before)

    accepted(draft)

    full_result_of_a_merge(draft, library, [library['billing'], library['invoices']])
    [new] = draft['documents']
    assert WorkItemSpecificationLink.objects.get(work_item_id=item).artifact_id == new.id
    assert on_main() == merged_cells(before)
    assert accept_commits(draft) == 1
    assert parent_of_main() == rev


def test_req10_the_same_with_a_row_without_a_document(lib, library, session, monkeypatch):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    before = on_main()

    interrupted_after_the_commit(draft, monkeypatch)
    accepted(draft)

    full_result_of_a_merge(draft, library, [library['billing']])
    assert on_main() == before.replace(BILLING_CELL, PAYMENTS_LINK).replace(REFUNDS_CELL, PAYMENTS_LINK)
    assert accept_commits(draft) == 1


def test_req10_the_same_with_a_working_copy_that_is_behind_main(lib, library, session, monkeypatch):  # noqa: F811
    draft = drafted(lib, session, library)
    imported(lib, {'prds/pay/PRD.md': '# Payments\n\nA newer intro.\n\n' + PAY_TABLE}, 'newer-prd')
    before = on_main()
    assert work_is_behind_main()

    interrupted_after_the_commit(draft, monkeypatch)
    assert work_is_behind_main()
    accepted(draft)

    full_result_of_a_merge(draft, library, [library['billing'], library['invoices']])
    assert on_main() == merged_cells(before)
    assert accept_commits(draft) == 1


def test_req10_a_second_accept_after_a_finished_one_writes_nothing(lib, library, session):  # noqa: F811
    draft = drafted(lib, session, library, features=[key(library['billing']), refunds(library)])
    story(library['billing'])
    accepted(draft)
    before = state()

    accepted(draft)

    assert state() == before
    assert accept_commits(draft) == 1


def test_req10_two_acceptances_at_the_same_moment_give_one_commit_and_one_set_of_writes(
        committed_lib, pm_agents, monkeypatch):  # noqa: F811
    """Two real connections. The first acceptance holds the library's lock
    and its open transaction in the announcement, after its commit, until
    PostgreSQL reports the second one waiting on that lock."""
    library = _make_library(committed_lib)
    draft = drafted(committed_lib, manager(), library)
    [new] = draft['documents']
    rev = main_rev()
    reached, go = threading.Event(), threading.Event()
    original = announce.announce_change

    def held(*args, **kwargs):
        if not reached.is_set():
            reached.set()
            assert go.wait(15)
        return original(*args, **kwargs)

    monkeypatch.setattr(announce, 'announce_change', held)
    first = in_thread(lambda: reshape_accept.accept(draft['review'], the_manager()))
    assert reached.wait(15)
    second = in_thread(lambda: reshape_accept.accept(draft['review'], the_manager()))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    go.set()

    assert finish(*first) is None
    assert finish(*second) is None
    assert accept_commits(draft) == 1
    assert parent_of_main() == rev
    assert set(ArtifactSupersession.objects.filter(superseding_id=new.id).values_list('superseded_id', flat=True)) \
        == {library['billing'].id, library['invoices'].id}
    assert WorkItem.objects.get(id=draft['review']).status == 'done'

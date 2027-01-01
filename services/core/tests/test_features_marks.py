"""
Features View REQ-10, the marks: ``needsAttention`` and its causes
(``features.feature_causes``), ``shippedIn`` and ``runsHere`` in
``GET /api/features?project=``. The start-up test of the two settings is
``setup/graphs/engine/test/startup-env.test.js``; the comparison of
``acceptance.current_checks`` with ``current_check`` is in
``test_story_acceptance_read.py``.

The set-up is that of ``test_features_list.py``: its ``library`` fixture,
and its ``story`` helper, which sets a status directly.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.db import connection
from django.test.utils import CaptureQueriesContext

from library import features
from tests.test_features_list import _add_features, body, by_key, library, story  # noqa: F401 - library is a fixture
from tests.test_library_app_support import lib  # noqa: F401 - a fixture
from tests.test_library_work_item import PROJECT, new_decision
from workitems import acceptance, assignment, project_config, store
from workitems.models import WorkItem, WorkItemParking, WorkItemReleaseDetail

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)
DECIDER = 'decider'


# ---------------------------------------------------------------- helpers

def subtask(parent: str, status: str = 'in-progress', name: str = 'a subtask') -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': name,
                            'status': 'proposed', 'parentId': parent}, actor='tester')
    WorkItem.objects.filter(id=item_id).update(status=status)
    return item_id


def park(item_id: str) -> None:
    WorkItemParking.objects.create(work_item_id=item_id, cause=WorkItemParking.NO_VERDICT,
                                   cause_key=f'test:{uuid.uuid4()}', reason='No verdict came.')


def open_decision_on(item_id: str, link: str = 'relates-to') -> str:
    """An open decision, as ``test_library_work_item`` makes one, linked to
    the item. Its User Assignee is made once in a test and then reused."""
    user, _ = get_user_model().objects.get_or_create(username=DECIDER)
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    user.groups.add(group)
    decision, _ = new_decision(assignee=DECIDER)
    store.create_link(decision, item_id, link, actor='tester')
    return decision


def causes(feature) -> list[dict]:
    return features.feature_causes(features.counted_stories([feature.id]))[feature.id]


def kinds(feature) -> list[tuple[str, str]]:
    return [(cause['kind'], cause['item']['id']) for cause in causes(feature)]


def marks(feature) -> dict:
    listed = by_key(body())[str(feature.id)]
    return {'needsAttention': listed['needsAttention'], 'shippedIn': listed['shippedIn']}


def check_with(verdict: str):
    return acceptance.CurrentCheck(uuid.uuid4(), 'done', 'done', verdict, NOW, {})


@pytest.fixture
def checks(monkeypatch):
    """The current check of each story given, as ``current_checks`` returns
    them; ``test_story_acceptance_read.py`` proves that function itself."""
    given = {}

    def current_checks(story_ids):
        return {uuid.UUID(str(item_id)): given.get(str(item_id)) for item_id in story_ids}

    monkeypatch.setattr(acceptance, 'current_checks', current_checks)
    return given


def release(*stories, deployed_at=NOW, tag='', version='', project=PROJECT, deleted=False) -> str:
    item = WorkItem.objects.create(project=project, type='release', display_name='a release', status='done')
    WorkItemReleaseDetail.objects.create(
        work_item=item, deployed_at=deployed_at, tag=tag, version=version,
        contents={'stories': [{'id': str(each), 'name': 'a story', 'status': 'done'} for each in stories]})
    if deleted:
        WorkItem.objects.filter(id=item.id).update(deleted_at=NOW)
    return str(item.id)


@pytest.fixture
def install(settings):
    """This install runs ``v1.4.0`` of PROJECT."""
    settings.VERTAIR_RELEASE = 'v1.4.0'
    settings.VERTAIR_RELEASES_PROJECT = PROJECT
    return settings


# --------------------------------------------------------- needsAttention

def test_req10_a_feature_without_a_cause_needs_no_attention(library, checks):
    story(library['view'], 'in-progress')
    assert causes(library['view']) == []
    assert marks(library['view'])['needsAttention'] is False


@pytest.mark.parametrize('link', ['blocks', 'relates-to'])
def test_req10_an_open_decision_that_affects_the_story_is_a_cause(library, checks, link):
    item = story(library['view'], 'in-progress')
    open_decision_on(item, link)
    assert causes(library['view']) == [{'kind': 'open-decision', 'item': {'id': item, 'name': 'a story'}}]
    assert marks(library['view'])['needsAttention'] is True


def test_req10_an_open_decision_that_affects_a_subtask_is_a_cause(library, checks):
    item = story(library['view'], 'in-progress')
    child = subtask(item, name='the subtask')
    open_decision_on(child)
    assert causes(library['view']) == [{'kind': 'open-decision', 'item': {'id': child, 'name': 'the subtask'}}]
    assert marks(library['view'])['needsAttention'] is True


def test_req10_a_closed_decision_is_no_cause(library, checks):
    item = story(library['view'], 'in-progress')
    decision = open_decision_on(item)
    WorkItem.objects.filter(id=decision).update(status='done')
    assert causes(library['view']) == []


def test_req10_a_parked_story_and_a_parked_subtask_are_blocked(library, checks):
    item = story(library['view'], 'in-progress')
    park(item)
    assert kinds(library['view']) == [('blocked', item)]
    other = story(library['recall'], 'in-progress')
    child = subtask(other)
    park(child)
    assert kinds(library['recall']) == [('blocked', child)]
    assert marks(library['recall'])['needsAttention'] is True


@pytest.mark.parametrize('status', ['needs-clarification', 'failed'])
def test_req10_a_story_whose_baseline_is_blocked_is_a_cause(library, checks, status):
    item = story(library['view'], status)
    assert kinds(library['view']) == [('blocked', item)]
    assert marks(library['view'])['needsAttention'] is True


@pytest.mark.parametrize('status', ['needs-clarification', 'failed'])
def test_req10_a_subtask_whose_baseline_is_blocked_is_a_cause(library, checks, status):
    item = story(library['view'], 'in-progress')
    child = subtask(item, status)
    assert kinds(library['view']) == [('blocked', child)]


def test_req10_a_custom_status_is_blocked_by_its_baseline(library, checks):
    project_config.declare_custom_status(PROJECT, 'on-hold', 'needs-clarification')
    item = story(library['view'], 'in-progress')
    child = subtask(item, 'on-hold')
    assert kinds(library['view']) == [('blocked', child)]


def test_req10_waiting_on_a_dependency_is_not_blocked(library, checks):
    item = story(library['view'], 'waiting-on-dependency')
    subtask(item, 'waiting-on-dependency')
    assert causes(library['view']) == []


def test_req10_a_cancelled_or_deleted_blocked_subtask_is_no_cause(library, checks):
    item = story(library['view'], 'in-progress')
    cancelled = subtask(item, 'cancelled')
    park(cancelled)
    gone = subtask(item, 'failed')
    store.mark_work_item_deleted(gone, actor='tester')
    assert causes(library['view']) == []
    assert marks(library['view'])['needsAttention'] is False


def test_req10_a_cancelled_story_is_not_counted_so_it_is_no_cause(library, checks):
    item = story(library['view'], 'cancelled')
    park(item)
    assert causes(library['view']) == []


@pytest.mark.parametrize('verdict', ['fail', 'ambiguous', 'unverifiable'])
def test_req10_an_unsettled_check_of_a_story_that_is_not_done_is_a_cause(library, checks, verdict):
    item = story(library['view'], 'in-review')
    checks[item] = check_with(verdict)
    assert kinds(library['view']) == [('failed-check', item)]
    assert marks(library['view'])['needsAttention'] is True


def test_req10_a_failed_check_of_a_done_story_is_no_cause(library, checks):
    item = story(library['view'], 'done')
    checks[item] = check_with('fail')
    assert causes(library['view']) == []
    assert marks(library['view'])['needsAttention'] is False


def test_req10_a_passed_check_is_no_cause(library, checks):
    item = story(library['view'], 'in-review')
    checks[item] = check_with('pass')
    assert causes(library['view']) == []


def test_req10_the_causes_come_story_by_story_and_kind_by_kind(library, checks):
    first = story(library['view'], 'needs-clarification')
    checks[first] = check_with('fail')
    open_decision_on(first)
    child = subtask(first)
    park(child)
    second = story(library['view'], 'in-progress')
    park(second)
    assert kinds(library['view']) == [('open-decision', first), ('blocked', first), ('failed-check', first),
                                      ('blocked', child), ('blocked', second)]


def test_req10_the_causes_of_many_features_take_the_statements_of_one(library):
    def blocked_feature(feature):
        item = story(feature, 'in-progress')
        park(subtask(item, 'failed'))
        open_decision_on(item)
        return feature

    def statements(ids):
        with CaptureQueriesContext(connection) as queries:
            found = features.feature_causes(features.counted_stories(ids))
        assert all(found[each] for each in ids)
        return len(queries)

    one = [blocked_feature(library['view']).id]
    small = statements(one)
    many = [blocked_feature(feature).id for feature in _add_features(library['ui'], 10)]
    assert statements(one + many) == small


# ----------------------------------------------------------------- shippedIn

def test_req10_a_feature_without_a_counted_story_has_not_shipped(library):
    item = story(library['view'], 'cancelled')
    release(item, tag='v1.0.0')
    assert marks(library['view'])['shippedIn'] is None
    assert marks(library['recall'])['shippedIn'] is None


def test_req10_all_stories_in_one_release(library, install):
    first, second = story(library['view'], 'done'), story(library['view'], 'done')
    shipped = release(first, second, tag='v1.2.0')
    assert marks(library['view'])['shippedIn'] == {'version': 'v1.2.0', 'releaseId': shipped, 'runsHere': True}


def test_req10_stories_in_two_releases_name_the_later_one(library):
    first, second = story(library['view'], 'done'), story(library['view'], 'done')
    release(first, tag='v1.1.0', deployed_at=NOW)
    later = release(second, tag='v1.2.0', deployed_at=NOW + timedelta(days=1))
    # A story's earliest release counts: a later one that names it again
    # does not move the mark.
    release(first, tag='v1.3.0', deployed_at=NOW + timedelta(days=2))
    shipped = marks(library['view'])['shippedIn']
    assert (shipped['releaseId'], shipped['version']) == (later, 'v1.2.0')


def test_req10_one_story_in_no_release_means_not_shipped(library):
    first = story(library['view'], 'done')
    story(library['view'], 'done')
    release(first, tag='v1.1.0')
    assert marks(library['view'])['shippedIn'] is None


def test_req10_a_deleted_release_does_not_count(library):
    item = story(library['view'], 'done')
    release(item, tag='v1.1.0', deleted=True)
    assert marks(library['view'])['shippedIn'] is None


def test_req10_a_release_that_is_not_deployed_does_not_count(library):
    item = story(library['view'], 'done')
    release(item, tag='v1.1.0', deployed_at=None)
    assert marks(library['view'])['shippedIn'] is None


def test_req10_a_deleted_or_undeployed_release_leaves_the_earliest_deployed_one(library):
    item = story(library['view'], 'done')
    release(item, tag='v1.0.0', deployed_at=NOW - timedelta(days=2), deleted=True)
    release(item, tag='v1.0.1', deployed_at=None)
    shipped = release(item, tag='v1.1.0', deployed_at=NOW)
    assert marks(library['view'])['shippedIn']['releaseId'] == shipped


def test_req10_the_version_is_the_tag_or_the_version_when_the_tag_is_empty(library):
    item = story(library['view'], 'done')
    release(item, tag='', version='v2.0.0')
    assert marks(library['view'])['shippedIn']['version'] == 'v2.0.0'
    other = story(library['recall'], 'done')
    release(other, tag='v3.0.0', version='v2.9.9')
    assert marks(library['recall'])['shippedIn']['version'] == 'v3.0.0'


# ----------------------------------------------------------------- runsHere

@pytest.mark.parametrize('running,expected', [
    ('v1.2.0', True),   # the same version
    ('v1.3.5', True),   # a later one
    ('v2.0.0', True),
    ('v1.1.9', False),  # an earlier one
    ('', None),         # no version tag in the checkout
    ('not-a-version', None),
])
def test_req10_runs_here_compares_the_installs_version(library, install, running, expected):
    install.VERTAIR_RELEASE = running
    item = story(library['view'], 'done')
    release(item, tag='v1.2.0')
    assert marks(library['view'])['shippedIn']['runsHere'] is expected


def test_req10_runs_here_is_null_for_another_project(library, install):
    install.VERTAIR_RELEASES_PROJECT = 'another-project'
    item = story(library['view'], 'done')
    release(item, tag='v1.2.0')
    assert marks(library['view'])['shippedIn']['runsHere'] is None


def test_req10_runs_here_is_null_without_the_setting(library, install):
    install.VERTAIR_RELEASES_PROJECT = ''
    item = story(library['view'], 'done')
    release(item, tag='v1.2.0')
    assert marks(library['view'])['shippedIn']['runsHere'] is None


def test_req10_runs_here_is_null_for_a_version_that_cannot_be_read(library, install):
    item = story(library['view'], 'done')
    release(item, tag='release-12')
    shipped = marks(library['view'])['shippedIn']
    assert (shipped['version'], shipped['runsHere']) == ('release-12', None)

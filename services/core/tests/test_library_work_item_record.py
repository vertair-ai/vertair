"""
Act on a Work Item REQ-01 and REQ-02: ``GET /api/work-items/<id>`` gives the
item's ``storyDetail``, ``links``, ``history`` and ``choices``, and one
function, ``library.work_item_choices.work_item_choices``, computes the lists
of ``choices`` from the sources Core's own validation uses.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.utils import timezone

from library.work_item_choices import work_item_choices
from tests.test_library_app_support import lib
from tests.test_library_work_item import (
    PROJECT, history_of, new_decision, new_item, person, read_item, set_status,
)
from workitems import assignment, project_config, registry, status_vocabulary, store
from workitems.models import AccessLog, WorkItem

__all__ = ['lib']

RECORD_KEYS = {'storyDetail', 'links', 'history', 'choices'}
STORY_FIELDS = {
    'behavior': 'It does one thing.',
    'acceptanceCriteria': 'The thing is done.',
    'constraints': 'No new table.',
    'edgeCases': 'An empty list.',
    'outOfScope': 'Everything else.',
    'valueHypothesis': 'People save time.',
    'testMeasurement': 'Minutes per item.',
}
NOT_DONE = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress',
            'needs-clarification', 'in-review', 'cancelled', 'failed']


def body_of(client, item_id: str) -> dict:
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    return response.json()


def put_status(item_id: str, status: str) -> None:
    """Sets a status without the store's rules, to give a link's other end a
    status of its own."""
    WorkItem.objects.filter(pk=item_id).update(status=status)


def user(username: str, *, active: bool = True, assignable: bool = True) -> None:
    account = get_user_model().objects.create_user(username, password='unused-password', is_active=active)
    if assignable:
        group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
        account.groups.add(group)


@pytest.fixture
def unoffered_agent(settings, tmp_path):
    """The project names an agent that no installed module offers."""
    path = tmp_path / 'projects-unoffered.json'
    path.write_text(json.dumps({'projects': [
        {'name': PROJECT, 'jiraProjectKey': 'TP', 'agents': ['backend-agent', 'no-module-offers-this-agent']}]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


# ------------------------------------------------------------------- REQ-01

def test_req01_a_story_gives_its_fields_its_links_both_ways_and_its_history_in_order(lib):
    alice = person()
    story = new_item(type='story', storyDetail=STORY_FIELDS)
    blocker = new_item(displayName='the blocker')
    blocked = new_item(displayName='the blocked item')
    related = new_item(displayName='the related item')
    gone = new_item(displayName='the deleted item')
    store.create_link(blocker, story, 'blocks', actor='tester')
    store.create_link(story, blocked, 'blocks', actor='tester')
    store.create_link(story, related, 'relates-to', actor='tester')
    store.create_link(gone, story, 'relates-to', actor='tester')
    put_status(blocker, 'in-progress')
    put_status(blocked, 'waiting-on-dependency')
    put_status(related, 'ready')
    WorkItem.objects.filter(pk=gone).update(deleted_at=timezone.now())

    body = body_of(alice, story)

    assert body['storyDetail'] == {
        'work_item_id': story,
        'behavior': 'It does one thing.',
        'acceptance_criteria': 'The thing is done.',
        'constraints': 'No new table.',
        'edge_cases': 'An empty list.',
        'out_of_scope': 'Everything else.',
        'value_hypothesis': 'People save time.',
        'test_measurement': 'Minutes per item.',
    }
    links = sorted(body['links'], key=lambda link: link['item']['display_name'])
    assert [(link['linkType'], link['direction'], link['item']) for link in links] == [
        ('blocks', 'from', {'id': blocked, 'display_name': 'the blocked item', 'status': 'waiting-on-dependency'}),
        ('blocks', 'to', {'id': blocker, 'display_name': 'the blocker', 'status': 'in-progress'}),
        ('relates-to', 'from', {'id': related, 'display_name': 'the related item', 'status': 'ready'}),
    ]
    assert all(set(link) == {'id', 'linkType', 'direction', 'item'} for link in links)
    assert len({link['id'] for link in links}) == 3

    history = body['history']
    assert history == history_of(story)
    assert [row['occurred_at'] for row in history] == sorted(row['occurred_at'] for row in history)
    assert history[0]['field'] == 'status' and history[0]['new_value'] == 'proposed'
    assert [row['new_value'] for row in history if row['field'] == 'work_item_link'] == [
        f'blocks:{blocker}', f'relates-to:{gone}']


def test_req01_an_item_that_is_no_story_has_no_story_detail(lib):
    assert body_of(person(), new_item())['storyDetail'] is None


def test_req01_the_list_of_work_items_holds_none_of_the_four_keys(lib):
    alice = person()
    story = new_item(type='story', storyDetail=STORY_FIELDS)
    store.create_link(new_item(), story, 'blocks', actor='tester')
    entries = alice.get('/api/work-items').json()
    assert entries and all(not RECORD_KEYS & set(entry) for entry in entries)


def test_req01_a_read_with_links_and_history_writes_one_access_log_row(lib):
    alice = person()
    story = new_item(type='story', storyDetail=STORY_FIELDS)
    store.create_link(new_item(), story, 'blocks', actor='tester')
    AccessLog.objects.all().delete()
    assert read_item(alice, story).status_code == 200
    assert [(r.operation, str(r.work_item_id), r.actor) for r in AccessLog.objects.all()] == [
        ('getWorkItem', story, 'alice')]


# ------------------------------------------------------------------- REQ-02

def test_req02_a_story_leaves_out_every_status_whose_baseline_is_done_and_a_release_every_status(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'being-tried', 'in-progress')
    story = new_item(type='story')
    task = new_item()

    story_statuses = body_of(alice, story)['choices']['statuses']
    task_statuses = body_of(alice, task)['choices']['statuses']

    assert story_statuses == [*NOT_DONE, 'being-tried']
    assert task_statuses == [*status_vocabulary.MINIMUM_STATUSES, 'being-tried', 'shipped']
    assert work_item_choices(PROJECT, 'release')['statuses'] == []


def test_req02_people_are_the_active_members_of_the_group_by_name(lib):
    alice = person()
    user('zoe')
    user('bob')
    user('inactive-member', active=False)
    user('outsider', assignable=False)
    assert body_of(alice, new_item())['choices']['people'] == ['alice', 'bob', 'zoe']


def test_req02_an_agent_that_no_installed_module_offers_is_absent(lib, unoffered_agent):
    alice = person()
    assert body_of(alice, new_item())['choices']['agents'] == ['backend-agent']


def test_req02_the_link_types_are_those_a_person_may_choose(lib):
    assert body_of(person(), new_item())['choices']['linkTypes'] == ['blocks', 'relates-to']


def test_req02_an_open_decision_has_no_choices_and_a_closed_one_has_them(lib):
    alice = person()
    decision, _ = new_decision()
    body = body_of(alice, decision)
    assert body['decision'] == 'open' and body['choices'] is None
    set_status(decision, 'cancelled')
    body = body_of(alice, decision)
    assert body['decision'] == 'closed'
    # Decision and Approval Types REQ-10: a decision takes no agent.
    assert body['choices'] == work_item_choices(PROJECT, 'decision') and body['choices']['agents'] == []


def test_req02_core_accepts_every_offered_status_agent_and_person(lib):
    alice = person()
    user('bob')
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'being-tried', 'in-progress')
    choices = body_of(alice, new_item())['choices']
    custom = project_config.get_custom_statuses(PROJECT)

    assert choices['statuses'] and choices['agents'] and choices['people']
    for status in choices['statuses']:
        assert status_vocabulary.validate_status(status, custom)['ok'], status
    for agent in choices['agents']:
        assert assignment.validate_assignment(PROJECT, agent)['ok'], agent
    for username in choices['people']:
        assert assignment.validate_assignment(PROJECT, username=username)['ok'], username


def test_req02_the_function_takes_a_project_and_a_type_and_needs_no_item(lib):
    person()
    choices = work_item_choices(PROJECT, 'story')
    assert set(choices) == {'statuses', 'agents', 'people', 'linkTypes'}
    assert choices['statuses'] == NOT_DONE
    assert choices['people'] == ['alice']

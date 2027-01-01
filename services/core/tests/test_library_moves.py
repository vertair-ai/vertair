"""
Work-item paths REQ-12, REQ-14 and REQ-16: the layout in
``workitems/move_paths.py`` and the read ``GET /api/work-item-moves``
(``library/moves.py``), through Core's real URL conf and middleware.

The order of each path below is typed a second time from REQ-14 and is never
read from the layout.
"""

from __future__ import annotations

import dataclasses
import json

import pytest
from django.apps import apps
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from tests.test_library_app_support import AGENT, bearer, csrf, issue, person
from workitems import move_paths, moves

URL = '/api/work-item-moves'


def _steps(path: dict) -> list:
    """A path's steps as short texts: a status, a move and an event."""
    texts = []
    for step in path['steps']:
        if step['type'] == 'status':
            texts.append('/'.join(step['statuses']) + (' (waits)' if step['waits_for_person'] else ''))
        elif step['type'] == 'event':
            texts.append('event: ' + step['name'])
        else:
            texts.append(', '.join(f"{m['id']} {m['from']}>{m['to']}" for m in step['moves']))
    return texts


def _exceptions(path: dict) -> list:
    return [('event: ' + e['name']) if e['type'] == 'event' else f"{e['id']} {e['from']}>{e['to']}"
            for e in path['exceptions']]


BUILD = ['event: Development', 'event: The checks', 'event: The merge', 'event: Beta']

# REQ-14, typed again.
EXPECTED_PATHS = [
    ('story', 'Story', 'Stories', 'A person accepts it', None, [
        'proposed (waits)', 'hand-story proposed>ready', 'ready', 'work-started ready>in-progress', 'in-progress',
        'event: The split into parts', 'event: The work on the parts', 'event: Beta', 'event: The story check',
        'story-check-passed in-progress>in-review, story-parts-finished in-progress>in-review, '
        'work-on-beta in-progress>in-review',
        'in-review (waits)', 'story-accepted in-review>done', 'done',
    ], ['story-rejected in-review>in-progress', 'correction-prepared proposed>ready']),
    ('part', 'Part of a story', 'Parts of a story', 'It closes itself when it runs on Beta', None, [
        'proposed/waiting-on-dependency',
        'split-off proposed>ready, blockers-finished waiting-on-dependency>ready',
        'ready', 'work-started ready>in-progress', 'in-progress', *BUILD, 'part-on-beta in-progress>done', 'done',
    ], ['draft-finished any status>done', 'parts-finished any status>done']),
    ('task', 'Task or bug', 'Tasks and bugs', 'It waits at "in-review" until a person closes it',
     'Every type without a path of its own moves this way too.', [
         'proposed (waits)', 'hand-task proposed>ready', 'ready', 'work-started ready>in-progress', 'in-progress',
         *BUILD, 'work-on-beta in-progress>in-review', 'in-review (waits)', 'hand-task in-review>done', 'done',
     ], ['draft-finished any status>done', 'draft-sent-back done>ready', 'draft-answered any open status>done',
         'parts-finished any status>done', 'decision-answer-recorded proposed>ready', 'event: An audit']),
    ('release', 'Release', 'Releases', 'A person approves it, and production follows', None, [
        'proposed (waits)', 'release-requested proposed>in-progress', 'in-progress',
        'event: The build of the candidate', 'candidate-built in-progress>in-review', 'in-review (waits)',
        'event: The release check', 'release-approved in-review>done', 'done', 'event: Production',
    ], ['candidate-refused in-progress>proposed', 'release-cancelled any status>cancelled',
        'check-run-again failed>ready']),
    ('decision', 'Decision', 'Decisions',
     'The person marks it done, or Vertair closes it once the answer is recorded', None, [
         'ready (waits)', 'event: The answer and its record',
         'decision-marked-done ready>done, decision-closed ready>done', 'done',
     ], ['parts-finished any status>done', 'decision-sent-back any open status>needs-clarification',
         'decision-put-again any open status>cancelled', 'decision-answered needs-clarification>ready']),
    ('approval', 'Approval', 'Approvals', 'The person approves it or sends it back', None, [
        'ready (waits)', 'approval-given ready>done, approval-sent-back ready>cancelled', 'done/cancelled',
    ], []),
]

# REQ-16, typed again: name, waits for a person, moves, way back.
EXPECTED_GROUPS = [
    ('Waiting for another item', False, ['blocker-ended'], ['blockers-finished']),
    ('A question to a person', True, ['agent-asks', 'work-stuck', 'split-refused'],
     ['work-resumed', 'corrections-go-on', 'hand-story', 'hand-part', 'hand-task']),
    ('A usage limit', False, ['usage-limit'], ['work-started']),
    ('A failure', False, ['work-failed'], []),
    ('A cancellation', False, ['work-stopped', 'hand-story', 'hand-part', 'hand-task'], []),
]


def _every_id(answer: dict) -> set:
    """Every row id that the paths and the groups of an answer name."""
    found = set()
    for path in answer['paths']:
        for part in path['steps'] + path['exceptions']:
            if part['type'] == 'moves':
                found |= {m['id'] for m in part['moves']}
            elif part['type'] == 'move':
                found.add(part['id'])
            elif part['type'] == 'event':
                found |= set(part['moves'])
    for group in answer['on_the_way']['groups']:
        found |= set(group['moves']) | set(group['way_back'])
    return found


# ------------------------------------------------------------------ the layout

def test_the_layout_names_no_id_that_the_table_does_not_have():
    assert move_paths.unknown_ids() == []


def test_each_path_has_the_order_of_req14():
    paths = move_paths.drawing()['paths']
    assert [p['id'] for p in paths] == [e[0] for e in EXPECTED_PATHS]
    for path, (pid, name, items, ends, note, steps, exceptions) in zip(paths, EXPECTED_PATHS):
        assert (path['name'], path['items'], path['ends'], path['note']) == (name, items, ends, note), pid
        assert _steps(path) == steps, pid
        assert _exceptions(path) == exceptions, pid


def test_the_events_carry_their_texts_and_the_rows_of_req15():
    events = {}
    for path in move_paths.drawing()['paths']:
        for part in path['steps'] + path['exceptions']:
            if part['type'] == 'event':
                events[part['name']] = part
    assert len(events) == 12
    assert events['The merge']['text'] == 'The change is merged. This changes no status.'
    checks = ['check-prepared', 'check-finished', 'check-not-needed', 'check-tried-again', 'check-too-late']
    assert events['The checks']['moves'] == checks
    assert events['The story check']['moves'] == checks
    assert events['The release check']['moves'] == [
        'check-prepared', 'check-finished', 'check-not-needed', 'check-too-late', 'check-run-again']
    assert events['An audit']['moves'] == ['pass-recorded', 'pass-refused', 'audit-passed']
    assert events['Production']['moves'] == []


def test_the_groups_of_req16():
    on_the_way = move_paths.drawing()['on_the_way']
    assert on_the_way['sentence'] == ('This can happen to stories, parts of a story, tasks and bugs. '
                                      'A release and a decision can also wait for another item.')
    groups = on_the_way['groups']
    assert [(g['name'], g['waits_for_person'], g['moves'], g['way_back']) for g in groups] == EXPECTED_GROUPS
    texts = {g['name']: g['way_back_text'] for g in groups}
    assert texts['A usage limit'] == 'Vertair starts the work again by itself.'
    assert texts['A failure'] == 'A person sets "ready", and the work starts again.'
    assert texts['A cancellation'] == 'A person can set "ready" again.'
    waiting = groups[0]['starts']
    start = next(s for s in moves.STARTS if 'waiting-on-dependency' in s.statuses)
    assert len(waiting) == 1 and waiting[0].endswith(start.sentence)


def test_each_row_carries_its_sentences_for_each_kind():
    answer = move_paths.drawing()
    rows = {row['id']: row for row in answer['moves']}
    row = rows['blockers-finished']
    assert row['maker'] == 'Vertair itself'
    assert row['from'] == '"waiting-on-dependency"' and row['to'] == '"ready"'
    assert set(row['conditions']) == set(row['kinds'])
    assert row['conditions']['story'] == ['Another item that blocks this one is not done yet.']
    assert row['full_sentence'] == moves.full_sentence(next(m for m in moves.MOVES if m.id == 'blockers-finished'))
    assert rows['parts-finished']['conditions']['decision'][-1].startswith('A decision that went back')
    assert rows['draft-answered']['conditions'] == {'task': []}
    assert [k['id'] for k in answer['kinds']] == list(moves.KINDS)


# ------------------------------------------------------------------ the table changes

def test_an_added_row_stands_in_moves(monkeypatch):
    extra = moves.Move('an-extra-row', ('task',), ('ready',), 'failed', moves.VERTAIR, 'An extra row.')
    monkeypatch.setattr(moves, 'MOVES', moves.MOVES + (extra,))
    answer = move_paths.drawing()
    assert len(answer['moves']) == len(moves.MOVES)
    assert answer['moves'][-1]['id'] == 'an-extra-row'
    assert answer['moves'][-1]['full_sentence'].endswith('An extra row.')
    assert move_paths.unknown_ids() == []


def test_a_row_that_is_taken_out_is_gone_from_moves_its_path_and_its_group(monkeypatch):
    before = move_paths.drawing()
    assert 'work-started' in _every_id(before)
    monkeypatch.setattr(moves, 'MOVES', tuple(m for m in moves.MOVES if m.id != 'work-started'))
    answer = move_paths.drawing()
    assert 'work-started' not in {row['id'] for row in answer['moves']}
    assert 'work-started' not in _every_id(answer)
    usage = next(g for g in answer['on_the_way']['groups'] if g['name'] == 'A usage limit')
    assert usage['way_back'] == []
    story = answer['paths'][0]
    # The step that held only this move is left out; the statuses stay.
    assert _steps(story)[:4] == ['proposed (waits)', 'hand-story proposed>ready', 'ready', 'in-progress']
    assert len(story['steps']) == len(before['paths'][0]['steps']) - 1
    assert move_paths.unknown_ids() == ['work-started']


def test_a_row_of_an_event_that_is_taken_out_leaves_the_event(monkeypatch):
    monkeypatch.setattr(moves, 'MOVES', tuple(m for m in moves.MOVES if m.id != 'pass-refused'))
    task = next(p for p in move_paths.drawing()['paths'] if p['id'] == 'task')
    audit = next(e for e in task['exceptions'] if e['type'] == 'event')
    assert audit['moves'] == ['pass-recorded', 'audit-passed']


# ------------------------------------------------------------------ the route

def test_req12_the_answer_holds_every_row_of_the_table(db):
    response = person().get(URL)
    assert response.status_code == 200, response.content
    answer = response.json()
    assert len(answer['moves']) == len(moves.MOVES)
    assert [row['id'] for row in answer['moves']] == [m.id for m in moves.MOVES]
    assert len(answer['starts']) == len(moves.STARTS)
    assert len(answer['paths']) == 6 and len(answer['on_the_way']['groups']) == 5


def test_req12_a_row_added_to_the_table_stands_in_the_next_answer_and_one_taken_out_does_not(db, monkeypatch):
    client = person()
    extra = moves.Move('an-extra-row', ('task',), ('ready',), 'failed', moves.VERTAIR, 'An extra row.')
    monkeypatch.setattr(moves, 'MOVES', moves.MOVES + (extra,))
    assert 'an-extra-row' in {row['id'] for row in client.get(URL).json()['moves']}
    monkeypatch.setattr(moves, 'MOVES', tuple(m for m in moves.MOVES if m.id not in ('an-extra-row', 'hand-task')))
    answer = client.get(URL).json()
    assert {'an-extra-row', 'hand-task'}.isdisjoint({row['id'] for row in answer['moves']})
    assert 'hand-task' not in _every_id(answer)


def test_req12_a_caller_who_is_not_signed_in_gets_401(db):
    response = Client().get(URL)
    assert response.status_code == 401
    assert 'login' in response.json()


def test_req12_a_post_gets_405_and_every_other_method_too(db):
    client = person()
    token = csrf(client)
    assert client.post(URL, headers={'X-CSRFToken': token}).status_code == 405
    for method in ('put', 'patch', 'delete'):
        response = getattr(client, method)(URL, headers={'X-CSRFToken': token})
        assert response.status_code == 405, method
        assert response['Allow'] == 'GET'


def test_an_agent_token_is_refused(db):
    assert Client().get(URL, headers=bearer(issue(AGENT).token)).status_code == 403


def test_req12_the_read_changes_no_row_of_any_table_and_starts_no_agent(db, redis_client):
    client = person()
    models = apps.get_models()
    counts = {model: model._base_manager.count() for model in models}
    with CaptureQueriesContext(connection) as queries:
        assert client.get(URL).status_code == 200
    written = [q['sql'] for q in queries.captured_queries
               if q['sql'].lstrip().upper().startswith(('INSERT', 'UPDATE', 'DELETE'))]
    assert written == []
    assert {model: model._base_manager.count() for model in models} == counts
    assert redis_client.keys('*') == []


def test_the_text_of_the_answer_names_no_function_and_no_path_of_a_file(db):
    answer = person().get(URL).json()
    text = json.dumps(answer)
    assert '.py' not in text and 'services/' not in text
    for condition in moves.CONDITIONS:
        for function in condition.functions:
            assert function not in text, function
            # A plain word such as "done" may stand in a sentence; a name of a function with "_" may not.
            last = function.rsplit('.', 1)[-1]
            if '_' in last:
                assert last not in text, function
    for name in ('drawing', 'unknown_ids', 'move_paths', 'workitems.', 'library.'):
        assert name not in text, name


def test_no_layout_record_repeats_a_sentence_of_a_row():
    sentences = {m.sentence for m in moves.MOVES} | {c.sentence for c in moves.CONDITIONS}
    layout = [move_paths.EVENT_TEXTS, move_paths.PATHS, move_paths.GROUPS]
    text = repr(layout) + repr([dataclasses.asdict(g) for g in move_paths.GROUPS])
    for sentence in sentences:
        assert sentence not in text, sentence

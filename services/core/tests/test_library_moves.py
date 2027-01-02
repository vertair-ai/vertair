"""
Work-item paths REQ-12, REQ-14 and REQ-16, and the gates of the lifecycle
(R19-R22): the layout in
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
            texts.append('/'.join(step['statuses']) + (' (waits)' if step['waits_for_person'] else '')
                         + _gate_text(step['gate']))
        elif step['type'] == 'event':
            texts.append('event: ' + step['name'])
        else:
            texts.append(', '.join(f"{m['id']} {m['from']}>{m['to']}" for m in step['moves']))
    return texts


def _gate_text(gate) -> str:
    if gate is None:
        return ''
    ends = [f"{gate[end]['id']} {gate[end]['from']}>{gate[end]['to']}" for end in ('pass', 'fail')]
    return f" gate: {gate['decides']} | {ends[0]} | {ends[1]} | {gate['words']}"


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
        'in-review (waits) gate: A person | story-accepted in-review>done | story-rejected in-review>in-progress | '
        'Returns to in-progress.',
        'story-accepted in-review>done', 'done',
    ], ['story-rejected in-review>in-progress', 'correction-prepared proposed>ready']),
    ('part', 'Part of a story', 'Parts of a story', 'It closes itself when it runs on Beta', None, [
        'proposed/waiting-on-dependency',
        'split-off proposed>ready, blockers-finished waiting-on-dependency>ready',
        'ready', 'work-started ready>in-progress', 'in-progress', *BUILD, 'part-on-beta in-progress>done', 'done',
    ], ['draft-finished any status>done', 'parts-finished any status>done']),
    ('task', 'Task or bug', 'Tasks and bugs', 'It waits at "in-review" until a person closes it',
     'Every type without a path of its own moves this way too.', [
         'proposed (waits)', 'hand-task proposed>ready', 'ready', 'work-started ready>in-progress', 'in-progress',
         *BUILD, 'work-on-beta in-progress>in-review',
         'in-review (waits) gate: A person | hand-task in-review>done | hand-task in-review>in-progress | '
         'Returns to in-progress.',
         'hand-task in-review>done', 'done',
     ], ['draft-finished any status>done', 'draft-sent-back done>ready', 'draft-answered any open status>done',
         'parts-finished any status>done', 'decision-answer-recorded proposed>ready', 'event: An audit']),
    ('release', 'Release', 'Releases', 'A person approves it, and production follows', None, [
        'proposed (waits)', 'release-requested proposed>in-progress', 'in-progress',
        'event: The build of the candidate', 'candidate-built in-progress>in-review',
        'in-review (waits) gate: A person | release-approved in-review>done | release-cancelled in-review>cancelled | '
        'Ends at cancelled. A new item starts at proposed.',
        'event: The release check', 'release-approved in-review>done', 'done', 'event: Production',
    ], ['candidate-refused in-progress>proposed', 'release-cancelled any status>cancelled',
        'check-run-again failed>ready']),
    ('decision', 'Decision', 'Decisions',
     'The person marks it done, or Vertair closes it once the answer is recorded', None, [
         'ready (waits)', 'decision-answered ready>in-progress', 'in-progress', 'event: The record of the answer',
         'decision-marked-done in-progress>done, decision-closed in-progress>done', 'done',
     ], ['decision-sent-back any open status>needs-clarification',
         'decision-put-again any open status>cancelled']),
    ('approval', 'Approval', 'Approvals', 'The person approves it or sends it back', None, [
        'ready (waits) gate: A person | approval-given ready>done | approval-sent-back ready>cancelled | '
        'Ends at cancelled. A new item starts at ready.',
        'approval-given ready>done, approval-sent-back ready>cancelled', 'done/cancelled',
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
            elif part['type'] == 'status' and part['gate'] is not None:
                found |= {part['gate']['pass']['id'], part['gate']['fail']['id']}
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
    assert rows['decision-closed']['conditions']['decision'][-1].startswith('A decision that went back')
    assert rows['draft-answered']['conditions'] == {'task': []}
    assert [k['id'] for k in answer['kinds']] == list(moves.KINDS)


# ------------------------------------------------------------------ the gates

# R19-R21, typed again: path, status, pass, fail, returns to, ends at, words.
EXPECTED_GATES = [
    ('story', ['in-review'], {'id': 'story-accepted', 'from': 'in-review', 'to': 'done'},
     {'id': 'story-rejected', 'from': 'in-review', 'to': 'in-progress'},
     'in-progress', None, 'Returns to in-progress.'),
    ('task', ['in-review'], {'id': 'hand-task', 'from': 'in-review', 'to': 'done'},
     {'id': 'hand-task', 'from': 'in-review', 'to': 'in-progress'},
     'in-progress', None, 'Returns to in-progress.'),
    ('release', ['in-review'], {'id': 'release-approved', 'from': 'in-review', 'to': 'done'},
     {'id': 'release-cancelled', 'from': 'in-review', 'to': 'cancelled'},
     'proposed', 'cancelled', 'Ends at cancelled. A new item starts at proposed.'),
    ('approval', ['ready'], {'id': 'approval-given', 'from': 'ready', 'to': 'done'},
     {'id': 'approval-sent-back', 'from': 'ready', 'to': 'cancelled'},
     'ready', 'cancelled', 'Ends at cancelled. A new item starts at ready.'),
]


def _gates(answer: dict) -> list:
    """Every status step of the answer that has a gate, with the id of its path."""
    return [(path['id'], step) for path in answer['paths'] for step in path['steps']
            if step['type'] == 'status' and step['gate'] is not None]


def _gate_of(answer: dict, path_id: str):
    return next((step['gate'] for pid, step in _gates(answer) if pid == path_id), None)


def _with_gate(path_id: str, gate) -> tuple:
    """``PATHS`` with the gate of one path replaced."""
    paths = []
    for path in move_paths.PATHS:
        if path.id == path_id:
            steps = tuple(dataclasses.replace(part, gate=gate)
                          if isinstance(part, move_paths.Status) and part.gate is not None else part
                          for part in path.steps)
            path = dataclasses.replace(path, steps=steps)
        paths.append(path)
    return tuple(paths)


def test_the_four_gates_are_those_of_the_table_and_no_other_status_has_one():
    gates = _gates(move_paths.drawing())
    assert [(pid, step['statuses'], step['gate']['pass'], step['gate']['fail'], step['gate']['returns_to'],
             step['gate']['ends_at'], step['gate']['words']) for pid, step in gates] == EXPECTED_GATES
    for _, step in gates:
        assert set(step['gate']) == {'decides', 'pass', 'fail', 'returns_to', 'ends_at', 'words'}
        assert step['gate']['decides'] == 'A person'
        assert step['waits_for_person']


def test_a_gate_with_an_unknown_id_is_found_by_unknown_ids(monkeypatch):
    gate = move_paths.Gate(move_paths.Step('story-accepted'), move_paths.Step('no-such-move'))
    monkeypatch.setattr(move_paths, 'PATHS', _with_gate('story', gate))
    assert move_paths.unknown_ids() == ['no-such-move']
    # The read leaves that gate out and still answers.
    answer = move_paths.drawing()
    assert _gate_of(answer, 'story') is None
    assert [pid for pid, _ in _gates(answer)] == ['task', 'release', 'approval']


def test_a_gate_whose_fail_row_is_taken_out_is_null_and_the_answer_still_comes(db, monkeypatch):
    monkeypatch.setattr(moves, 'MOVES', tuple(m for m in moves.MOVES if m.id != 'story-rejected'))
    response = person().get(URL)
    assert response.status_code == 200, response.content
    answer = response.json()
    review = next(step for step in answer['paths'][0]['steps']
                  if step['type'] == 'status' and step['statuses'] == ['in-review'])
    assert review['gate'] is None
    assert [pid for pid, _ in _gates(answer)] == ['task', 'release', 'approval']
    assert 'story-rejected' not in _every_id(answer)
    assert move_paths.unknown_ids() == ['story-rejected']


def test_a8_a_changed_sentence_or_next_status_of_a_fail_move_changes_the_answer_and_not_the_layout(monkeypatch):
    layout = repr(move_paths.PATHS)
    before = move_paths.drawing()

    def changed(**fields):
        return tuple(dataclasses.replace(m, **fields) if m.id == 'story-rejected' else m for m in moves.MOVES)

    monkeypatch.setattr(moves, 'MOVES', changed(sentence='A person refuses the story.'))
    answer = move_paths.drawing()
    row = next(r for r in answer['moves'] if r['id'] == 'story-rejected')
    assert row['sentence'] == 'A person refuses the story.'
    assert answer != before
    # The gate holds no sentence: the interface finds it by id in ``moves``.
    assert _gate_of(answer, 'story') == _gate_of(before, 'story')

    monkeypatch.setattr(moves, 'MOVES', changed(to='cancelled'))
    gate = _gate_of(move_paths.drawing(), 'story')
    assert gate['fail'] == {'id': 'story-rejected', 'from': 'in-review', 'to': 'cancelled'}
    assert (gate['returns_to'], gate['ends_at'], gate['words']) == (
        'proposed', 'cancelled', 'Ends at cancelled. A new item starts at proposed.')
    assert repr(move_paths.PATHS) == layout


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

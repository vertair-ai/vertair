"""
Document UI Improvement REQ-13 — Core's readers of headings drop a comment's
marker.

A comment can stand in a heading: its marker ``[💬](#md-thread-…)``, or
``[✅](#md-thread-…)`` once resolved, goes to the end of the heading's text,
before closing ``#`` signs. Each of Core's three readers of headings — the
first heading of ``library.features``, the sections of
``library.content_hints`` and the requirements of ``library.reshape_draft`` —
reads the same heading with and without the marker. These tests call functions
of text and use no database.
"""

from __future__ import annotations

import pytest

from artifacts.models import PRD_TYPE, SOURCE_UPLOAD, Artifact
from library import content_hints, documents_by_status, features, reshape_draft
from library.threads import strip_markers

OPEN = '[💬](#md-thread-a1b2)'
RESOLVED = '[✅](#md-thread-c3d4)'


# --- strip_markers -------------------------------------------------------

@pytest.mark.parametrize('text, expected', [
    (f'Scope{OPEN}', 'Scope'),
    (f'Scope{RESOLVED}', 'Scope'),
    (f'Scope \t{OPEN}', 'Scope'),
    (f'Scope{OPEN} ##', 'Scope ##'),
    (f'Sc{OPEN}ope{RESOLVED}', 'Scope'),
    (f' {OPEN}', ''),
    ('Scope', 'Scope'),
    # Not a marker: another sign, another target, or a space in the target.
    ('Scope[x](#md-thread-a1b2)', 'Scope[x](#md-thread-a1b2)'),
    ('Scope[💬](#other-a1b2)', 'Scope[💬](#other-a1b2)'),
    ('Scope[💬](#md-thread-a b)', 'Scope[💬](#md-thread-a b)'),
])
def test_strip_markers_drops_each_marker_and_the_spaces_in_front_only(text, expected):
    assert strip_markers(text) == expected


def _forms(level: str, text: str) -> list[str]:
    """The four cases of each reader: an open marker, a resolved marker, a
    marker before closing ``#`` signs, and no marker."""
    return [
        f'{level} {text}{OPEN}',
        f'{level} {text}{RESOLVED}',
        f'{level} {text}{OPEN} {level}',
        f'{level} {text}',
    ]


def _plain(line: str) -> str:
    return line.replace(OPEN, '').replace(RESOLVED, '')


# --- features._first_heading ---------------------------------------------

@pytest.mark.parametrize('line', _forms('#', 'Vertair — Story gate'))
def test_the_first_heading_reads_the_same_with_and_without_a_marker(line):
    text = f'{line}\n\nText.\n'
    assert features._first_heading(text) == features._first_heading(f'{_plain(line)}\n\nText.\n')
    assert features._first_heading(text) == 'Vertair — Story gate'


def test_a_first_heading_that_holds_only_a_marker_counts_as_empty():
    assert features._first_heading(f'# {OPEN}\n\nText.\n') is None


def test_the_title_in_the_list_by_status_has_no_marker():
    record = Artifact(source=SOURCE_UPLOAD, original_filename='gate.md', document_type_id=PRD_TYPE)
    plain = documents_by_status._title(record, '# Vertair — Story gate\n\nText.\n')
    marked = documents_by_status._title(record, f'# Vertair — Story gate{OPEN}\n\nText.\n')
    assert marked == plain == 'Story gate'
    assert features._feature_name(f'# Feature: Story gate{RESOLVED} #\n', 'features/gate.md') == \
        features._feature_name('# Feature: Story gate\n', 'features/gate.md')


# --- content_hints._headings ---------------------------------------------

@pytest.mark.parametrize('line', _forms('##', '2. Scope'))
def test_a_section_heading_reads_the_same_with_and_without_a_marker(line):
    assert content_hints._headings([line]) == content_hints._headings([_plain(line)])
    assert content_hints._headings([line]) == [(0, 2, 'Scope')]


def test_a_section_heading_that_holds_only_a_marker_counts_as_empty():
    assert content_hints._headings([f'## {OPEN}']) == [(0, 2, '')]


def test_the_check_for_required_sections_finds_a_section_with_a_marker():
    names = ['Goals', 'Problem']
    plain = '# PRD\n\n## Goals\n\nShip it.\n\n## Problem\n\n'
    marked = f'# PRD\n\n## Goals{OPEN}\n\nShip it.\n\n## Problem{RESOLVED} ##\n\n'
    expected = [{'section': 'Problem', 'problem': 'empty'}]
    assert content_hints.section_problems(plain, names) == expected
    assert content_hints.section_problems(marked, names) == expected


# --- reshape_draft._headings ---------------------------------------------

@pytest.mark.parametrize('line', _forms('###', 'REQ-04 — Billing'))
def test_a_requirement_heading_reads_the_same_with_and_without_a_marker(line):
    text = f'# Billing\n\n{line}\n\nText.\n'
    assert reshape_draft._headings(text) == reshape_draft._headings(f'# Billing\n\n{_plain(line)}\n\nText.\n')
    assert reshape_draft._headings(text)[1][2].startswith('REQ-04 — Billing')
    assert reshape_draft.numbered(text) == {4}


def test_a_requirement_heading_that_holds_only_a_marker_counts_as_empty():
    assert reshape_draft._headings(f'### {OPEN}\n') == [(0, 3, '')]


def test_the_section_of_old_requirements_is_found_with_a_marker():
    table = ('| Old specification | Requirement | Where it went | Reason and PRD passage |\n'
             '| --- | --- | --- | --- |\n')
    plain = f'# New\n\n## {reshape_draft.SECTION_HEADING}\n\n{table}'
    marked = f'# New\n\n## {reshape_draft.SECTION_HEADING}{OPEN}\n\n{table}'
    old = {'old.md': '# Old\n\n### REQ-01 — One\n\nText.\n'}
    assert reshape_draft.compare(old, {'new.md': marked}).problems == \
        reshape_draft.compare(old, {'new.md': plain}).problems

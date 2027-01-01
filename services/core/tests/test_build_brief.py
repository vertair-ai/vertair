"""
Reshape Features REQ-14: the functions of text of ``library.build_brief``,
which read a build brief's coverage and its approval. They read no file and
no database, so these tests give them text.

The approval forms are those of the library's present briefs.
"""

from __future__ import annotations

import pytest

from library.build_brief import approval, covered_paths

BRIEF = 'strategy/prds/work-in-the-ui/build-brief-reshape.md'


def fields(*rows: tuple[str, str], after: str = '## 1. Scope\n\nText.\n') -> str:
    table = '| Field | Value |\n| --- | --- |\n' + ''.join(f'| {name} | {value} |\n' for name, value in rows)
    return f'# A Build Brief\n\n{table}\n{after}'


def tracks(*cells: str, column: str = 'Specs and REQ ranges') -> str:
    rows = ''.join(f'| `feat/x-{n}` | {cell} | backend-agent |\n' for n, cell in enumerate(cells))
    return (f'# A Build Brief\n\n| Field | Value |\n| --- | --- |\n| Approved by | Ann |\n\n## 2. Tracks\n\n'
            f'| Branch | {column} | Builder |\n| --- | --- | --- |\n{rows}\n## 3. Contract\n')


# ------------------------------------------------------------ the approval

def test_req14_a_row_approved_by_with_a_name_approves_the_brief():
    assert approval(fields(('Approved by', 'Vertair Manager, December 30, 2026'))) == (
        'Vertair Manager, December 30, 2026')


@pytest.mark.parametrize('value', [
    'Not yet. The product owner answers decision 16 first.',
    '`<human>`',
    '<human>',
    '',
    '-',
    '\u2014',
    'Pending the audit',
    '**Not yet**',
])
def test_req14_a_row_approved_by_without_an_approval_does_not_approve_the_brief(value):
    assert approval(fields(('Approved by', value), ('Document status', 'Draft'))) is None


def test_req14_a_dash_approved_by_beside_an_approved_document_status_gives_the_status():
    text = fields(('Approved by', '\u2014'), ('Document status', 'Approved \u2014 by the coordinator, December 1'))
    assert approval(text) == 'Approved \u2014 by the coordinator, December 1'


def test_req14_a_row_status_that_starts_with_approved_by_approves_the_brief():
    assert approval(fields(('Status', 'Approved by the product owner'))) == 'Approved by the product owner'


def test_req14_a_line_status_in_bold_approves_the_brief():
    text = '# A Build Brief\n\n**Status:** Approved by Vertair Manager, December 2\n\n## 1. Scope\n'
    assert approval(text) == 'Approved by Vertair Manager, December 2'


def test_req14_a_line_document_status_approves_the_brief():
    assert approval('# Brief\n\nDocument status: `Approved`\n\n## 1\n') == 'Approved'


def test_req14_marks_of_bold_and_code_do_not_matter_in_either_value():
    assert approval(fields(('**Approved by**', '**Ann**'))) == 'Ann'
    assert approval(fields(('`Status`', '`Approved` today'))) == 'Approved today'


def test_req14_the_row_approved_by_comes_before_the_status():
    assert approval(fields(('Status', 'Approved'), ('Approved by', 'Ann'))) == 'Ann'


@pytest.mark.parametrize('status', ['Draft', 'In review', 'Not approved', ''])
def test_req14_a_status_that_does_not_start_with_approved_does_not_approve(status):
    assert approval(fields(('Status', status))) is None
    assert approval(f'# Brief\n\n**Status:** {status}\n') is None


def test_req14_only_the_header_counts():
    after = '## 1. Scope\n\n| Field | Value |\n| --- | --- |\n| Approved by | Ann |\n\n**Status:** Approved\n'
    assert approval(fields(('Approved by', 'Not yet'), after=after)) is None


def test_req14_a_heading_of_the_second_level_in_fenced_code_does_not_end_the_header():
    text = '# Brief\n\n```\n## Not a heading\n```\n\n| Field | Value |\n| --- | --- |\n| Approved by | Ann |\n'
    assert approval(text) == 'Ann'


def test_req14_a_heading_of_the_third_level_does_not_end_the_header():
    assert approval('# Brief\n\n### Notes\n\n**Status:** Approved\n\n## 1\n') == 'Approved'


def test_req14_an_approval_in_fenced_code_does_not_count():
    assert approval('# Brief\n\n```\n**Status:** Approved\n```\n\n## 1\n') is None


# ------------------------------------------------------------ the coverage

def test_req14_a_cell_of_the_column_covers_each_file_it_links_to_resolved_against_the_brief():
    text = tracks('[reshape-features.md](features/reshape-features.md) REQ-01 to REQ-14',
                  '[feature-view.md](features/feature-view.md#req-03) REQ-03, '
                  '[definition.md](../../v8.0/features/definition.md)')
    assert covered_paths(text, BRIEF) == [
        'strategy/prds/work-in-the-ui/features/reshape-features.md',
        'strategy/prds/work-in-the-ui/features/feature-view.md',
        'strategy/v8.0/features/definition.md',
    ]


def test_req14_a_file_linked_twice_is_covered_once_in_the_order_of_the_brief():
    text = tracks('[b](features/b.md) REQ-01', '[a](features/a.md), [b](features/b.md#req-02)')
    assert covered_paths(text, BRIEF) == ['strategy/prds/work-in-the-ui/features/b.md',
                                          'strategy/prds/work-in-the-ui/features/a.md']


def test_req14_a_brief_without_the_column_covers_nothing():
    assert covered_paths(tracks('[a](features/a.md)', column='Specs'), BRIEF) == []
    assert covered_paths('# Brief\n\n[a](features/a.md)\n', BRIEF) == []


def test_req14_a_column_without_a_link_covers_nothing():
    assert covered_paths(tracks('`features/a.md` REQ-01', 'features/b.md', 'None'), BRIEF) == []


def test_req14_a_link_to_a_list_of_bug_fixes_is_a_path_that_the_caller_sorts_out():
    # The type of a document is not known here: the path comes back, and the
    # caller finds that its record is no Feature Specification.
    assert covered_paths(tracks('[Bug fixes](../../bugs/BUG_FIXES.md) BF-001 to BF-004'), BRIEF) == [
        'strategy/bugs/BUG_FIXES.md']


def test_req14_a_link_with_a_scheme_an_image_or_outside_the_repository_covers_nothing():
    text = tracks('[a](https://example.com/features/a.md)', '![a](features/a.png)',
                  '[up](../../../../outside.md)', '[top](#req-01)')
    assert covered_paths(text, BRIEF) == []


def test_req14_a_link_in_another_column_covers_nothing():
    text = ('# Brief\n\n| Branch | Specs and REQ ranges | Notes |\n| --- | --- | --- |\n'
            '| x | REQ-01 | [a](features/a.md) |\n')
    assert covered_paths(text, BRIEF) == []


def test_req14_a_table_in_fenced_code_covers_nothing():
    text = '# Brief\n\n```\n| Branch | Specs and REQ ranges |\n| --- | --- |\n| x | [a](features/a.md) |\n```\n'
    assert covered_paths(text, BRIEF) == []


def test_req14_a_path_from_the_root_of_the_repository_is_kept():
    assert covered_paths(tracks('[a](/strategy/features/a.md)'), BRIEF) == ['strategy/features/a.md']

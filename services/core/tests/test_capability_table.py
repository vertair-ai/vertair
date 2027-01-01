"""
feature-view.md REQ-07 — a capability table is read by one rule.

`library.capability_table.read` is a function of text, so these tests use no
database: each passes a PRD's Markdown, its path and the Feature
Specifications Core knows, and reads what comes back. One test, or a group,
for each line of REQ-07's Acceptance list.
"""

from __future__ import annotations

import pytest

from library.capability_table import read

PRD = 'prds/work-in-the-ui/PRD.md'
HEADER = ('| Capability | Goals | Classification | Detailed specification |\n'
          '| --- | --- | --- | --- |\n')


def _table(*rows, header=HEADER):
    return '# PRD\n\n## Capabilities\n\n' + header + ''.join(f'| {" | ".join(r)} |\n' for r in rows) + '\n'


def _keys(result):
    return [entry['key_name'] for entry in result['planned']]


def _spec(path, governed=True):
    return {'path': path, 'governed': governed}


# -- a table with the columns in another order and with an extra column ---

def test_columns_in_another_order_with_an_extra_column():
    text = ('| **Detailed specification** | Owner | `Classification` | Capability (what) |\n'
            '|:---|---|:---:|---:|\n'
            '| [x](features/story-feature.md) | Core | Required | Story feature |\n')
    result = read(text, PRD, [])
    assert result['unreadable'] is None
    assert result['planned'] == [{'key_name': 'story-feature', 'name': 'Story feature',
                                  'paths': ['prds/work-in-the-ui/features/story-feature.md']}]


def test_header_letter_case_does_not_matter():
    text = ('| CAPABILITY | MoSCoW classification | detailed SPECIFICATION |\n'
            '|---|---|---|\n'
            '| Gate | required | `features/gate.md` |\n')
    assert _keys(read(text, PRD, [])) == ['gate']


# -- no table, two tables, a broken row: each not readable ----------------

def test_a_prd_with_no_table_is_not_readable():
    result = read('# PRD\n\nNo table here.\n', PRD, [])
    assert result['planned'] == []
    assert 'no capability table' in result['unreadable']


def test_a_prd_with_two_tables_is_not_readable():
    one = _table(('Gate', '', 'Required', '`features/gate.md`'))
    result = read(one + one, PRD, [])
    assert result['planned'] == []
    assert '2 capability tables' in result['unreadable']


def test_a_prd_with_a_broken_row_is_not_readable():
    text = _table(('Gate', '', 'Required', '`features/gate.md`'),
                  ('Broken', 'Required', '`features/broken.md`'))
    result = read(text, PRD, [])
    assert result['planned'] == []
    assert '3 cells' in result['unreadable'] and 'header has 4' in result['unreadable']


def test_another_table_beside_the_capability_table_does_not_count():
    text = ('| Field | Value |\n|---|---|\n| Status | Approved |\n\n'
            + _table(('Gate', '', 'Required', '`features/gate.md`')))
    result = read(text, PRD, [])
    assert result['unreadable'] is None
    assert _keys(result) == ['gate']


# -- classifications that are not planned ----------------------------------

def test_only_required_and_optional_are_planned():
    text = _table(
        ('Alpha', '', 'Candidate', '`features/alpha.md`'),
        ('Beta', '', 'Not built', '`features/beta.md`'),
        ('Gamma', '', 'Required (later)', '`features/gamma.md`'),
        ('Delta', '', '**REQUIRED**', '`features/delta.md`'),
        ('Epsilon', '', 'optional', '`features/epsilon.md`'),
    )
    assert _keys(read(text, PRD, [])) == ['delta', 'epsilon']


# -- the Stage column -------------------------------------------------------

STAGE_HEADER = ('| Capability | Goals | Classification | Stage | Detailed specification |\n'
                '|---|---|---|---|---|\n')


def test_stage_deferred_or_candidate_leaves_a_row_out_and_goals_are_not_read():
    text = _table(
        ('Later thing', '', 'Required', 'Deferred, no stage', '`features/later-thing.md`'),
        ('Candidate thing', '', 'Required', 'Assure 5 (candidate)', 'To be drafted'),
        ('Unbuilt thing', '', 'Required', 'Not built', 'To be drafted'),
        ('Goal thing', 'deferred to V11', 'Required', 'Assure 2', '`features/goal-thing.md`'),
        header=STAGE_HEADER,
    )
    result = read(text, 'prds/assure/PRD.md', [])
    assert result['unreadable'] is None
    assert result['planned'] == [{'key_name': 'goal-thing', 'name': 'Goal thing',
                                  'paths': ['prds/assure/features/goal-thing.md']}]


def test_stage_words_do_not_count_without_a_stage_column():
    text = _table(('Deferred thing', 'deferred', 'Required', 'not built, candidate'))
    assert _keys(read(text, PRD, [])) == ['deferred-thing']


def test_stage_does_not_leave_out_a_row_whose_document_exists():
    # The row's document exists, so it is the feature, and Stage changes nothing.
    text = _table(('Gate', '', 'Required', 'Deferred', '`features/gate.md`'), header=STAGE_HEADER)
    result = read(text, PRD, [_spec('prds/work-in-the-ui/features/gate.md')])
    assert result == {'planned': [], 'unreadable': None}


# -- leading names ----------------------------------------------------------

def test_specification_cell_leading_name_matches_a_governed_file():
    text = _table(('Deterministic gate', '', 'Required', '3. Story gate, to be drafted'))
    features = [_spec('prds/work-in-the-ui/features/story-gate.md')]
    assert read(text, PRD, features) == {'planned': [], 'unreadable': None}


def test_capability_leading_name_is_tried_second():
    text = _table(('Story gate — the deterministic part', '', 'Required', 'To be drafted'))
    features = [_spec('prds/work-in-the-ui/features/story-gate.md')]
    assert read(text, PRD, features) == {'planned': [], 'unreadable': None}


def test_leading_name_matches_only_a_specification_this_prd_governs():
    text = _table(('Deterministic gate', '', 'Required', '3. Story gate, to be drafted'))
    features = [_spec('prds/other/features/story-gate.md', governed=False)]
    result = read(text, PRD, features)
    assert result['planned'] == [{'key_name': 'deterministic-gate', 'name': 'Deterministic gate', 'paths': []}]


def test_leading_name_matching_two_governed_files_matches_none():
    text = _table(('Gate', '', 'Required', 'Story gate: to be drafted'))
    features = [_spec('prds/work-in-the-ui/features/story-gate.md'),
                _spec('prds/know/features/story-gate.md')]
    assert _keys(read(text, PRD, features)) == ['gate']


def test_leading_name_stops_at_each_mark():
    features = [_spec('prds/work-in-the-ui/features/story-gate.md')]
    for cell in ('Story gate; later', 'Story gate (later)', 'Story gate [later]', 'Story gate - later',
                 'Story gate \u2014 later', '12 Story gate: later', '**Story gate**, later'):
        text = _table(('Something else', '', 'Required', cell))
        assert read(text, PRD, features)['planned'] == [], cell


def test_capability_name_without_a_trailing_section_reference():
    text = _table(('Deterministic gate (§4.2)', '', 'Required', 'To be drafted'),
                  ('Batch merge — see section 7.8', '', 'Optional', 'To be drafted'))
    result = read(text, PRD, [])
    assert result['planned'] == [
        {'key_name': 'deterministic-gate', 'name': 'Deterministic gate', 'paths': []},
        {'key_name': 'batch-merge', 'name': 'Batch merge', 'paths': []},
    ]


# -- one cell, several files ------------------------------------------------

def test_a_cell_naming_two_files_with_one_missing_makes_one_planned_feature():
    text = _table(('Feature view', '', 'Required',
                   '[view](features/feature-view.md), [reshape](features/reshape-features.md)'))
    features = [_spec('prds/work-in-the-ui/features/feature-view.md')]
    result = read(text, PRD, features)
    assert result['planned'] == [{'key_name': 'reshape-features', 'name': 'Reshape features',
                                  'paths': ['prds/work-in-the-ui/features/reshape-features.md']}]


def test_a_row_whose_documents_all_exist_makes_no_feature():
    text = _table(('Feature view', '', 'Required', '`features/feature-view.md` and `features/b.md`'))
    features = [_spec('prds/work-in-the-ui/features/feature-view.md', governed=False),
                _spec('prds/work-in-the-ui/features/b.md', governed=False)]
    assert read(text, PRD, features) == {'planned': [], 'unreadable': None}


# -- fenced code and escaped pipes -----------------------------------------

def test_a_table_in_fenced_code_does_not_count():
    fenced = '```markdown\n' + HEADER + '| Fake | | Required | `features/fake.md` |\n```\n\n'
    tilde = '~~~~\n' + HEADER + '| Fake | | Required | `features/fake.md` |\n~~~~\n\n'
    real = _table(('Real', '', 'Required', '`features/real.md`'))
    assert _keys(read(fenced + tilde + real, PRD, [])) == ['real']
    result = read(fenced, PRD, [])
    assert result['planned'] == [] and 'no capability table' in result['unreadable']


def test_an_escaped_pipe_is_a_character_of_a_cell():
    text = (HEADER + '| Read \\| write | a \\| b | Required | To be drafted |\n')
    result = read(text, PRD, [])
    assert result['unreadable'] is None
    assert result['planned'] == [{'key_name': 'read-write', 'name': 'Read | write', 'paths': []}]


# -- links, code text, leading name and a parking-lot file -----------------

def test_a_link_is_resolved_against_the_prds_folder_without_its_anchor():
    text = _table(('Assure gate', '', 'Required', '[gate](../assure/features/x-gate.md#req-03 "title")'))
    result = read(text, PRD, [])
    assert result['planned'] == [{'key_name': 'x-gate', 'name': 'X gate',
                                  'paths': ['prds/assure/features/x-gate.md']}]


def test_code_text_names_a_file():
    text = _table(('Gate', '', 'Required', 'In `features/the-gate.md`'))
    result = read(text, PRD, [_spec('prds/work-in-the-ui/features/the-gate.md')])
    assert result == {'planned': [], 'unreadable': None}


def test_a_leading_name_that_equals_one_file_is_that_file():
    text = _table(('Gate', '', 'Required', 'Feature view'))
    assert read(text, PRD, [_spec('prds/work-in-the-ui/features/feature-view.md')])['planned'] == []


def test_a_link_to_a_parking_lot_file_is_no_specification():
    text = _table(('Someday idea', '', 'Optional', '[Parking lot](PARKING_LOT.md#someday)'),
                  ('Other idea', '', 'Optional', '`../parking-lot.md`'),
                  ('Not markdown', '', 'Optional', '[notes](features/notes.txt)'))
    result = read(text, PRD, [])
    assert result['planned'] == [
        {'key_name': 'someday-idea', 'name': 'Someday idea', 'paths': []},
        {'key_name': 'other-idea', 'name': 'Other idea', 'paths': []},
        {'key_name': 'not-markdown', 'name': 'Not markdown', 'paths': []},
    ]


def test_a_web_link_names_no_file():
    text = _table(('Web', '', 'Required', '[spec](https://example.com/features/web.md)'))
    assert read(text, PRD, [])['planned'] == [{'key_name': 'web', 'name': 'Web', 'paths': []}]


# -- several rows with one key ---------------------------------------------

def test_two_rows_with_one_missing_file_make_one_feature_with_one_key():
    text = _table(('First row', '', 'Required', '`features/shared-thing.md`'),
                  ('Second row', '', 'Optional', '[again](features/shared-thing.md#part)'))
    result = read(text, PRD, [])
    assert result['planned'] == [{'key_name': 'shared-thing', 'name': 'Shared thing',
                                  'paths': ['prds/work-in-the-ui/features/shared-thing.md']}]


def test_two_rows_with_one_leading_name_take_the_first_rows_name():
    text = _table(('Gate (§3)', '', 'Required', 'To be drafted'),
                  ('GATE', '', 'Required', 'To be drafted'))
    assert read(text, PRD, [])['planned'] == [{'key_name': 'gate', 'name': 'Gate', 'paths': []}]


# -- a header that is not a capability table's -----------------------------

def test_a_feature_stage_goals_specification_header_is_not_readable():
    text = ('| Feature | Stage | Goals | Specification |\n|---|---|---|---|\n'
            '| Gate | Assure 1 | G1 | `features/gate.md` |\n')
    result = read(text, PRD, [])
    assert result['planned'] == []
    assert 'no capability table' in result['unreadable']


def test_a_header_with_two_capability_cells_is_not_a_capability_table():
    text = ('| Capability | Capability owner | Classification | Detailed specification |\n'
            '|---|---|---|---|\n| Gate | Core | Required | `features/gate.md` |\n')
    assert 'no capability table' in read(text, PRD, [])['unreadable']


# -- a line without a pipe below a table's rows (build audit F4) ----------

def test_a_line_without_a_pipe_between_two_rows_is_a_row_of_one_cell_and_not_readable():
    text = ('# PRD\n\n## Capabilities\n\n' + HEADER
            + '| A | | Required | `features/a.md` |\n'
            + 'B, Required, features/b.md\n'
            + '| C | | Required | `features/c.md` |\n')
    result = read(text, PRD, [])
    assert result['planned'] == []
    assert result['unreadable'] == "the capability table's row on line 8 has 1 cells and its header has 4"


def test_a_line_without_a_pipe_directly_below_the_delimiter_is_a_row_of_one_cell():
    text = '# PRD\n\n' + HEADER + 'B, Required, features/b.md\n'
    assert 'row on line 5 has 1 cells' in read(text, PRD, [])['unreadable']


@pytest.mark.parametrize('line', [
    '## Next section',
    '#',
    '- a list item',
    '* a list item',
    '+ a list item',
    '1. a numbered item',
    '2) a numbered item',
    '> a block quote',
    '```',
    '~~~',
    '---',
    '***',
    '_ _ _',
    '<!-- a comment -->',
])
def test_a_line_that_begins_another_block_ends_the_table(line):
    text = ('# PRD\n\n' + HEADER
            + '| Gate | | Required | `features/gate.md` |\n'
            + line + '\n'
            + 'Some text after it.\n')
    result = read(text, PRD, [])
    assert result['unreadable'] is None
    assert _keys(result) == ['gate']


def test_a_line_without_a_pipe_below_another_table_is_not_reported():
    text = (_table(('Gate', '', 'Required', '`features/gate.md`'))
            + '| Name | Value |\n| --- | --- |\n| a | 1 |\nB, Required, features/b.md\n')
    result = read(text, PRD, [])
    assert result['unreadable'] is None
    assert _keys(result) == ['gate']

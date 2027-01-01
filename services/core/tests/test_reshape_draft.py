"""
reshape-features.md REQ-05 and REQ-06 — the rules for a reshape draft.

`library.reshape_draft` holds functions of text, so these tests use no
database: each passes the old and the new specifications as path and text,
and reads what comes back. Each rule of REQ-05 has one draft that keeps it
and one that breaks it; REQ-06's cases are the ones of its Acceptance that
need no database.
"""

from __future__ import annotations

from library.reshape_draft import LeftOut, compare, numbered, prd_problems

OLD = 'prds/work-in-the-ui/features/billing.md'
OLD_B = 'prds/work-in-the-ui/features/invoices.md'
NEW = 'prds/work-in-the-ui/features/payments.md'
NEW_B = 'prds/work-in-the-ui/features/receipts.md'

HEADER = ('| Old specification | Requirement | Where it went | Reason and PRD passage |\n'
          '| --- | --- | --- | --- |\n')


def _spec(*numbers, title='Billing', extra=''):
    return f'# {title}\n\n' + ''.join(f'### REQ-{n:02d} — Requirement {n}\n\nText.\n\n' for n in numbers) + extra


def _draft(rows, numbers=(1, 2), extra='', section=True, header=HEADER):
    body = _spec(*numbers, title='Payments')
    if section:
        body += '## Where the old requirements went\n\n' + header + ''.join(rows) + '\n'
    return body + extra


def _row(req, where, reason='', spec='[Billing](billing.md)'):
    return f'| {spec} | {req} | {where} | {reason} |\n'


def _only(problems, text):
    assert len(problems) == 1, problems
    assert text in problems[0], problems[0]
    return problems[0]


# --- An old requirement --------------------------------------------------

def test_the_four_heading_forms_of_the_library_count():
    text = ('### REQ-1 — One\n'
            '#### REQ-2 — Two\n'
            '## REQ-3/…\n'
            '### REQ-4 / Four\n')
    assert numbered(text) == {1, 2, 3, 4}


def test_a_heading_in_a_code_block_does_not_count():
    text = '### REQ-1 — One\n\n```markdown\n### REQ-2 — In code\n```\n\n~~~\n## REQ-3/x\n~~~\n'
    assert numbered(text) == {1}


def test_a_heading_followed_by_an_apostrophe_does_not_count():
    assert numbered("### REQ-01's reach\n### REQ-2\u2019s reach\n### REQ-3 — Three\n") == {3}


def test_a_number_counts_once_and_leading_zeros_do_not_matter():
    assert numbered('### REQ-1 — One\n### REQ-01 — One again\n### REQ-001 / Once more\n') == {1}


def test_only_a_heading_counts():
    assert numbered('REQ-1 is in a sentence.\n- REQ-2 in a list\n| REQ-3 | a |\n### Not REQ-4\n') == set()


def test_req_10_is_not_req_1():
    assert numbered('### REQ-10 — Ten\n### REQ-12\'s note\n') == {10}


# --- Every old requirement has a row --------------------------------------

def test_every_old_requirement_with_a_row_is_kept():
    new = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-02', 'REQ-02')])
    result = compare({OLD: _spec(1, 2)}, {NEW: new})
    assert result.problems == []
    assert result.targets == {(OLD, 1): [NEW], (OLD, 2): [NEW]}
    assert result.left_out == []
    assert result.unnumbered == []


def test_a_missing_requirement_is_named_with_its_specification():
    new = _draft([_row('REQ-01', 'REQ-01')])
    problem = _only(compare({OLD: _spec(1, 2)}, {NEW: new}).problems, 'missing')
    assert 'REQ-02' in problem and OLD in problem


def test_twelve_requirements_and_a_list_of_eleven_names_the_twelfth():
    rows = [_row(f'REQ-{n:02d}', 'REQ-01') for n in range(1, 12)]
    problem = _only(compare({OLD: _spec(*range(1, 13))}, {NEW: _draft(rows)}).problems, 'missing')
    assert 'REQ-12' in problem and OLD in problem
    assert 'REQ-11' not in problem


def test_every_missing_requirement_is_named_and_not_only_the_first():
    new = _draft([_row('REQ-02', 'REQ-02')])
    problem = _only(compare({OLD: _spec(1, 2, 3)}, {NEW: new}).problems, 'missing')
    assert 'REQ-01' in problem and 'REQ-03' in problem


def test_req_1_against_req_01():
    new = _draft([_row('REQ-1', 'REQ-1'), _row('REQ-002', 'REQ-02')])
    old = '# Billing\n\n### REQ-01 — One\n\n#### REQ-2 — Two\n'
    result = compare({OLD: old}, {NEW: new})
    assert result.problems == []
    assert result.targets == {(OLD, 1): [NEW], (OLD, 2): [NEW]}


# --- Every row names an old specification and a requirement it has -------

def test_a_row_of_an_old_requirement_is_known():
    result = compare({OLD: _spec(1)}, {NEW: _draft([_row('REQ-01', 'REQ-01')])})
    assert result.problems == []


def test_a_row_of_a_requirement_the_old_specification_lacks_is_unknown():
    new = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-07', 'REQ-02')])
    problem = _only(compare({OLD: _spec(1)}, {NEW: new}).problems, 'unknown')
    assert 'REQ-07' in problem


def test_a_row_of_a_document_outside_the_request_is_unknown():
    new = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-01', 'REQ-02', spec='[Other](other.md)')])
    problem = _only(compare({OLD: _spec(1)}, {NEW: new}).problems, 'unknown')
    assert 'other.md' in problem


def test_a_row_without_a_link_is_unknown():
    new = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-01', 'REQ-02', spec='billing.md')])
    _only(compare({OLD: _spec(1)}, {NEW: new}).problems, 'unknown')


def test_a_link_is_resolved_against_the_folder_of_the_new_document():
    old = 'prds/other/features/billing.md'
    new = _draft([_row('REQ-01', 'REQ-01', spec='[Billing](../../other/features/billing.md)')])
    assert compare({old: _spec(1)}, {NEW: new}).problems == []
    wrong = _draft([_row('REQ-01', 'REQ-01', spec='[Billing](billing.md)')])
    problems = compare({old: _spec(1)}, {NEW: wrong}).problems
    assert any('unknown' in p for p in problems) and any('missing' in p for p in problems)


# --- A requirement with a target is left out in none ---------------------

def test_two_new_documents_that_share_the_requirements():
    old = {OLD: _spec(1, 2, 3)}
    first = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-02', 'REQ-01, REQ-02')])
    second = _draft([_row('REQ-02', 'REQ-01'), _row('REQ-03', 'Left out', 'Not needed. PRD: None')])
    result = compare(old, {NEW: first, NEW_B: second})
    assert result.problems == []
    assert result.targets == {(OLD, 1): [NEW], (OLD, 2): [NEW, NEW_B]}
    assert result.left_out == [LeftOut(OLD, 3, 'Not needed.', None)]


def test_a_requirement_taken_in_one_document_and_left_out_in_another_contradicts():
    first = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-02', 'REQ-02')])
    second = _draft([_row('REQ-02', 'Left out', 'Not needed. PRD: None')])
    problem = _only(compare({OLD: _spec(1, 2)}, {NEW: first, NEW_B: second}).problems, 'contradict')
    assert 'REQ-02' in problem and NEW in problem and NEW_B in problem


def test_a_requirement_taken_and_left_out_in_one_document_contradicts():
    new = _draft([_row('REQ-01', 'REQ-01'), _row('REQ-01', 'Left out', 'Not needed. PRD: None')])
    _only(compare({OLD: _spec(1)}, {NEW: new}).problems, 'contradict')


# --- Every target is a heading of the document that holds the row --------

def test_a_target_that_is_a_heading_of_the_document_exists():
    new = _draft([_row('REQ-01', 'REQ-1, REQ-002')], numbers=(1, 2))
    assert compare({OLD: _spec(1)}, {NEW: new}).problems == []


def test_a_target_that_is_no_heading_of_the_document_does_not_exist():
    new = _draft([_row('REQ-01', 'REQ-01, REQ-05'), _row('REQ-02', 'REQ-06')], numbers=(1, 2))
    problem = _only(compare({OLD: _spec(1, 2)}, {NEW: new}).problems, 'does not exist')
    assert 'REQ-05' in problem and 'REQ-06' in problem


def test_a_target_in_the_other_new_document_does_not_exist():
    first = _draft([_row('REQ-01', 'REQ-03')], numbers=(1,))
    second = _draft([], numbers=(3,))
    problems = compare({OLD: _spec(1)}, {NEW: first, NEW_B: second}).problems
    assert any('does not exist' in p and 'REQ-03' in p for p in problems)


def test_a_target_in_a_code_block_does_not_exist():
    new = _draft([_row('REQ-01', 'REQ-02')], numbers=(1,), extra='```\n### REQ-02 — code\n```\n')
    _only(compare({OLD: _spec(1)}, {NEW: new}).problems, 'does not exist')


# --- A left-out row has a reason and a passage or None -------------------

def test_left_out_rows_with_a_reason_and_a_passage_or_none():
    new = _draft([
        _row('REQ-01', 'REQ-01'),
        _row('REQ-02', 'Left out', 'The export replaces it. PRD: "Each invoice is printed."'),
        _row('REQ-03', 'Left out', 'The export makes it unnecessary. PRD: None'),
    ])
    result = compare({OLD: _spec(1, 2, 3)}, {NEW: new})
    assert result.problems == []
    assert result.left_out == [
        LeftOut(OLD, 2, 'The export replaces it.', 'Each invoice is printed.'),
        LeftOut(OLD, 3, 'The export makes it unnecessary.', None),
    ]


def test_the_passage_runs_to_the_last_quotation_mark_and_reads_an_escaped_pipe():
    new = _draft([_row('REQ-01', 'Left out', 'Gone. PRD: "A \\| B, "quoted" here." and more')])
    result = compare({OLD: _spec(1)}, {NEW: new})
    assert result.problems == []
    assert result.left_out == [LeftOut(OLD, 1, 'Gone.', 'A | B, "quoted" here.')]


def test_a_left_out_row_without_a_reason_or_passage_is_named():
    new = _draft([
        _row('REQ-01', 'Left out', ''),
        _row('REQ-02', 'Left out', 'PRD: None'),
        _row('REQ-03', 'Left out', 'A reason only.'),
        _row('REQ-04', 'Left out', 'A reason. PRD: not quoted'),
    ])
    problem = _only(compare({OLD: _spec(1, 2, 3, 4)}, {NEW: new}).problems, 'reason is missing')
    for n in (1, 2, 3, 4):
        assert f'REQ-0{n}' in problem
    assert compare({OLD: _spec(1, 2, 3, 4)}, {NEW: new}).left_out == []


# --- The section and its table -------------------------------------------

def test_a_missing_section_is_a_problem_of_its_own():
    problems = compare({OLD: _spec(1)}, {NEW: _draft([], section=False)}).problems
    assert any('no section' in p and NEW in p for p in problems)
    assert any('missing' in p and 'REQ-01' in p for p in problems)


def test_two_sections_are_a_problem():
    extra = '## Where the old requirements went\n\n' + HEADER + _row('REQ-01', 'REQ-01')
    problems = compare({OLD: _spec(1)}, {NEW: _draft([_row('REQ-01', 'REQ-01')], extra=extra)}).problems
    assert any('2 sections' in p for p in problems)


def test_two_tables_are_a_problem():
    rows = [_row('REQ-01', 'REQ-01'), '\nBetween.\n\n', HEADER, _row('REQ-01', 'REQ-01')]
    problems = compare({OLD: _spec(1)}, {NEW: _draft(rows)}).problems
    assert any('2 tables' in p for p in problems)


def test_a_table_after_the_section_is_not_in_it():
    extra = '## Next\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n'
    assert compare({OLD: _spec(1)}, {NEW: _draft([_row('REQ-01', 'REQ-01')], extra=extra)}).problems == []


def test_another_header_is_a_problem():
    header = '| Old specification | Requirement | Target | Reason |\n| --- | --- | --- | --- |\n'
    problems = compare({OLD: _spec(1)}, {NEW: _draft([_row('REQ-01', 'REQ-01')], header=header)}).problems
    assert any('another header' in p for p in problems)


def test_a_row_with_another_number_of_cells_is_a_problem():
    rows = [_row('REQ-01', 'REQ-01'), '| [Billing](billing.md) | REQ-02 | REQ-02 |\n']
    problems = compare({OLD: _spec(1, 2)}, {NEW: _draft(rows)}).problems
    assert any('3 cells' in p for p in problems)
    assert any('missing' in p and 'REQ-02' in p for p in problems)


def test_no_section_is_needed_when_no_old_specification_has_a_numbered_requirement():
    result = compare({OLD: '# Billing\n\nNo requirements.\n'}, {NEW: _draft([], section=False)})
    assert result.problems == []
    assert result.unnumbered == [OLD]


def test_an_old_specification_without_numbered_requirements_needs_no_row():
    new = _draft([_row('REQ-01', 'REQ-01')])
    result = compare({OLD: _spec(1), OLD_B: '# Invoices\n'}, {NEW: new})
    assert result.problems == []
    assert result.unnumbered == [OLD_B]


def test_a_malformed_draft_never_raises():
    for text in ('', None, '|', '## Where the old requirements went\n\n| a |\n| --- |\n|\n', '```\nopen fence'):
        compare({OLD: _spec(1)}, {NEW: text})
        prd_problems(text, {OLD: text}, {NEW: text}, [])


# --- REQ-06: identifiers -------------------------------------------------

PRD = '# PRD\n\n## Acceptance\n\n- **AC-03** — Each invoice can be exported.\n- AC-04 — Another.\n'


def _claims(*ids, supports=()):
    header = f'| Field | Value |\n| --- | --- |\n| Supports | {", ".join(supports)} |\n\n' if supports else ''
    return f'# Spec\n\n{header}## Scope\n\nClaims PRD acceptance criteria: {", ".join(ids)}\n'


def test_an_identifier_that_the_draft_does_not_carry_is_refused_and_named():
    problem = _only(prd_problems(PRD, {OLD: _claims('AC-03')}, {NEW: _claims()}, []), 'AC-03')
    assert 'amendment first' in problem


def test_after_the_prd_is_amended_the_same_draft_is_accepted():
    amended = '# PRD\n\n## Acceptance\n\n- AC-04 — Another.\n'
    assert prd_problems(amended, {OLD: _claims('AC-03')}, {NEW: _claims()}, []) == []


def test_an_identifier_carried_in_either_place_of_a_new_specification_is_kept():
    old = {OLD: _claims('AC-03', supports=('GOAL-1',))}
    prd = PRD + '\n| GOAL-01 | Goal |\n'
    assert prd_problems(prd, old, {NEW: _claims('AC-3', supports=('GOAL-01',))}, []) == []
    assert prd_problems(prd, old, {NEW: _claims(supports=('AC-03', 'GOAL-1'))}, []) == []
    swapped = prd_problems(prd, old, {NEW: _claims('AC-03')}, [])
    assert len(swapped) == 1 and 'GOAL-01' in swapped[0]


def test_every_lost_identifier_is_named():
    prd = PRD + '\n### SUCCESS-2 — Measure\n'
    problems = prd_problems(prd, {OLD: _claims('AC-03', 'AC-04', supports=('SUCCESS-2',))}, {NEW: _claims()}, [])
    assert len(problems) == 3
    assert {'AC-03', 'AC-04', 'SUCCESS-02'} == {p.split(',')[0] for p in problems}


def test_an_identifier_the_prd_does_not_define_is_not_kept():
    assert prd_problems(PRD, {OLD: _claims('AC-09')}, {NEW: _claims()}, []) == []


def test_a_mention_is_not_a_definition():
    prd = '# PRD\n\nThis meets AC-03 well.\n\n```\n- AC-03 — in code\n```\n'
    assert prd_problems(prd, {OLD: _claims('AC-03')}, {NEW: _claims()}, []) == []


# --- REQ-06: passages ----------------------------------------------------

def test_a_passage_that_stands_in_the_prd_with_another_line_break_is_refused():
    prd = '# PRD\n\nEach invoice\nis printed.\n'
    new = _draft([_row('REQ-01', 'Left out', 'The export replaces it. PRD: "Each invoice is printed."')])
    result = compare({OLD: _spec(1)}, {NEW: new})
    assert result.problems == []
    problem = _only(prd_problems(prd, {OLD: _spec(1)}, {NEW: new}, result.left_out), 'REQ-01')
    assert 'Each invoice is printed.' in problem and 'amendment first' in problem
    amended = '# PRD\n\nEach invoice is exported.\n'
    assert prd_problems(amended, {OLD: _spec(1)}, {NEW: new}, result.left_out) == []


def test_a_row_with_none_is_accepted_and_listed_for_the_panel():
    new = _draft([_row('REQ-01', 'Left out', 'The export makes it unnecessary. PRD: None')])
    result = compare({OLD: _spec(1)}, {NEW: new})
    assert result.left_out == [LeftOut(OLD, 1, 'The export makes it unnecessary.', None)]
    assert prd_problems('# PRD\n\nNone\n', {OLD: _spec(1)}, {NEW: new}, result.left_out) == []


# --- REQ-06: every left-out row counts -----------------------------------

STANDING = 'Each invoice is printed.'
STANDING_PRD = f'# PRD\n\n{STANDING}\n'
FIRST = 'prds/work-in-the-ui/features/a.md'
SECOND = 'prds/work-in-the-ui/features/b.md'


def _two_documents_leaving_req_02_out(none_path, passage_path):
    """Two new documents of OLD: ``none_path`` takes REQ-01 and leaves REQ-02
    out with ``PRD: None``, and ``passage_path`` leaves it out with a
    passage that stands in the PRD."""
    new = {
        none_path: _draft([_row('REQ-01', 'REQ-01'), _row('REQ-02', 'Left out', 'Not needed. PRD: None')]),
        passage_path: _draft([_row('REQ-02', 'Left out', f'The export replaces it. PRD: "{STANDING}"')]),
    }
    return new, compare({OLD: _spec(1, 2)}, new)


def test_two_new_documents_keep_both_rows_that_leave_a_requirement_out_and_check_the_passage():
    for none_path, passage_path in ((FIRST, SECOND), (SECOND, FIRST)):
        new, result = _two_documents_leaving_req_02_out(none_path, passage_path)
        assert result.problems == []
        # Sorted by path and number, then in the order of reading: the new
        # documents are read in the order of their paths.
        rows = {
            none_path: LeftOut(OLD, 2, 'Not needed.', None),
            passage_path: LeftOut(OLD, 2, 'The export replaces it.', STANDING),
        }
        assert result.left_out == [rows[FIRST], rows[SECOND]]
        problem = _only(prd_problems(STANDING_PRD, {OLD: _spec(1, 2)}, new, result.left_out), STANDING)
        assert 'REQ-02' in problem and 'amendment first' in problem


def test_two_rows_of_one_table_that_leave_a_requirement_out_are_both_kept():
    new = _draft([
        _row('REQ-01', 'REQ-01'),
        _row('REQ-02', 'Left out', 'Not needed. PRD: None'),
        _row('REQ-02', 'Left out', f'The export replaces it. PRD: "{STANDING}"'),
    ])
    result = compare({OLD: _spec(1, 2)}, {NEW: new})
    assert result.problems == []
    assert result.left_out == [
        LeftOut(OLD, 2, 'Not needed.', None),
        LeftOut(OLD, 2, 'The export replaces it.', STANDING),
    ]
    _only(prd_problems(STANDING_PRD, {OLD: _spec(1, 2)}, {NEW: new}, result.left_out), STANDING)


def test_two_equal_rows_give_one_entry_and_one_sentence():
    row = _row('REQ-02', 'Left out', f'The export replaces it. PRD: "{STANDING}"')
    first = _draft([_row('REQ-01', 'REQ-01'), row])
    second = _draft([row])
    result = compare({OLD: _spec(1, 2)}, {NEW: first, NEW_B: second})
    assert result.problems == []
    assert result.left_out == [LeftOut(OLD, 2, 'The export replaces it.', STANDING)]
    _only(prd_problems(STANDING_PRD, {OLD: _spec(1, 2)}, {NEW: first, NEW_B: second}, result.left_out), STANDING)


def test_two_rows_that_give_the_same_sentence_give_it_once():
    new = _draft([
        _row('REQ-01', 'Left out', f'Gone. PRD: "{STANDING}"'),
        _row('REQ-01', 'Left out', f'Replaced. PRD: "{STANDING}"'),
    ])
    result = compare({OLD: _spec(1)}, {NEW: new})
    assert len(result.left_out) == 2
    _only(prd_problems(STANDING_PRD, {OLD: _spec(1)}, {NEW: new}, result.left_out), STANDING)


def test_a_passage_with_a_pipe_found_in_a_table_of_the_prd_as_an_escaped_pipe():
    prd = '# PRD\n\n| Rule | Note |\n| --- | --- |\n| Read \\| write | Each invoice \\| each receipt. |\n'
    new = _draft([_row('REQ-01', 'Left out', 'Gone. PRD: "Each invoice \\| each receipt."')])
    result = compare({OLD: _spec(1)}, {NEW: new})
    assert result.left_out == [LeftOut(OLD, 1, 'Gone.', 'Each invoice | each receipt.')]
    problem = _only(prd_problems(prd, {OLD: _spec(1)}, {NEW: new}, result.left_out), 'REQ-01')
    assert 'Each invoice | each receipt.' in problem
    amended = prd.replace('Each invoice \\| each receipt.', 'Each invoice is exported.')
    assert prd_problems(amended, {OLD: _spec(1)}, {NEW: new}, result.left_out) == []

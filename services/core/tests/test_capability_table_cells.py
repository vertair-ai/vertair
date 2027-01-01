"""
reshape-features.md REQ-09, write 4 — the cells "Detailed specification" of
the rows that belong to a feature of the request get the links to the new
specifications, and every other byte of the PRD stays.

`library.capability_table.replace_files` is a function of text, so these
tests use no database: each passes a PRD's Markdown, its path, the features
of the request and the new links, and compares the text that comes back.
"""

from __future__ import annotations

import pytest

from library.capability_table import link_reads_back, read, replace_files

PRD = 'prds/work-in-the-ui/PRD.md'
HEADER = ('| Capability | Goals | Classification | Detailed specification |\n'
          '| --- | --- | --- | --- |\n')
BILLING = 'prds/work-in-the-ui/features/billing.md'
INVOICES = 'prds/work-in-the-ui/features/invoices.md'
NEW = [{'title': 'Billing and invoices', 'path': 'prds/work-in-the-ui/features/billing-and-invoices.md'}]
NEW_LINK = '[Billing and invoices](features/billing-and-invoices.md)'


def _table(*rows, header=HEADER):
    return '# PRD\n\n## Capabilities\n\n' + header + ''.join(f'| {" | ".join(r)} |\n' for r in rows) + '\nEnd.\n'


# -- the forms of the present library --------------------------------------

def test_a_link_becomes_the_new_link():
    text = _table(('Billing', 'G1', 'Required', '[billing](features/billing.md)'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Billing', 'G1', 'Required', NEW_LINK))


def test_code_text_with_a_note_after_it_loses_the_note():
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md` (approved December 24, 2026)'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Billing', 'G1', 'Required', NEW_LINK))


def test_a_name_before_the_code_text_goes_with_it():
    text = _table(('Billing', 'G1', 'Required', 'Billing: `features/billing.md`'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Billing', 'G1', 'Required', NEW_LINK))


def test_a_cell_without_a_file_found_by_its_key_name():
    text = _table(('Billing runs', 'G1', 'Required', 'To be drafted'),
                  ('Other thing', 'G2', 'Required', 'To be drafted'))
    key_name = read(text, PRD, [])['planned'][0]['key_name']
    assert key_name == 'billing-runs'
    assert replace_files(text, PRD, [{'key_name': key_name}], NEW) == \
        _table(('Billing runs', 'G1', 'Required', NEW_LINK),
               ('Other thing', 'G2', 'Required', 'To be drafted'))


def test_a_cell_with_two_files_of_which_one_is_merged_keeps_the_other():
    text = _table(('Billing', 'G1', 'Required', '[view](features/feature-view.md), `features/billing.md`'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Billing', 'G1', 'Required', f'[view](features/feature-view.md), {NEW_LINK}'))


# -- which rows belong to a feature of the request -------------------------

def test_a_merge_of_a_feature_with_a_document_and_a_row_without_one():
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md` (approved December 24, 2026)'),
                  ('Invoice runs', 'G1', 'Optional', '(not yet drafted)'),
                  ('Untouched', 'G2', 'Required', '`features/untouched.md`'))
    rows = [{'path': BILLING}, {'key_name': 'invoice-runs'}]
    assert replace_files(text, PRD, rows, NEW) == \
        _table(('Billing', 'G1', 'Required', NEW_LINK),
               ('Invoice runs', 'G1', 'Optional', NEW_LINK),
               ('Untouched', 'G2', 'Required', '`features/untouched.md`'))


def test_a_row_naming_no_file_belongs_to_a_path_by_its_leading_name():
    text = _table(('Billing', 'G1', 'Required', 'To be drafted'),
                  ('Something', 'G1', 'Required', 'Invoices, see §4'))
    rows = [{'path': BILLING}, {'path': INVOICES}]
    assert replace_files(text, PRD, rows, NEW) == \
        _table(('Billing', 'G1', 'Required', NEW_LINK),
               ('Something', 'G1', 'Required', NEW_LINK))


def test_a_key_name_does_not_take_a_row_that_names_a_file():
    text = _table(('Billing', 'G1', 'Required', '`features/other.md`'))
    assert replace_files(text, PRD, [{'key_name': 'billing'}], NEW) == text


def test_every_row_of_the_feature_changes_whatever_its_classification():
    text = _table(('Billing', 'G1', 'Candidate', '`features/billing.md`'),
                  ('Billing again', 'G1', 'Required', '[b](features/billing.md#req-02)'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Billing', 'G1', 'Candidate', NEW_LINK),
               ('Billing again', 'G1', 'Required', NEW_LINK))


# -- the links -------------------------------------------------------------

def test_links_stand_in_their_order_relative_to_the_prds_folder_and_once():
    links = [{'title': 'Second', 'path': 'prds/work-in-the-ui/features/second.md'},
             {'title': 'Other PRD', 'path': 'prds/assure/features/gate.md'},
             {'title': 'Second', 'path': 'prds/work-in-the-ui/features/second.md'}]
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md`'))
    assert replace_files(text, PRD, [{'path': BILLING}], links) == \
        _table(('Billing', 'G1', 'Required', '[Second](features/second.md), [Other PRD](../assure/features/gate.md)'))


def test_a_title_with_a_pipe_is_written_escaped_and_read_back():
    links = [{'title': 'Read | write', 'path': 'prds/work-in-the-ui/features/read-write.md'}]
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md`'))
    out = replace_files(text, PRD, [{'path': BILLING}], links)
    assert out == _table(('Billing', 'G1', 'Required', '[Read \\| write](features/read-write.md)'))
    assert read(out, PRD, [])['planned'][0]['paths'] == ['prds/work-in-the-ui/features/read-write.md']
    assert replace_files(out, PRD, [{'path': BILLING}], links) == out


def test_two_files_of_the_request_in_a_cell_with_another_give_the_links_once():
    text = _table(('Both', 'G1', 'Required',
                   '`features/billing.md`, `features/invoices.md` and [view](features/feature-view.md)'))
    rows = [{'path': BILLING}, {'path': INVOICES}]
    assert replace_files(text, PRD, rows, NEW) == \
        _table(('Both', 'G1', 'Required', f'{NEW_LINK} and [view](features/feature-view.md)'))


# -- every other byte ------------------------------------------------------

def test_an_escaped_pipe_elsewhere_in_the_row_stays():
    text = _table(('Read \\| write', 'a \\| b', 'Required', '`features/billing.md`'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        _table(('Read \\| write', 'a \\| b', 'Required', NEW_LINK))


def test_crlf_line_ends_spaces_and_a_row_without_outer_pipes_stay():
    text = ('# PRD\r\n\r\n'
            'Capability  |Goals| Classification |   Detailed specification\r\n'
            '---|---|---|---\r\n'
            'Billing  |G1| Required |   `features/billing.md` (not yet drafted)   \r\n'
            'Other|G2|Required|`features/other.md`\r\n'
            '\r\nEnd.')
    expected = text.replace('`features/billing.md` (not yet drafted)', NEW_LINK)
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == expected


def test_an_empty_cell_gets_spaces_around_the_links():
    text = HEADER + '| Billing | G1 | Required ||\n'
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        HEADER + f'| Billing | G1 | Required | {NEW_LINK} |\n'


def test_a_table_inside_fenced_code_before_the_real_one_stays():
    fenced = '```markdown\n' + HEADER + '| Billing | | Required | `features/billing.md` |\n```\n\n'
    text = fenced + _table(('Billing', 'G1', 'Required', '`features/billing.md`'))
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == \
        fenced + _table(('Billing', 'G1', 'Required', NEW_LINK))


# -- when a cell is not changed --------------------------------------------

def test_a_file_name_with_a_note_that_equals_the_new_files_name_changes():
    links = [{'title': 'Billing', 'path': BILLING}]
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md` (not yet drafted)'))
    out = replace_files(text, PRD, [{'path': BILLING}], links)
    assert out == _table(('Billing', 'G1', 'Required', '[Billing](features/billing.md)'))
    assert replace_files(out, PRD, [{'path': BILLING}], links) == out


def test_a_second_call_with_the_same_arguments_returns_its_input():
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md` (approved December 24, 2026)'),
                  ('Invoice runs', 'G1', 'Optional', '(not yet drafted)'),
                  ('Both', 'G1', 'Required', '[view](features/feature-view.md), `features/invoices.md`'))
    rows = [{'path': BILLING}, {'path': INVOICES}, {'key_name': 'invoice-runs'}]
    once = replace_files(text, PRD, rows, NEW)
    assert once != text
    assert replace_files(once, PRD, rows, NEW) == once


def test_a_cell_already_in_the_form_of_the_write_stays():
    text = _table(('Billing', 'G1', 'Required', '[Billing](features/billing.md)  '))
    assert replace_files(text, PRD, [{'path': BILLING}], [{'title': 'Billing', 'path': BILLING}]) == text


def test_a_new_link_with_an_old_files_path_keeps_its_place_and_the_others_follow():
    links = [{'title': 'Billing', 'path': BILLING}, {'title': 'Invoices', 'path': INVOICES}]
    text = _table(('Billing', 'G1', 'Required', '[view](features/feature-view.md), [Billing](features/billing.md)'))
    out = replace_files(text, PRD, [{'path': BILLING}], links)
    assert out == _table(('Billing', 'G1', 'Required',
                          '[view](features/feature-view.md), [Billing](features/billing.md), '
                          '[Invoices](features/invoices.md)'))
    assert replace_files(out, PRD, [{'path': BILLING}], links) == out


def test_a_prd_without_the_requests_rows_is_returned_as_it_is():
    text = _table(('Gate', 'G1', 'Required', '`features/gate.md`')).rstrip('\n')
    assert replace_files(text, PRD, [{'path': BILLING}], NEW) == text


# -- a table that cannot be read -------------------------------------------

@pytest.mark.parametrize('text', [
    '# PRD\n\nNo table here.\n',
    _table(('Gate', '', 'Required', '`features/gate.md`')) * 2,
    _table(('Gate', 'Required', '`features/gate.md`')),
])
def test_a_table_that_read_cannot_read_raises_its_reason(text):
    reason = read(text, PRD, [])['unreadable']
    assert reason
    with pytest.raises(ValueError) as raised:
        replace_files(text, PRD, [{'path': BILLING}], NEW)
    assert str(raised.value) == reason


# -- titles that need an escape --------------------------------------------

PAY = 'prds/work-in-the-ui/features/pay.md'


@pytest.mark.parametrize('title, written', [
    ('Pay [beta]', 'Pay \\[beta\\]'),
    ('Pay \\', 'Pay \\\\'),
    ('[Pay]', '\\[Pay\\]'),
    ('Pay | Go', 'Pay \\| Go'),
])
def test_a_title_is_escaped_so_that_read_reads_the_link(title, written):
    links = [{'title': title, 'path': PAY}]
    text = _table(('Billing', 'G1', 'Required', '`features/billing.md`'))
    out = replace_files(text, PRD, [{'path': BILLING}], links)
    assert out == _table(('Billing', 'G1', 'Required', f'[{written}](features/pay.md)'))
    # The new file is the row's only document: missing, it is the only
    # planned feature; present in ``features``, there is none.
    assert read(out, PRD, [])['planned'] == [{'key_name': 'pay', 'name': 'Pay', 'paths': [PAY]}]
    assert read(out, PRD, [{'path': PAY, 'governed': True}])['planned'] == []
    assert replace_files(out, PRD, [{'path': BILLING}], links) == out


def test_a_link_reads_back_for_an_ordinary_file_and_one_in_a_parent_folder():
    assert link_reads_back(PRD, PAY)
    assert link_reads_back(PRD, 'prds/assure/features/gate.md')
    assert link_reads_back('prds/work-in-the-ui/sub/PRD.md', PAY)


@pytest.mark.parametrize('path', ['features/new pay.md', 'features/new(1).md'])
def test_a_link_that_the_reader_cuts_short_does_not_read_back(path):
    assert not link_reads_back(PRD, f'prds/work-in-the-ui/{path}')

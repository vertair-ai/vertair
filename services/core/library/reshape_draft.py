"""
Reshape Features REQ-05 and REQ-06 — the rules for a merge draft.

These are functions of text only. They read no file and no database, and
they import nothing from Django, so the acceptance (REQ-08) can call them
with the texts it has read itself.

- ``numbered(text)`` is the set of requirement numbers of a specification,
  by REQ-05's rule "An old requirement": a heading of any level that starts
  with ``REQ-<n>``, outside a fenced code block, and not followed by an
  apostrophe. Leading zeros do not matter, and a number counts once.
- ``compare(old, new)`` checks the table "Where the old requirements went"
  of each new specification against the old ones, by the five rules of
  REQ-05. ``old`` and ``new`` map a document's path in its repository to its
  text. A link in a table is resolved against the folder of the new document
  that holds it. Core judges no meaning: only the form, the rows and the
  headings are compared. Every left-out row is kept, also when two rows
  leave out the same requirement, so that each row's passage is checked.
- ``prd_problems(prd, old, new, left_out)`` applies REQ-06's two rules that
  need no judgement: the identifiers and the passages. Each left-out row's
  passage is looked for in the PRD, with ``\\|`` in the PRD read as ``|``,
  as in the row, and white space ignored.

Every broken rule is a sentence in a returned list, one for each rule and
place, naming every requirement it concerns. Nothing here raises for a
malformed draft.
"""

from __future__ import annotations

import posixpath
import re
from typing import NamedTuple
from urllib.parse import unquote

from library.capability_table import _split_row, _tables, _without_fenced_code
from library.threads import strip_markers

__all__ = ['numbered', 'compare', 'prd_problems', 'Comparison', 'LeftOut', 'SECTION_HEADING', 'TABLE_HEADER']

SECTION_HEADING = 'Where the old requirements went'
TABLE_HEADER = ('Old specification', 'Requirement', 'Where it went', 'Reason and PRD passage')
LEFT_OUT = 'Left out'

_HEADING = re.compile(r'^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$')
# "REQ-<n>" at the start of a heading's text, with no further digit and no
# apostrophe after it: "REQ-01's" is a sentence about REQ-01, not REQ-01.
_REQ_HEADING = re.compile(r"^REQ-0*(\d+)(?!\d)(?!['\u2019])")
_REQ_ID = re.compile(r'^REQ-0*(\d+)$')
_LINK = re.compile(r'^\[(?:\\.|[^\]\\])*\]\(\s*(?:<([^<>]*)>|([^\s()]*))(?:\s+(?:"[^"]*"|\'[^\']*\'))?\s*\)$')
_URL_SCHEME = re.compile(r'^[a-z][a-z0-9+.-]*:', re.IGNORECASE)
_MARKS = re.compile(r'\*\*|__|`')
_PRD_MARK = 'PRD: '
_QUOTES = '"\u201c\u201d'
_SPACE = re.compile(r'\s+')

# REQ-06: an identifier of the PRD.
_IDENTIFIER = re.compile(r'\b(GOAL|SUCCESS|AC)-0*(\d+)(?!\d)')
# A definition: a line that starts with the identifier, after an optional
# list, table or heading mark and bold marks.
_DEFINITION = re.compile(
    r'^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+|\|\s*|#{1,6}\s+)?(?:(?:\*\*|__)\s*)*(GOAL|SUCCESS|AC)-0*(\d+)(?!\d)'
)
_SUPPORTS = 'Supports'
_CLAIMS = re.compile(r'Claims PRD acceptance criteria', re.IGNORECASE)


class LeftOut(NamedTuple):
    """A left-out old requirement: its old path, its number, the reason and
    the PRD passage, or None for ``PRD: None``."""
    path: str
    number: int
    reason: str
    passage: str | None


class Comparison(NamedTuple):
    """What ``compare`` found.

    ``problems`` is a list of sentences. ``targets`` maps (old path, number)
    to the sorted new paths that take it. ``left_out`` lists a ``LeftOut``
    entry for every left-out row, sorted by path and number, then in the
    order in which the rows were read; two equal entries are one.
    ``unnumbered`` lists the old paths without a numbered
    requirement, for the review panel.
    """
    problems: list
    targets: dict
    left_out: list
    unnumbered: list


# --- Requirements --------------------------------------------------------

def _headings(text):
    """Each heading outside fenced code, as (line index, level, text without
    its comment markers)."""
    out = []
    for index, (_, line) in enumerate(_without_fenced_code(text or '')):
        match = _HEADING.match(line)
        if match:
            out.append((index, len(match.group(1)), strip_markers(match.group(2) or '').strip()))
    return out


def numbered(text):
    """The set of requirement numbers of a specification (REQ-05, "An old
    requirement")."""
    numbers = set()
    for _, _, heading in _headings(text):
        match = _REQ_HEADING.match(heading)
        if match:
            numbers.add(int(match.group(1)))
    return numbers


def _req(number):
    return f'REQ-{number:02d}'


def _reqs(numbers):
    return ', '.join(_req(n) for n in sorted(numbers))


# --- The table -----------------------------------------------------------

def _resolve(target, holder):
    """The repository path a link in ``holder`` leads to, or None."""
    target = unquote((target or '').split('#', 1)[0].strip())
    if not target or target.startswith('/') or _URL_SCHEME.match(target):
        return None
    path = posixpath.normpath(posixpath.join(posixpath.dirname(holder), target))
    if path == '..' or path.startswith('../'):
        return None
    return path


def _link_target(cell):
    match = _LINK.match(cell.strip())
    if not match:
        return None
    return match.group(1) if match.group(1) is not None else match.group(2)


def _reason_and_passage(cell):
    """(reason, passage, complete) of a "Reason and PRD passage" cell. The
    passage is None for ``PRD: None``; ``complete`` is False when the reason,
    the mark or the passage is missing. The passage runs from the first
    quotation mark after ``PRD: `` to the last one of the cell."""
    at = cell.find(_PRD_MARK)
    if at < 0:
        return cell.strip(), None, False
    reason = cell[:at].strip()
    rest = cell[at + len(_PRD_MARK):]
    if rest.strip() == 'None':
        return reason, None, bool(reason)
    first = min((rest.find(q) for q in _QUOTES if q in rest), default=-1)
    last = max(rest.rfind(q) for q in _QUOTES)
    if first < 0 or last <= first:
        return reason, None, False
    passage = rest[first + 1:last]
    return reason, passage, bool(reason) and bool(passage.strip())


def _sections(text):
    """The line ranges (start, end) of each section headed "Where the old
    requirements went", the heading's line excluded."""
    headings = _headings(text)
    count = len(_without_fenced_code(text or ''))
    ranges = []
    for i, (index, level, heading) in enumerate(headings):
        if _MARKS.sub('', heading).strip().lower() != SECTION_HEADING.lower():
            continue
        end = next((later for later, later_level, _ in headings[i + 1:] if later_level <= level), count)
        ranges.append((index + 1, end))
    return ranges


def _rows(path, text, problems):
    """The rows of the one table of the one section of a new document, as
    (line number, four cells), or [] after writing why to ``problems``."""
    sections = _sections(text)
    if not sections:
        problems.append(f'{path} has no section "{SECTION_HEADING}".')
        return []
    if len(sections) > 1:
        problems.append(f'{path} has {len(sections)} sections "{SECTION_HEADING}"; it must have exactly one.')
        return []
    start, end = sections[0]
    lines = _without_fenced_code(text)[start:end]
    tables = _tables(lines)
    if not tables:
        problems.append(f'The section "{SECTION_HEADING}" of {path} has no table.')
        return []
    if len(tables) > 1:
        problems.append(f'The section "{SECTION_HEADING}" of {path} has {len(tables)} tables; '
                        f'it must have exactly one.')
        return []
    header, rows = tables[0]
    if tuple(_MARKS.sub('', cell).strip() for cell in header) != TABLE_HEADER:
        problems.append(f'The table "{SECTION_HEADING}" of {path} has another header; it must be '
                        f'"| {" | ".join(TABLE_HEADER)} |".')
        return []
    good = []
    for number, cells in rows:
        if len(cells) != len(TABLE_HEADER):
            problems.append(f'Line {number} of {path} has {len(cells)} cells; a row of the table '
                            f'"{SECTION_HEADING}" has {len(TABLE_HEADER)}.')
            continue
        good.append((number, cells))
    return good


def compare(old, new):
    """Compare the tables of the new specifications with the old ones
    (REQ-05). Returns a ``Comparison``."""
    old = {path: text or '' for path, text in (old or {}).items()}
    new = {path: text or '' for path, text in (new or {}).items()}
    old_numbers = {path: numbered(text) for path, text in old.items()}
    new_numbers = {path: numbered(text) for path, text in new.items()}
    unnumbered = sorted(path for path, numbers in old_numbers.items() if not numbers)
    problems = []
    targets = {}
    left_out = []
    left_in = {}
    listed = set()
    if not any(old_numbers.values()):
        # No old specification has a numbered requirement: the section is
        # not needed.
        return Comparison(problems, targets, [], unnumbered)

    unknown = []
    absent = []
    no_reason = []
    for new_path in sorted(new):
        for line, cells in _rows(new_path, new[new_path], problems):
            spec_cell, req_cell, where_cell, reason_cell = cells
            place = f'line {line} of {new_path}'
            target = _link_target(spec_cell)
            old_path = _resolve(target, new_path) if target is not None else None
            req = _REQ_ID.match(_MARKS.sub('', req_cell).strip())
            if old_path not in old or not req or int(req.group(1)) not in old_numbers[old_path]:
                unknown.append(f'{place} ({_MARKS.sub("", spec_cell).strip() or "no link"}, '
                               f'{_MARKS.sub("", req_cell).strip() or "no requirement"})')
                continue
            key = (old_path, int(req.group(1)))
            listed.add(key)
            where = _MARKS.sub('', where_cell).strip()
            if where == LEFT_OUT:
                left_in.setdefault(key, []).append(new_path)
                reason, passage, complete = _reason_and_passage(reason_cell)
                if not complete:
                    no_reason.append(f'{_req(key[1])} of {old_path} ({place})')
                    continue
                entry = LeftOut(old_path, key[1], reason, passage)
                if entry not in left_out:
                    left_out.append(entry)
                continue
            wrong = []
            for part in (part.strip() for part in where.split(',')):
                match = _REQ_ID.match(part)
                if not match or int(match.group(1)) not in new_numbers[new_path]:
                    wrong.append(part or '(empty)')
            if wrong:
                absent.append(f'{", ".join(wrong)} for {_req(key[1])} of {old_path} ({place})')
                continue
            paths = targets.setdefault(key, [])
            if new_path not in paths:
                paths.append(new_path)

    for old_path in sorted(old):
        missing = {n for n in old_numbers[old_path] if (old_path, n) not in listed}
        if missing:
            noun = 'A requirement is' if len(missing) == 1 else 'Requirements are'
            problems.append(f'{noun} missing from the tables "{SECTION_HEADING}": {_reqs(missing)} of {old_path}.')
    if unknown:
        problems.append('A row is unknown: it must name an old specification of the request and a '
                        'requirement that it has: ' + '; '.join(unknown) + '.')
    contradictions = sorted(key for key in targets if key in left_in)
    if contradictions:
        problems.append('Two rows contradict each other: a requirement has a target and is also left out: '
                        + '; '.join(f'{_req(n)} of {p} (taken in {", ".join(sorted(targets[(p, n)]))}, '
                                    f'left out in {", ".join(sorted(set(left_in[(p, n)])))})'
                                    for p, n in contradictions) + '.')
    if absent:
        problems.append('The target does not exist: a target must be a heading REQ-<n> of the document '
                        'that holds the row: ' + '; '.join(absent) + '.')
    if no_reason:
        problems.append('The reason is missing: a left-out row needs a reason, then "PRD: " and a passage '
                        'in quotation marks or None: ' + '; '.join(no_reason) + '.')

    for paths in targets.values():
        paths.sort()
    # sorted() is stable, so rows of one requirement keep the order in which
    # they were read.
    return Comparison(problems, targets, sorted(left_out, key=lambda e: (e.path, e.number)), unnumbered)


# --- The PRD -------------------------------------------------------------

def _ids(text):
    return {(kind, int(number)) for kind, number in _IDENTIFIER.findall(text or '')}


def _id(identifier):
    kind, number = identifier
    return f'{kind}-{number:02d}'


def _claimed(text):
    """The identifiers a specification names in its header row ``Supports``
    and in its line ``Claims PRD acceptance criteria``.

    The header row is found as ``fill_governing_prds.governing_prd_row``
    finds ``Governing PRD``: the first table row before the first ``##``
    heading whose first cell is the name."""
    found = set()
    for line in (text or '').splitlines():
        if line.startswith('## '):
            break
        if not line.lstrip().startswith('|'):
            continue
        cells = _split_row(line)
        if cells and _MARKS.sub('', cells[0]).strip() == _SUPPORTS:
            found |= _ids(' '.join(cells[1:]))
            break
    for _, line in _without_fenced_code(text or ''):
        match = _CLAIMS.search(line)
        if match:
            found |= _ids(line[match.end():])
    return found


def _defined(prd):
    """The identifiers the PRD defines."""
    found = set()
    for _, line in _without_fenced_code(prd or ''):
        match = _DEFINITION.match(line)
        if match:
            found.add((match.group(1), int(match.group(2))))
    return found


def _normal_space(text):
    return _SPACE.sub(' ', text or '').strip()


def prd_problems(prd, old, new, left_out):
    """The sentences for REQ-06's two rules: the identifiers and the
    passages. ``left_out`` is ``compare``'s list; every entry of it is
    checked, and a sentence that two entries give stands once."""
    old = old or {}
    new = new or {}
    problems = []
    defined = _defined(prd)
    claimed = {}
    for path in sorted(old):
        for identifier in _claimed(old[path]):
            claimed.setdefault(identifier, []).append(path)
    kept = set()
    for path in new:
        kept |= _claimed(new[path])
    for identifier in sorted(claimed):
        if identifier in defined and identifier not in kept:
            problems.append(
                f'{_id(identifier)}, which {", ".join(claimed[identifier])} names, stands in no new '
                f'specification\'s "{_SUPPORTS}" row or "Claims PRD acceptance criteria" line, and the PRD '
                f'still defines it, so the PRD needs an amendment first.')
    # The row's passage reads \| as |, so the PRD's text does too.
    prd_text = _normal_space((prd or '').replace('\\|', '|'))
    for path, number, _reason, passage in left_out or []:
        if passage is None:
            continue
        passage_text = _normal_space(passage)
        if passage_text and passage_text in prd_text:
            sentence = (f'{_req(number)} of {path} is left out, but its passage "{passage_text}" still stands '
                        f'in the PRD, so the PRD needs an amendment first.')
            if sentence not in problems:
                problems.append(sentence)
    return problems

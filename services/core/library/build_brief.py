"""
Reshape Features REQ-14: what Core reads in the text of a build brief.

- ``covered_paths(text, brief_path)``: the files that the column "Specs and
  REQ ranges" of the brief's tracks table links to.
- ``approval(text)``: the value that makes the brief approved, or None.
- ``header_statuses(text)``: every value of a row or a line ``Status`` or
  ``Document status`` in the header (Documents by Status REQ-02).

These are functions of text only: they read no file and no database, and
import nothing from Django. The caller sorts out which covered path is a
Feature Specification. The Markdown helpers are those of
``capability_table``.
"""

from __future__ import annotations

import posixpath
import re

from . import capability_table

__all__ = ['COVERS_COLUMN', 'covered_paths', 'approval', 'header', 'header_statuses']

COVERS_COLUMN = 'Specs and REQ ranges'

_SECOND_LEVEL = re.compile(r'^ {0,3}##(?!#)(?:[ \t]|$)')
_PLACEHOLDER = re.compile(r'<[^<>]*>')
_DASHES = ('-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212')
_NOT_APPROVED = ('not yet', 'pending')
_STATUS_NAMES = ('status', 'document status')
_STATUS_LINE = re.compile(r'^\s*(?:[-*+]\s+)?(status|document status)\s*:\s*(.*?)\s*$', re.IGNORECASE)


def _words(cell: str) -> str:
    """A cell as plain words, for comparing names: links as their text, no
    bold or code marks, spaces folded, case folded."""
    return ' '.join(capability_table._plain(cell).split()).casefold()


# ------------------------------------------------------------ the coverage

def covered_paths(text: str, brief_path: str) -> list[str]:
    """The paths in the brief's repository of every file that a cell of the
    column "Specs and REQ ranges" links to, in the order of the brief, each
    once. ``brief_path`` is the brief's path in its repository. A link is
    resolved against the brief's folder, and its fragment is cut. A link
    with a scheme, one that leaves the repository and an image name no file
    of the repository. A table in fenced code is no table."""
    folder = posixpath.dirname(brief_path)
    column = _words(COVERS_COLUMN)
    paths = []
    for head, rows in capability_table._tables(capability_table._without_fenced_code(text)):
        names = [_words(cell) for cell in head]
        if column not in names:
            continue
        index = names.index(column)
        for _number, cells in rows:
            if index >= len(cells):
                continue
            for match in capability_table._LINK.finditer(cells[index]):
                if match.group(0).startswith('!'):
                    continue
                target = match.group(2).split('#', 1)[0].strip()
                if not target or capability_table._URL_SCHEME.match(target):
                    continue
                joined = target if target.startswith('/') else posixpath.join(folder, target)
                path = capability_table._normal(joined)
                if not path or path in ('.', '..') or path.startswith('../'):
                    continue
                if path not in paths:
                    paths.append(path)
    return paths


# ------------------------------------------------------------ the approval

def header(text: str) -> list[str]:
    """The lines of the brief's header: the text before the first heading of
    the second level that is outside a fenced code block, fenced code
    blanked."""
    lines = []
    for _number, line in capability_table._without_fenced_code(text):
        if _SECOND_LEVEL.match(line):
            break
        lines.append(line)
    return lines


def header_statuses(text: str) -> list[str]:
    """Documents by Status REQ-02: every value of the rows and the lines
    ``Status`` and ``Document status`` of the header (``header``), the rows
    first, each in the order of the text. The values are without marks for
    bold text and code, as ``approval`` reads them; an empty value is kept,
    and the caller decides what it means. Only text is read."""
    lines = header(text)
    values = []
    for head, rows in capability_table._tables(list(enumerate(lines, start=1))):
        for cells in [head] + [cells for _number, cells in rows]:
            if len(cells) < 2:
                continue
            if _words(cells[0]) in _STATUS_NAMES:
                values.append(capability_table._clean(cells[1]))
    for line in lines:
        if capability_table._split_row(line) is not None:
            continue
        match = _STATUS_LINE.match(capability_table._clean(line))
        if match:
            values.append(match.group(2))
    return values


def _approved_by(value: str) -> bool:
    """A row ``Approved by`` makes the brief approved: its value is not empty,
    has no placeholder in angle brackets, and does not start with a dash,
    "Not yet" or "Pending"."""
    if not value or _PLACEHOLDER.search(value):
        return False
    if value.startswith(_DASHES):
        return False
    return not value.casefold().startswith(_NOT_APPROVED)


def _status_approved(value: str) -> bool:
    return value.casefold().startswith('approved')


def approval(text: str) -> str | None:
    """The value that makes the brief approved, by REQ-14's two rules, or
    None when it is not approved.

    - The value of a row ``Approved by`` that makes it approved comes first.
    - Else the value of a row or a line ``Status`` or ``Document status``
      that starts with "Approved"; a row before a line.

    Only the header counts (``header``). Marks for bold text and code do not
    matter in either value, and the value returned is without them."""
    lines = header(text)
    status = None
    for head, rows in capability_table._tables(list(enumerate(lines, start=1))):
        for cells in [head] + [cells for _number, cells in rows]:
            if len(cells) < 2:
                continue
            name = _words(cells[0])
            value = capability_table._clean(cells[1])
            if name == 'approved by' and _approved_by(value):
                return value
            if status is None and name in _STATUS_NAMES and _status_approved(value):
                status = value
    if status is not None:
        return status
    for line in lines:
        if capability_table._split_row(line) is not None:
            continue
        match = _STATUS_LINE.match(capability_table._clean(line))
        if match and _status_approved(match.group(2)):
            return match.group(2)
    return None

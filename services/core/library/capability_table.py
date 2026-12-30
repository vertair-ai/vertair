"""
A PRD's capability table, read by one rule — feature-view.md REQ-07.

``read(text, prd_path, features)`` is a function of text. It reads no file
and no database and imports nothing from Django: the caller (track B2,
``library/features.py``) reads the PRD and the feature files from ``main``
and passes in what Core knows.

- ``text`` is the PRD's Markdown.
- ``prd_path`` is the PRD's path in its repository, such as
  ``prds/work-in-the-ui/PRD.md``.
- ``features`` lists every Feature Specification of the same repository as
  ``{'path': ..., 'governed': bool}``. ``governed`` is true when this PRD
  governs it. A document exists when its path is in this list. A leading
  name matches only entries whose ``governed`` is true.

It returns ``{'planned': [...], 'unreadable': reason or None}``. Each planned
entry is ``{'key_name', 'name', 'paths'}``: ``key_name`` is the part of the
key after ``<PRD id>:``, ``name`` the display name of REQ-08, and ``paths``
the missing file's path, or empty when the row names no file. When the PRD
is not readable, ``planned`` is empty.

The rule:

1. Fenced code is removed first, so a table inside it does not count.
2. The capability table is the one table whose header has exactly one cell
   that starts with "Capability", exactly one that ends with
   "Classification" and exactly one that starts with "Detailed
   specification", in any letter case. Bold and code marks are ignored in
   every cell, and ``\\|`` is a character of a cell, not its border. No such
   table, more than one, or a data row with another number of cells than the
   header makes the PRD not readable. A line without a pipe directly below
   the delimiter or a row is a row with one cell, unless it begins another
   block: a heading, a list item, a block quote, a fence, a thematic break
   or an HTML comment, which ends the table.
3. A row is planned only when its classification is "Required" or
   "Optional", in any letter case.
4. A row's documents are the ``.md`` files in a folder named ``features``
   that its specification cell names, as links or code text, resolved
   against the PRD's folder, without an anchor. When it names none, the
   leading name of the specification cell, then that of the capability, is
   matched against the file names of the specifications this PRD governs;
   a match is the row's document.
5. A row without a document — none of whose documents exists — is left out
   when the table has a column headed "Stage" whose cell contains the word
   "deferred" or "candidate" or the words "not built".
6. Each named file that does not exist makes one planned feature, keyed by
   the file name without ``.md``. A row that names no file and matches no
   leading name makes one, keyed by the capability's leading name in small
   letters with hyphens. Rows that give the same key make one feature, with
   the name of the first.
"""

from __future__ import annotations

import posixpath
import re

__all__ = ['read']

_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
# A line that begins another block of Markdown, and so ends a table: a
# heading, a list item, a block quote, a fence, a thematic break, or an HTML
# comment, which PRDs carry.
_BLOCK_START = re.compile(
    r'^ {0,3}(?:#{1,6}(?:\s|$)|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|`{3,}|~{3,}'
    r'|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|<!--)'
)
_DELIMITER_CELL = re.compile(r'^:?-+:?$')
_LINK = re.compile(r'!?\[((?:\\.|[^\]\\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+(?:"[^"]*"|\'[^\']*\'))?\s*\)')
_CODE = re.compile(r'(`+)(.+?)\1')
_MARKS = re.compile(r'\*\*|__|`')
_STAGE_WORDS = re.compile(r'\b(?:deferred|candidate|not\s+built)\b', re.IGNORECASE)
_LEADING_NUMBER = re.compile(r'^\s*\d+(?:\.\d+)*[.)]?\s+')
_LEADING_STOP = re.compile(r'[,:;(\[{]|\s[-\u2013\u2014]\s')
_NOT_ALNUM = re.compile(r'[^a-z0-9]+')
_URL_SCHEME = re.compile(r'^[a-z][a-z0-9+.-]*:', re.IGNORECASE)
# A trailing section reference: "(§4.2)", "— §4", "(see section 3.1)", "§ 7.8".
_SECTION_REF = re.compile(
    r'\s*(?:[-\u2013\u2014,;:]\s*)?[(\[]?\s*(?:see\s+)?(?:§+\s*|sections?\s+)[\d.]*\d(?:\s*[-\u2013,]\s*§?\s*[\d.]*\d)*\s*[)\]]?\s*$',
    re.IGNORECASE,
)


def read(text, prd_path, features):
    lines = _without_fenced_code(text or '')
    tables = [t for t in _tables(lines) if _columns(t[0]) is not None]
    if not tables:
        return _unreadable('it has no capability table, with one column that starts with "Capability", '
                           'one that ends with "Classification" and one that starts with "Detailed specification"')
    if len(tables) > 1:
        return _unreadable(f'it has {len(tables)} capability tables, and only one may have that header')

    header, rows = tables[0]
    for number, row in rows:
        if len(row) != len(header):
            return _unreadable(f"the capability table's row on line {number} has {len(row)} cells "
                               f'and its header has {len(header)}')

    capability_at, classification_at, specification_at, stage_at = _columns(header)
    prd_folder = posixpath.dirname(prd_path or '')
    existing = set()
    governed = {}
    for entry in features or ():
        path = _normal(entry.get('path') or '')
        if not path:
            continue
        existing.add(path)
        if entry.get('governed'):
            governed.setdefault(_slug(_stem(path)), []).append(path)

    planned = []
    by_key = {}
    for _number, row in rows:
        if _clean(row[classification_at]).lower() not in ('required', 'optional'):
            continue
        specification = row[specification_at]
        capability = row[capability_at]
        files = _named_files(specification, prd_folder)

        if files:
            missing = [path for path in files if path not in existing]
            has_document = len(missing) < len(files)
            entries = [(_stem(path), _file_words(path), [path]) for path in missing]
        else:
            matched = (_governed_match(_leading_name(specification), governed)
                       or _governed_match(_leading_name(capability), governed))
            has_document = matched is not None
            key_name = _slug(_leading_name(capability))
            entries = [] if has_document or not key_name else [(key_name, _capability_words(capability), [])]

        if not has_document and stage_at is not None and _STAGE_WORDS.search(_clean(row[stage_at])):
            continue

        for key_name, name, paths in entries:
            if key_name in by_key:
                known = by_key[key_name]['paths']
                known.extend(p for p in paths if p not in known)
                continue
            by_key[key_name] = {'key_name': key_name, 'name': name, 'paths': list(paths)}
            planned.append(by_key[key_name])

    return {'planned': planned, 'unreadable': None}


def _unreadable(reason):
    return {'planned': [], 'unreadable': reason}


# --- Markdown ------------------------------------------------------------

def _without_fenced_code(text):
    """The lines of ``text`` as (number from 1, line), fenced code blanked."""
    out = []
    fence = None
    for number, line in enumerate(text.splitlines(), start=1):
        match = _FENCE.match(line)
        if fence is None:
            if match:
                fence = match.group(1)
                out.append((number, ''))
            else:
                out.append((number, line))
            continue
        if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= len(fence) \
                and not line.strip()[len(match.group(1)):].strip():
            fence = None
        out.append((number, ''))
    return out


def _split_row(line):
    """The cells of a table line, split on pipes that are not ``\\|``, or
    None when the line has no such pipe."""
    stripped = line.strip()
    if '|' not in stripped.replace('\\|', ''):
        return None
    cells = []
    current = []
    border_at_end = False
    i = 0
    while i < len(stripped):
        char = stripped[i]
        if char == '\\' and i + 1 < len(stripped) and stripped[i + 1] == '|':
            current.append('|')
            i += 2
            continue
        if char == '|':
            cells.append(''.join(current))
            current = []
            border_at_end = i == len(stripped) - 1
        else:
            current.append(char)
        i += 1
    cells.append(''.join(current))
    if stripped.startswith('|'):
        cells = cells[1:]
    if border_at_end:
        cells = cells[:-1]
    return [cell.strip() for cell in cells]


def _tables(lines):
    """Each table as (header cells, [(line number, cells)])."""
    tables = []
    i = 0
    while i + 1 < len(lines):
        header = _split_row(lines[i][1])
        delimiter = _split_row(lines[i + 1][1])
        if header and delimiter and len(header) == len(delimiter) \
                and all(_DELIMITER_CELL.match(cell.replace(' ', '')) for cell in delimiter):
            rows = []
            j = i + 2
            while j < len(lines) and lines[j][1].strip():
                cells = _split_row(lines[j][1])
                if cells is None:
                    # A line without a pipe, directly below the table, is
                    # still a row with one cell, unless it begins another
                    # block.
                    if _BLOCK_START.match(lines[j][1]):
                        break
                    cells = [lines[j][1].strip()]
                rows.append((lines[j][0], cells))
                j += 1
            tables.append((header, rows))
            i = j
        else:
            i += 1
    return tables


def _columns(header):
    """(capability, classification, specification, stage or None) for a
    capability table's header, or None for any other table."""
    cells = [_clean(cell).lower() for cell in header]
    capability = [i for i, cell in enumerate(cells) if cell.startswith('capability')]
    classification = [i for i, cell in enumerate(cells) if cell.endswith('classification')]
    specification = [i for i, cell in enumerate(cells) if cell.startswith('detailed specification')]
    if len(capability) != 1 or len(classification) != 1 or len(specification) != 1:
        return None
    stage = [i for i, cell in enumerate(cells) if cell == 'stage']
    return capability[0], classification[0], specification[0], (stage[0] if len(stage) == 1 else None)


def _clean(cell):
    """A cell's text without bold and code marks."""
    return _MARKS.sub('', cell).strip()


def _plain(cell):
    """A cell's text with links as their text and without bold and code marks."""
    return _clean(_LINK.sub(lambda m: m.group(1), cell))


# --- Documents -----------------------------------------------------------

def _normal(path):
    path = path.strip().lstrip('/')
    return posixpath.normpath(path) if path else ''


def _stem(path):
    name = posixpath.basename(path)
    return name[:-3] if name.endswith('.md') else name


def _named_files(cell, prd_folder):
    """The ``.md`` files in a folder named ``features`` that a cell names, as
    links or code text, resolved against the PRD's folder, in order."""
    targets = [m.group(2) for m in _LINK.finditer(cell)]
    targets += [m.group(2).strip() for m in _CODE.finditer(_LINK.sub('', cell))]
    files = []
    for target in targets:
        target = target.split('#', 1)[0].strip()
        if not target.endswith('.md') or _URL_SCHEME.match(target):
            continue
        path = _normal(target if target.startswith('/') else posixpath.join(prd_folder, target))
        if path == '..' or path.startswith('../'):
            continue
        if posixpath.basename(posixpath.dirname(path)) != 'features':
            continue
        if path not in files:
            files.append(path)
    return files


def _leading_name(cell):
    text = _LEADING_NUMBER.sub('', _plain(cell), count=1)
    return _LEADING_STOP.split(text, maxsplit=1)[0].strip()


def _slug(text):
    return _NOT_ALNUM.sub('-', text.lower()).strip('-')


def _governed_match(leading, governed):
    slug = _slug(leading)
    if not slug:
        return None
    paths = governed.get(slug, [])
    return paths[0] if len(paths) == 1 else None


# --- Display names (REQ-08) ----------------------------------------------

def _file_words(path):
    words = _stem(path).replace('-', ' ').strip()
    return words[:1].upper() + words[1:]


def _capability_words(cell):
    text = _plain(cell)
    return _SECTION_REF.sub('', text).strip() or text

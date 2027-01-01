"""
The reference of a chat message — Chat on every page, REQ-07 and REQ-08
(Core's side). Each message of a person may name the page that the person
has open, as the key ``reference`` of the body of
``POST /api/chat/sessions/<id>/messages``::

    {"page": str, "address": str,
     "open"?: {"kind": "work-item" | "document" | "feature", "id": str,
               "title": str, "type"?: str},
     "unsaved"?: bool}

``check`` applies REQ-08's rules and nothing more. It does not look up the
named thing: the agent reads it with its own right, so a false reference
gives no access (REQ-08, "No lookup").

- An unknown field, a missing required field or a wrong type is refused.
- ``type`` is required when ``open.kind`` is ``work-item`` and refused for
  the other kinds. ``unsaved`` is a boolean and needs ``open.kind``
  ``document``.
- No string holds a line break. Each break that ``str.splitlines`` knows
  counts, so the line separators U+2028 and U+2029 do too: the chat process
  puts the reference on the last line of the message, and a break inside a
  value could look like a line of the person's text.
- ``address`` begins with ``#/`` and holds no white space, no control
  character and none of ``( ) [ ] { } < >``: it later stands in a Markdown
  link. The addresses ``formatRoute`` makes hold none of them.
- ``title`` is at most ``TITLE_MAX`` characters, ``address`` at most
  ``ADDRESS_MAX`` and any other string at most ``VALUE_MAX``. The browser
  cuts a longer title, leaves the filters out of a longer address and
  leaves ``open`` out when its id is longer.
"""

from __future__ import annotations

import unicodedata

TITLE_MAX = 500
ADDRESS_MAX = 2000
VALUE_MAX = 200

KINDS = ('work-item', 'document', 'feature')
KIND_WORK_ITEM = 'work-item'
KIND_DOCUMENT = 'document'

REFERENCE_KEYS = ('page', 'address', 'open', 'unsaved')
OPEN_KEYS = ('kind', 'id', 'title', 'type')
ADDRESS_START = '#/'
BRACKETS = frozenset('()[]{}<>')


class Refused(ValueError):
    """The reference breaks a rule; the message is the reason."""


def check(value) -> tuple[dict | None, str | None]:
    """The checked reference and None, or None and the reason it is refused.

    The checked reference holds the given fields only, in a fixed order, with
    their values unchanged."""
    try:
        return _reference(value), None
    except Refused as refused:
        return None, str(refused)


def _reference(value) -> dict:
    fields = _object(value, 'reference', REFERENCE_KEYS, required=('page', 'address'))
    checked = {
        'page': _string(fields['page'], 'page', VALUE_MAX),
        'address': _address(fields['address']),
    }
    opened = None
    if 'open' in fields:
        opened = _open(fields['open'])
        checked['open'] = opened
    if 'unsaved' in fields:
        unsaved = fields['unsaved']
        if not isinstance(unsaved, bool):
            raise Refused('unsaved must be a boolean')
        if opened is None or opened['kind'] != KIND_DOCUMENT:
            raise Refused(f'unsaved needs open.kind {KIND_DOCUMENT!r}')
        checked['unsaved'] = unsaved
    return checked


def _open(value) -> dict:
    fields = _object(value, 'open', OPEN_KEYS, required=('kind', 'id', 'title'))
    kind = _string(fields['kind'], 'open.kind', VALUE_MAX)
    if kind not in KINDS:
        raise Refused(f'open.kind must be one of {list(KINDS)}')
    checked = {
        'kind': kind,
        'id': _string(fields['id'], 'open.id', VALUE_MAX),
        'title': _string(fields['title'], 'open.title', TITLE_MAX, empty=True),
    }
    if kind == KIND_WORK_ITEM:
        if 'type' not in fields:
            raise Refused(f'open.type is required when open.kind is {KIND_WORK_ITEM!r}')
        checked['type'] = _string(fields['type'], 'open.type', VALUE_MAX)
    elif 'type' in fields:
        raise Refused(f'open.type is allowed only when open.kind is {KIND_WORK_ITEM!r}')
    return checked


def _object(value, name: str, keys: tuple[str, ...], *, required: tuple[str, ...]) -> dict:
    if not isinstance(value, dict):
        raise Refused(f'{name} must be an object')
    unknown = set(value) - set(keys)
    if unknown:
        raise Refused(f'{name} has unknown fields: {sorted(unknown)}')
    missing = [key for key in required if key not in value]
    if missing:
        raise Refused(f'{name} lacks the fields {missing}')
    return value


def _string(value, name: str, most: int, *, empty: bool = False) -> str:
    if not isinstance(value, str):
        raise Refused(f'{name} must be a string')
    if not empty and not value:
        raise Refused(f'{name} must not be empty')
    if len(value) > most:
        raise Refused(f'{name} is longer than {most} characters')
    if _has_line_break(value):
        raise Refused(f'{name} holds a line break')
    return value


def _address(value) -> str:
    address = _string(value, 'address', ADDRESS_MAX)
    if not address.startswith(ADDRESS_START):
        raise Refused(f'address must begin with {ADDRESS_START!r}')
    for char in address:
        if char.isspace():
            raise Refused('address holds a space')
        if char in BRACKETS:
            raise Refused('address holds a bracket')
        if unicodedata.category(char) == 'Cc':
            raise Refused('address holds a control character')
    return address


def _has_line_break(value: str) -> bool:
    # splitlines breaks at \n, \r, \v, \f, \x1c-\x1e, \x85, U+2028 and U+2029.
    return len((value + 'x').splitlines()) > 1

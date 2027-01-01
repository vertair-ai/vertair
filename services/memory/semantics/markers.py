"""Comment markers in a heading's text.

A comment on a heading leaves a marker at the end of the heading's text:
``[💬](#md-thread-…)`` while the thread is open, ``[✅](#md-thread-…)`` once it
is resolved, with or without spaces or tabs in front of it. A marker is not
part of the heading: every reader of a title, a section name, an identifier
or an anchor drops it and changes nothing else.
"""

from __future__ import annotations

import re

MARKER = re.compile(r'[ \t]*\[(?:💬|✅)\]\(#md-thread-[^)\s]*\)')


def strip_markers(text: str) -> str:
    """``text`` without its comment markers and the spaces or tabs before
    each; everything else stays as it is."""
    return MARKER.sub('', text)


def strip_markers_with_offsets(text: str) -> tuple[str, list[int]]:
    """``strip_markers(text)``, and for each of its characters the index in
    ``text`` it came from, so that a span found in the stripped text can be
    placed in the unchanged text."""
    kept: list[str] = []
    origin: list[int] = []
    position = 0
    for found in MARKER.finditer(text):
        kept.append(text[position:found.start()])
        origin.extend(range(position, found.start()))
        position = found.end()
    kept.append(text[position:])
    origin.extend(range(position, len(text)))
    return ''.join(kept), origin

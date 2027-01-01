"""
The read of every move that a work item can make — work-item paths REQ-12.

  GET  /api/work-item-moves           the table of moves, the starts, the six
                                      paths and "What can happen on the way",
                                      built by ``workitems.move_paths.drawing``

A person route with the same access as the lifecycle read
(``library.semantics.lifecycle``): a person's session holding
``artifacts.change_artifact``, else 401 with ``login``. It names no
``read_scope``, so a chat's token and an agent token are refused 403. It
takes no project: every person who may open the Workflow page gets the same
answer. Only ``GET``; every other method is 405. The read writes nothing.
"""

from __future__ import annotations

from django.http import JsonResponse

from workitems.move_paths import drawing

from .views import library_view


@library_view(['GET'])
def work_item_moves(request, caller):
    """REQ-12: the drawing of every path of a work item."""
    return JsonResponse(drawing())

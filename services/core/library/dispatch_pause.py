"""
A project's dispatch pause through the library API (quota-aware-dispatch.md REQ-07):

  GET  /api/projects/<project>/dispatch-pause   the present pause and the
                                                number of held items:
                                                ``{"pause": {"startedAt",
                                                "resetAt"} or null,
                                                "held": <number>}``

The pause record is ScrumMaster's Redis key ``vertair:dispatch:pause:<project>``,
the JSON ``{id, startedAt, resetAt}``; ScrumMaster is its only writer, and this
route only reads it. A missing key is a null pause. ``held`` counts the
project's hold records, read by ``workitems.admin.read_admission_records``.
The project's name is written in the key as in the keys of the hold records.

When Redis cannot be read, or a record is not its format, the route answers
503 and never a null pause: a null pause would read as "dispatch runs". A
pause record that is not a JSON object with the two times is not its format.

The access rule is that of ``GET /api/work-items`` (``library.work_items``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403.
"""

from __future__ import annotations

import json
from datetime import datetime

import redis
from django.http import JsonResponse

from workitems import redis_client, registry
from workitems.admin import AdmissionRecordsUnreadable, read_admission_records

from .views import _is_storable, library_view


def pause_key(project: str) -> str:
    return f'vertair:dispatch:pause:{registry.normalize_project_name(project)}'


def _is_time(value) -> bool:
    if not isinstance(value, str):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def _parse_pause(raw, key: str) -> dict | None:
    if raw is None:
        return None  # A missing key is a null pause.
    try:
        value = json.loads(raw)
    except (TypeError, ValueError) as err:
        raise AdmissionRecordsUnreadable(f'{key} is not JSON') from err
    if not isinstance(value, dict):
        raise AdmissionRecordsUnreadable(f'{key} is not a JSON object')
    if not (_is_time(value.get('startedAt')) and _is_time(value.get('resetAt'))):
        raise AdmissionRecordsUnreadable(f'{key} does not hold the two times')
    return {'startedAt': value['startedAt'], 'resetAt': value['resetAt']}


def read_pause(project: str) -> dict:
    """``{"pause", "held"}`` for `project`. Read only. Raises
    ``AdmissionRecordsUnreadable`` when a record cannot be read."""
    key = pause_key(project)
    try:
        client = redis_client.get_client()
        raw = client.get(key)
    except (redis.RedisError, OSError) as err:
        raise AdmissionRecordsUnreadable(str(err)) from err
    pause = _parse_pause(raw, key)
    _flights, holds = read_admission_records(project, client)
    return {'pause': pause, 'held': len(holds)}


@library_view(['GET'])
def read(request, caller, project):
    if not _is_storable(project):
        return JsonResponse({'error': 'project holds a character that cannot be stored'}, status=400)
    try:
        return JsonResponse(read_pause(project))
    except AdmissionRecordsUnreadable as err:
        return JsonResponse({'error': f'the dispatch pause cannot be read: {err}'}, status=503)

"""The pass over sessions and notes is bounded (BF-134).

``run_indexer`` used to index every changed session and note in one turn of
its loop, reading no event and writing no heartbeat until the pass ended:
with many changed sessions, one turn lasted for hours. Now each turn gives
the two passes together about ``run_indexer.LIBRARY_TURN_SECONDS``, checked
between records, as the library pass gets (BF-080,
``test_index_library_turns.py``), and the loop comes back to its start before
it goes on.

Here the archive's listing is a fake one, served in pages of ``PAGE``
sessions, with its cursor the position of the next session. The pass,
``follow._follow_archive``, and the cursor it stores are real. A limit that
is always reached makes each call index exactly one session (the first
record of a call is always tried), so nothing waits on a real clock. The
loop's tests stub the command's other collaborators as
``test_index_library_turns.py`` does, and end the loop by SIGTERM, sent from
the event read once the sessions are caught up.
"""

import contextlib
import os
import signal

import pytest
from django.core.management import call_command

from index import follow, reads, store
from index.management.commands import run_indexer
from index.models import IndexCursor, IndexFailure

pytestmark = pytest.mark.django_db(transaction=True)

PAGE = 3


def _reached():
    return True


def _cursor():
    return IndexCursor.objects.filter(name=follow.SESSIONS).first()


def _caught_up():
    row = _cursor()
    return row is not None and row.caught_up


@pytest.fixture(autouse=True)
def _no_pass_in_hand(monkeypatch):
    """Each test begins with no pass kept in the process, and leaves none."""
    monkeypatch.setattr(follow, '_archive_passes', {})


class _Archive:
    """The fake listing's state. Append session ids to ``sessions`` before
    the pass. ``calls`` records ``('page', cursor)`` for each listing and
    ``('session', id)`` for each session indexed. ``failing`` names sessions
    whose indexing raises, ``stale_once`` refuses the next listing as stale,
    and ``on_session`` is called before each session is indexed."""

    def __init__(self):
        self.sessions, self.calls = [], []
        self.failing, self.stale_once, self.on_session = set(), False, None


@pytest.fixture
def archive(monkeypatch):
    """A fake listing of changed sessions, served through ``reads``
    (``_Archive``); the notes' listing is empty."""
    archive = _Archive()
    sessions, calls = archive.sessions, archive.calls

    def sessions_changed(cursor):
        calls.append(('page', cursor))
        if archive.stale_once:
            archive.stale_once = False
            raise reads.StaleCursor('issued before the rebuild')
        start = int(cursor or 0)
        page = sessions[start:start + PAGE]
        return {'sessions': page, 'cursor': str(start + len(page)), 'more': start + PAGE < len(sessions)}

    def index_session(session_id):
        calls.append(('session', session_id))
        if archive.on_session is not None:
            archive.on_session(session_id)
        if session_id in archive.failing:
            raise ValueError('a session that cannot be indexed')

    monkeypatch.setattr(follow.reads, 'sessions_changed', sessions_changed)
    monkeypatch.setattr(follow.reads, 'notes_changed', lambda cursor: {'notes': [], 'cursor': '', 'more': False})
    monkeypatch.setattr(follow, 'index_session', index_session)
    return archive


def _indexed(calls):
    return [call[1] for call in calls if isinstance(call, tuple) and call[0] == 'session']


def _ids(n):
    return [f'session-{i}' for i in range(n)]


def test_a_reached_limit_ends_the_pass_after_the_record_in_hand(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(5)

    assert follow.follow_sessions(limit=_reached) == 1

    assert _indexed(calls) == ['session-0']
    assert follow.archive_left(follow.SESSIONS)
    assert not _caught_up()


def test_the_next_call_continues_with_the_next_record_and_repeats_none(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(7)                            # three pages: 3, 3 and 1

    turns = 0
    while True:
        assert follow.follow_sessions(limit=_reached) == 1
        turns += 1
        if not follow.archive_left(follow.SESSIONS):
            break
        assert turns < 20

    assert _indexed(calls) == sessions             # each once, in order
    assert turns == len(sessions)
    assert _caught_up()


def test_a_page_larger_than_one_turn_is_finished_and_its_cursor_stored(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(5)                            # a page of 3, then one of 2

    stored = []
    for _ in range(3):
        follow.follow_sessions(limit=_reached)
        stored.append(_cursor().cursor)

    # The cursor moves only once every session of its page was tried; the
    # page is listed once, and each call continues it.
    assert stored == ['', '', '3']
    assert [call for call in calls if call[0] == 'page'] == [('page', '')]
    assert _indexed(calls) == sessions[:3]

    while follow.archive_left(follow.SESSIONS):
        follow.follow_sessions(limit=_reached)
    assert _indexed(calls) == sessions
    assert _cursor().cursor == '5'


def test_an_unfinished_pass_is_not_recorded_as_caught_up(archive):
    sessions = archive.sessions
    sessions += _ids(3)
    store.request_catch_up(follow.SESSIONS)        # requested 1 when the pass begins

    follow.follow_sessions(limit=_reached)
    store.request_catch_up(follow.SESSIONS)        # requested 2 while it runs
    row = _cursor()
    assert (row.caught_up, row.completed, row.last_round_at) == (False, 0, None)

    follow.follow_sessions(limit=_reached)
    row = _cursor()
    assert (row.caught_up, row.completed, row.last_round_at) == (False, 0, None)

    follow.follow_sessions(limit=_reached)         # the last session
    row = _cursor()
    assert not follow.archive_left(follow.SESSIONS)
    assert row.caught_up and row.last_round_at is not None
    assert (row.requested, row.completed) == (2, 1)   # from when the pass began: still behind


def test_a_failing_record_is_tried_once_and_does_not_hold_back_the_records_after_it(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(4)
    archive.failing = {'session-0'}

    while True:
        follow.follow_sessions(limit=_reached)
        if not follow.archive_left(follow.SESSIONS):
            break

    assert _indexed(calls) == sessions
    assert IndexFailure.objects.filter(source_key='session:session-0', attempts=1).exists()
    assert _caught_up()


def test_a_session_that_changes_while_its_page_is_in_hand_is_indexed_again(monkeypatch):
    """The archive lists a session once, at its newest change."""
    changes, calls = {'session-0': 1, 'session-1': 2}, []

    def sessions_changed(cursor):
        rows = sorted((seq, sid) for sid, seq in changes.items() if seq > int(cursor or 0))
        return {'sessions': [sid for _, sid in rows], 'cursor': str(rows[-1][0]) if rows else cursor, 'more': False}

    monkeypatch.setattr(follow.reads, 'sessions_changed', sessions_changed)
    monkeypatch.setattr(follow, 'index_session', calls.append)

    follow.follow_sessions(limit=_reached)         # session-0
    changes['session-0'] = 3                       # it goes on before the page ends
    follow.follow_sessions(limit=_reached)         # session-1, the end of the page
    assert calls == ['session-0', 'session-1']
    assert _cursor().cursor == '2'                 # the new change is still ahead

    follow.follow_sessions()
    assert calls == ['session-0', 'session-1', 'session-0']
    assert _cursor().cursor == '3'


def test_a_stale_cursor_inside_a_pass_lists_again_from_no_cursor(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(4)                            # a page of 3, then one of 1
    for _ in range(3):
        follow.follow_sessions(limit=_reached)
    archive.stale_once = True

    follow.follow_sessions(limit=_reached)

    assert _indexed(calls) == sessions[:3] + ['session-0']
    assert _cursor().cursor == ''


def test_after_a_restart_the_page_is_read_again_from_its_stored_cursor(archive, monkeypatch):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(3)
    follow.follow_sessions(limit=_reached)
    monkeypatch.setattr(follow, '_archive_passes', {})   # a new process

    follow.follow_sessions()

    assert _indexed(calls) == ['session-0'] + sessions
    assert _caught_up()


def test_without_a_limit_the_pass_indexes_every_page_in_one_call(archive):
    sessions, calls = archive.sessions, archive.calls
    sessions += _ids(7)

    assert follow.follow_sessions() == 7

    assert _indexed(calls) == sessions
    assert not follow.archive_left(follow.SESSIONS)
    assert _caught_up() and _cursor().cursor == '7'


# --- The running loop ---------------------------------------------------------

@pytest.fixture
def indexer(monkeypatch, settings, archive):
    """Run the command over the fake listing; returns ``run``, whose result
    is ``calls`` with ``'heartbeat'`` and ``('poll', block_ms)`` added in the
    order the loop makes them."""
    settings.MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS = 3600   # a turn that waited for it would never come
    settings.MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS = 3600
    monkeypatch.setattr(run_indexer, 'LIBRARY_TURN_SECONDS', 0)
    calls = archive.calls

    class Consumer:
        consumer = 'test'
        client = None

        def __init__(self, *args, **kwargs):
            pass

        def discover(self):
            pass

        def poll(self, block_ms=0):
            calls.append(('poll', block_ms))
            if _caught_up():
                os.kill(os.getpid(), signal.SIGTERM)
            return 0

    monkeypatch.setattr(run_indexer, 'EventConsumer', Consumer)
    monkeypatch.setattr(run_indexer, 'close_old_connections', lambda: None)
    monkeypatch.setattr(run_indexer, '_heartbeat', lambda: calls.append('heartbeat'))
    monkeypatch.setattr(run_indexer, '_core_catch_ups', lambda: 0)
    monkeypatch.setattr(run_indexer, '_reembed', lambda: 0)
    monkeypatch.setattr(run_indexer, 'index_status', lambda client: {'incomplete': False, 'reasons': []})
    monkeypatch.setattr(run_indexer.store, 'request_catch_up', lambda name: None)
    monkeypatch.setattr(run_indexer.store, 'index_lock', contextlib.nullcontext)
    monkeypatch.setattr(run_indexer.follow, 'follow_platform', lambda: None)
    monkeypatch.setattr(run_indexer.follow, 'follow_library', lambda **kwargs: follow.LibraryPass(0, True))
    monkeypatch.setattr(run_indexer.follow, 'retry_failures', lambda: 0)

    def run(**options):
        before = signal.getsignal(signal.SIGTERM)
        options.setdefault('max_seconds', 30)    # a bound, should the pass never finish
        call_command('run_indexer', **options)
        assert signal.getsignal(signal.SIGTERM) is before
        return calls

    return run


def test_a_long_pass_lets_the_loop_write_the_heartbeat_and_read_events_between_turns(indexer, archive):
    sessions = archive.sessions
    sessions += _ids(5)

    calls = indexer()

    assert _indexed(calls) == sessions
    first, last = calls.index(('session', sessions[0])), calls.index(('session', sessions[-1]))
    between = calls[first:last]
    assert between.count('heartbeat') == len(sessions) - 1   # one session a turn
    polls = [call for call in between if isinstance(call, tuple) and call[0] == 'poll']
    assert polls and all(block_ms == 0 for _, block_ms in polls)   # sessions left: the read does not block
    assert _caught_up()


def test_the_sessions_are_not_caught_up_until_the_last_record(indexer, archive):
    sessions = archive.sessions
    sessions += _ids(4)
    seen = []
    archive.on_session = lambda session_id: seen.append((session_id, _caught_up()))

    indexer()

    assert seen == [(s, False) for s in sessions]
    assert _caught_up()


def test_sigterm_inside_the_pass_stops_it_after_the_record_in_hand(indexer, archive, monkeypatch):
    monkeypatch.setattr(run_indexer, 'LIBRARY_TURN_SECONDS', 3600)   # one turn would take every session
    sessions = archive.sessions
    sessions += _ids(4)

    def on_session(session_id):
        if session_id == sessions[1]:
            os.kill(os.getpid(), signal.SIGTERM)   # arrives while this session is in hand

    archive.on_session = on_session
    calls = indexer()

    assert _indexed(calls) == sessions[:2]
    assert not _caught_up()


def test_once_runs_the_pass_to_its_end(indexer, archive):
    sessions = archive.sessions
    sessions += _ids(7)

    calls = indexer(once=True, max_seconds=None)

    assert _indexed(calls) == sessions
    assert calls.count('heartbeat') == 1           # one turn
    assert _caught_up() and _cursor().cursor == '7'

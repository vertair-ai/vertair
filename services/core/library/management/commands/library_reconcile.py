"""
``python manage.py library_reconcile [--once]`` — Core learns a commit that
reached the library's ``main`` without its merge (Agent Document Access
REQ-19, §4 "Settled here" 2, E-4).

Runs in its own container from Core's image (``library-reconcile`` in
``docker-compose.yml``), which mounts ``main`` read-only. At start and then
every ``LIBRARY_RECONCILE_SECONDS``, one pass: for each registered git
document (``source`` ``git``), in Core's database,
``git log -1 --format=%H main -- <path>``; where that differs from the
recorded latest commit, REQ-18's announcement (``updated_at``, the commit,
an ``artifact.uploaded`` event ``replaced``); its log lines are labelled ``library:reconcile``.
A document whose file is gone from ``main`` is left as it is. It registers
no file: a file with no record stays without one.

The pass reads without the library's git lock (REQ-16), so it delays no save
and no merge. Only where a document's commit differs does it take the lock,
for that one document: first the lock, then the row (``select_for_update``),
as a merge takes them; it reads the record and the commit again and announces
only when they still differ, so a merge that lands during the pass is not
announced a second time, and a record deleted in the meantime is skipped.

A repository whose ``main`` has not moved since the last pass that finished
without an error is not read again: the loop keeps, for each repository, the
commit of ``main`` that pass started from. The first pass after a start, and
``--once``, read every document. A repository with no commit on ``main`` yet
has nothing to read and is skipped.

This is also how a merge whose database write failed after its commit is
announced (``coreNotified`` ``no``).

The same loop runs the In Progress pass (Definition Work Tracking REQ-14,
``artifacts.in_progress.reconcile_pass``) on every iteration. REQ-14 requires
the pass at least every 30 minutes, so the loop never waits longer than
``IN_PROGRESS_MAX_INTERVAL_SECONDS``: when ``LIBRARY_RECONCILE_SECONDS`` is
longer, the git pass still runs only once that many seconds have passed since
its last run, so the setting keeps its meaning for the git reconcile.
"""

from __future__ import annotations

import logging
import time

from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import close_old_connections, transaction

from artifacts import in_progress
from artifacts.models import SOURCE_GIT, Artifact

from library import announce, gitrepo

ACTOR = 'library:reconcile'

# REQ-14: the In Progress pass's interval must not exceed 30 minutes.
IN_PROGRESS_MAX_INTERVAL_SECONDS = 30 * 60

logger = logging.getLogger(__name__)


def reconcile_pass(seen: dict[str, str] | None = None) -> tuple[int, int]:
    """One pass. Returns (documents checked, documents announced).

    ``seen`` maps a repository's name to the commit of ``main`` that the last
    pass to finish without an error started from; a repository still at that
    commit is skipped and its documents are not counted as checked. The pass
    writes the commits it started from into ``seen`` only once it has gone
    through every document. Without ``seen``, every document is read."""
    checked = announced = 0
    # name -> (the repository, the commit of main this pass started from), or
    # None for a repository the pass does not read.
    repos: dict[str, tuple[gitrepo.Repo, str] | None] = {}
    for artifact in Artifact.objects.filter(source=SOURCE_GIT).order_by('id'):
        parts = gitrepo.split_record_path(artifact.path)
        if parts is None:
            continue
        name, relative = parts
        if name not in repos:
            repos[name] = _start_repo(name, seen)
        entry = repos[name]
        if entry is None:
            continue
        repo = entry[0]
        checked += 1
        commit = repo.latest_commit(relative)
        if not commit or commit == artifact.latest_commit:
            continue
        # A difference: look again under the lock, as a merge takes it, and
        # then the row, so a merge that landed meanwhile is not announced twice.
        with gitrepo.git_lock(), transaction.atomic():
            current = Artifact.objects.select_for_update().filter(pk=artifact.pk).first()
            if current is None:
                continue
            commit = repo.latest_commit(relative)
            if not commit or commit == current.latest_commit:
                continue
            announce.announce_change(current, commit=commit)
        announced += 1
        logger.info('%s: %s is at %s', ACTOR, artifact.path, commit)
    if seen is not None:
        seen.update({name: entry[1] for name, entry in repos.items() if entry is not None})
    return checked, announced


def _start_repo(name: str, seen: dict[str, str] | None) -> tuple[gitrepo.Repo, str] | None:
    """The repository and the commit of its ``main`` now, or None when the
    pass skips it: no such repository, no commit on ``main`` yet, or ``main``
    where ``seen`` says the last finished pass found it."""
    try:
        repo = gitrepo.Repo(name)
    except gitrepo.BadPath:
        return None
    if not repo.exists():
        return None
    try:
        main = repo.rev(gitrepo.MAIN_BRANCH)
    except gitrepo.GitError:  # ``rev-parse --verify`` fails while main has no commit
        return None
    if not main or (seen is not None and seen.get(name) == main):
        return None
    return repo, main


def loop_interval() -> int:
    """Seconds between two iterations: ``LIBRARY_RECONCILE_SECONDS``, but no
    more than the In Progress pass's 30 minutes."""
    return min(settings.LIBRARY_RECONCILE_SECONDS, IN_PROGRESS_MAX_INTERVAL_SECONDS)


class Command(BaseCommand):
    help = "Record commits that reached the library's main without Core's merge."

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='Run one pass and exit.')

    def handle(self, *args, once=False, **options):
        last_git_pass = None
        # The commit of each repository's main that the last finished pass
        # started from; empty at start, so the first pass reads every document.
        seen: dict[str, str] = {}
        while True:
            started = time.monotonic()
            if last_git_pass is None or started - last_git_pass >= settings.LIBRARY_RECONCILE_SECONDS:
                last_git_pass = started
                try:
                    checked, announced = reconcile_pass(seen)
                    self.stdout.write(f'[{ACTOR}] pass: {checked} document(s) checked, {announced} announced, '
                                      f'{time.monotonic() - started:.3f} s')
                except Exception:  # noqa: BLE001 — a failed pass is retried at the next one
                    if once:
                        raise
                    logger.exception('%s: pass failed', ACTOR)
            try:
                result = in_progress.reconcile_pass()
                self.stdout.write(f'[{ACTOR}] in-progress pass: {result.briefs} build brief(s) examined, '
                                  f'{result.set} specification(s) set In Progress, {result.empty} linking no '
                                  f'Feature Specification')
            except Exception:  # noqa: BLE001 — as above
                if once:
                    raise
                logger.exception('%s: in-progress pass failed', ACTOR)
            if once:
                return
            close_old_connections()
            time.sleep(loop_interval())

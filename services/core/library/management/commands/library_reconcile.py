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

Git finds no commit on ``main`` (``rev-parse`` exits 1) also when
``refs/heads/main`` is empty or unreadable, or names a commit that is
missing. So exit 1 means "no commit yet" only while no registered git
document of that repository has a recorded commit (a ``latest_commit`` that
is not empty). Once one has, ``main`` had a commit before, and exit 1 is a
repository that git cannot read. The database is asked this only after
exit 1, so a healthy pass makes no further query.

A repository that git cannot read (``rev-parse`` fails other than by finding
no commit on a ``main`` that never had one) does not stop the pass: its error
is logged with its name, its documents are not read, and the other
repositories are. The pass
then raises the first such error, so it is reported as failed and ``--once``
exits with it; ``seen`` keeps the repositories that were read.

This is also how a merge whose database write failed after its commit is
announced (``coreNotified`` ``no``).
"""

from __future__ import annotations

import logging
import time

from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import close_old_connections, transaction

from artifacts.models import SOURCE_GIT, Artifact

from library import announce, gitrepo

ACTOR = 'library:reconcile'

logger = logging.getLogger(__name__)


def reconcile_pass(seen: dict[str, str] | None = None) -> tuple[int, int]:
    """One pass. Returns (documents checked, documents announced).

    ``seen`` maps a repository's name to the commit of ``main`` that the last
    pass to finish without an error started from; a repository still at that
    commit is skipped and its documents are not counted as checked. The pass
    writes the commits it started from into ``seen`` only once it has gone
    through every document. Without ``seen``, every document is read.

    A repository whose ``main`` git cannot read is logged and left out, and
    the other repositories are read. That includes a ``main`` where git
    finds no commit while a document of that repository has a recorded
    commit (see ``_start_repo``). Once the others are read, and ``seen``
    holds them, the pass raises the first such error. A failed read of a
    document raises at once and leaves ``seen`` as it was."""
    checked = announced = 0
    unreadable: list[gitrepo.GitError] = []
    # name -> (the repository, the commit of main this pass started from), or
    # None for a repository the pass does not read.
    repos: dict[str, tuple[gitrepo.Repo, str] | None] = {}
    for artifact in Artifact.objects.filter(source=SOURCE_GIT).order_by('id'):
        parts = gitrepo.split_record_path(artifact.path)
        if parts is None:
            continue
        name, relative = parts
        if name not in repos:
            try:
                repos[name] = _start_repo(name, seen)
            except gitrepo.GitError as error:
                logger.error('%s: repository %s cannot be read: %s', ACTOR, name, error)
                unreadable.append(error)
                repos[name] = None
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
    if unreadable:
        raise unreadable[0]
    return checked, announced


def _start_repo(name: str, seen: dict[str, str] | None) -> tuple[gitrepo.Repo, str] | None:
    """The repository and the commit of its ``main`` now, or None when the
    pass skips it: no such repository, no commit on ``main`` yet, or ``main``
    where ``seen`` says the last finished pass found it. Any other failure of
    git raises its ``GitError``.

    Git finds no commit on ``main`` (exit 1) also when ``refs/heads/main`` is
    empty or unreadable, or names a missing commit. Exit 1 is "no commit yet"
    only when no git document of this repository has a recorded commit;
    when one has, ``main`` had a commit before and the ``GitError`` is
    raised. Only exit 1 asks the database."""
    try:
        repo = gitrepo.Repo(name)
    except gitrepo.BadPath:
        return None
    if not repo.exists():
        return None
    try:
        main = repo.rev(gitrepo.MAIN_BRANCH)
    except gitrepo.GitError as error:
        # ``rev-parse --verify --quiet`` exits 1 while main has no commit,
        # and also when refs/heads/main is empty, unreadable or names a
        # missing commit; any other exit (128 for a damaged repository) is a
        # failure. Exit 1 is "no commit yet" only if no document of this
        # repository has recorded a commit.
        if error.returncode == 1 and not _has_recorded_commit(repo):
            return None
        raise
    if not main or (seen is not None and seen.get(name) == main):
        return None
    return repo, main


def _has_recorded_commit(repo: gitrepo.Repo) -> bool:
    """Whether a registered git document of this repository, and of no
    other, has a ``latest_commit`` that is not empty. The record path's
    prefix ``git/<repo>/`` ends with its slash, so ``a`` is not judged by the
    documents of ``a-b``; ``startswith`` escapes ``_`` and ``%``."""
    return (Artifact.objects
            .filter(source=SOURCE_GIT, file__startswith=repo.record_path(''))
            .exclude(latest_commit__isnull=True)
            .exclude(latest_commit='')
            .exists())


class Command(BaseCommand):
    help = "Record commits that reached the library's main without Core's merge."

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='Run one pass and exit.')

    def handle(self, *args, once=False, **options):
        # The commit of each repository's main that the last finished pass
        # started from; empty at start, so the first pass reads every document.
        seen: dict[str, str] = {}
        while True:
            started = time.monotonic()
            try:
                checked, announced = reconcile_pass(seen)
                self.stdout.write(f'[{ACTOR}] pass: {checked} document(s) checked, {announced} announced, '
                                  f'{time.monotonic() - started:.3f} s')
            except Exception:  # noqa: BLE001 — a failed pass is retried at the next one
                if once:
                    raise
                logger.exception('%s: pass failed', ACTOR)
            if once:
                return
            close_old_connections()
            time.sleep(settings.LIBRARY_RECONCILE_SECONDS)

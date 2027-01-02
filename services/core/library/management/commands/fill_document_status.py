"""
``python manage.py fill_document_status --project <name> [--apply]`` —
Documents by Status REQ-01, REQ-02 and REQ-03.

The repository is the one that the project is connected to
(``prd_requests.project_repository``). Several projects can share one
library: the command then reads and fills the same documents, once each,
whichever of them ``--project`` names. A project that is not connected gets
the error that names it.

The operator runs it once, after ``fill_features``, first without
``--apply`` to read the list. It looks at each specification (Major-version
PRD or Feature Specification) of the project's library repository, in the
order of the paths, and prints one line for each one whose status is empty:
the path, and the status that it gets or the reason why it stays empty. The
last lines give the number for each status, the number that stays empty and
the number that already has a status. The first line says that
``fill_features`` runs first, because the feature fill sets Delivered only
on an empty status (``artifacts.delivered_fill``). No HTTP route reaches it.

The first row of REQ-02's table that applies decides:

- a specification that already has a status is unchanged, and only counted;
- a replaced one, one whose path is not under ``strategy/prds/``, one with a
  started story, one that cannot be read from ``main``, one whose header has
  no status or statuses with different header words, stays empty;
- the header word WIP gives WIP, Draft gives Draft, Approved gives Ready for
  Audit and Locked gives Audited; any other word leaves it empty.

The header is read by ``build_brief.header_statuses``. The header word is the
first word of the value, without marks for bold text or code and without
punctuation at its end; capital letters do not matter.

The latest commits of the records are read before the texts, and the texts
are read from ``main`` with one call of ``features.read_main``. That read
ignores git's exit code, so the repository given to it checks the code here:
a git error ends the command, while a file that is only missing from
``main`` is a line of the list.

Without ``--apply`` nothing is written to the database or to git. With it,
each status is written by ``artifacts.header_fill.set_from_header`` in its
own transaction with the actor ``status-fill``, and each line says what was
written. A status is never replaced, so a second run writes nothing.
"""

from __future__ import annotations

import re
from collections import Counter

from django.core.management.base import BaseCommand, CommandError

from artifacts import header_fill
from artifacts.models import SPECIFICATION_TYPE_NAMES, Artifact, ArtifactSupersession
from library import build_brief, features, gitrepo
from library.prd_requests import project_repository

FIRST_LINE = ('fill_features runs first: the feature fill sets Delivered only on an empty status, '
              'so run it, without and then with --apply, before this command')

PRDS_FOLDER = 'strategy/prds/'

# REQ-02: the header word, case folded, and the status it gives.
STATUS_OF_WORD = {
    'wip': 'WIP',
    'draft': 'Draft',
    'approved': 'Ready for Audit',
    'locked': 'Audited',
}
# The order of the totals: the ladder's order of the statuses the fill gives.
STATUS_ORDER = ('Draft', 'WIP', 'Ready for Audit', 'Audited')

REPLACED = 'It was replaced.'
NOT_UNDER_PRDS = 'It is not under strategy/prds/.'
STARTED = 'It has a story that has started.'
UNREADABLE = 'It cannot be read from main.'
NO_STATUS = 'Its header has no status.'
SEVERAL = 'Its header has more than one status.'
OTHER_WORD = 'Its header says "{word}".'

_MARKS = re.compile(r'[*_`~]+')
# Punctuation at the end of a word (and marks, which carry no letter).
_TRAILING = re.compile(r'[\W_]+$')
_LEADING = re.compile(r'^[\W_]+')


def header_word(value: str) -> str | None:
    """The header word of one status value: its first word, without marks
    for bold text or code and without punctuation at its end; None when the
    value has no word (empty, or marks and punctuation only)."""
    for token in _MARKS.sub(' ', value or '').split():
        word = _TRAILING.sub('', _LEADING.sub('', token))
        if word:
            return word
    return None


def decide_text(text: str | None) -> tuple[str | None, str | None]:
    """The rows of REQ-02's table that read the text: ``(status, None)`` or
    ``(None, reason)``."""
    if text is None:
        return None, UNREADABLE
    words = [word for word in (header_word(value) for value in build_brief.header_statuses(text)) if word]
    if not words:
        return None, NO_STATUS
    if len({word.casefold() for word in words}) > 1:
        return None, SEVERAL
    word = words[0]
    status = STATUS_OF_WORD.get(word.casefold())
    if status is None:
        return None, OTHER_WORD.format(word=word)
    return status, None


class _CheckedRepo:
    """The repository as ``features.read_main`` uses it, but a git run that
    fails ends the command (Documents by Status brief, trap 1)."""

    def __init__(self, repo: gitrepo.Repo):
        self._repo = repo
        self.name = repo.name

    def git(self, *args, **kwargs):
        result = self._repo.git(*args, **kwargs)
        if getattr(result, 'returncode', 0) != 0:
            raise CommandError(f'git failed in the library repository of the project {self.name} '
                               f'(exit code {result.returncode}); nothing more was written')
        return result

    def __getattr__(self, name):
        return getattr(self._repo, name)


class Command(BaseCommand):
    help = ("Give each specification of a project whose status is empty the status that its header "
            "names. Without --apply it only prints the list.")

    def add_arguments(self, parser):
        parser.add_argument('--project', required=True, help='the project whose specifications are filled')
        parser.add_argument('--apply', action='store_true',
                            help='write the statuses; without it nothing is written')

    def handle(self, *args, **options):
        project, apply = options['project'], options['apply']
        self.stdout.write(FIRST_LINE)
        repo = self._repo(project)

        # REQ-02: the records, with their latest commits, before the texts.
        records = list(Artifact.objects.filter(file__startswith=repo.record_path(''),
                                               document_type_id__in=SPECIFICATION_TYPE_NAMES)
                       .order_by('file', 'id'))
        relative = {}
        for record in records:
            parts = gitrepo.split_record_path(record.path)
            if parts is not None and parts[0] == repo.name:
                relative[record.id] = parts[1]
        records = sorted((r for r in records if r.id in relative), key=lambda r: (relative[r.id], str(r.id)))
        empty = [r for r in records if not r.status]
        commits = {r.id: r.latest_commit for r in empty}
        replaced = set(ArtifactSupersession.objects.filter(superseded_id__in=[r.id for r in empty])
                       .values_list('superseded_id', flat=True)) if empty else set()
        baselines = features._story_baselines([r.id for r in empty])
        started = {r.id for r in empty
                   if any(b not in header_fill.NOT_STARTED for b in baselines.get(r.id, []))}
        to_read = [relative[r.id] for r in empty
                   if r.id not in replaced and relative[r.id].startswith(PRDS_FOLDER) and r.id not in started]
        texts = features.read_main(_CheckedRepo(repo), to_read) if to_read else {}

        totals = Counter()
        stays_empty = 0
        for record in empty:
            path = relative[record.id]
            status, reason = self._decide(record, path, replaced, started, texts)
            if status is None:
                stays_empty += 1
                self.stdout.write(f'{repo.name}/{path}: stays empty: {reason}')
                continue
            if not apply:
                totals[status] += 1
                self.stdout.write(f'{repo.name}/{path}: gets {status}')
                continue
            outcome = header_fill.set_from_header(record.pk, status, commit=commits[record.id])
            if outcome.written:
                totals[status] += 1
                self.stdout.write(f'{repo.name}/{path}: set to {status}')
            else:
                stays_empty += 1
                self.stdout.write(f'{repo.name}/{path}: stays empty: {outcome.reason}')

        verb = 'set to' if apply else 'would get'
        for status in STATUS_ORDER:
            self.stdout.write(f'{verb} {status}: {totals[status]}')
        self.stdout.write(f'stays empty: {stays_empty}')
        self.stdout.write(f'already has a status: {len(records) - len(empty)}')
        if not apply:
            self.stdout.write('dry run: nothing was written; run again with --apply to write')

    @staticmethod
    def _decide(record, path, replaced, started, texts) -> tuple[str | None, str | None]:
        """REQ-02's table, after its first row: the first row that applies."""
        if record.id in replaced:
            return None, REPLACED
        if not path.startswith(PRDS_FOLDER):
            return None, NOT_UNDER_PRDS
        if record.id in started:
            return None, STARTED
        return decide_text(texts.get(path))

    @staticmethod
    def _repo(project: str) -> gitrepo.Repo:
        """The library repository that the project is connected to
        (``prd_requests.project_repository``, Shared Library REQ-01), or
        ``CommandError`` naming the project before anything is read or
        written. Every connected project of a shared library gets the same
        repository, so each of its documents is filled once, whichever
        project names it."""
        if not project.strip():
            raise CommandError('--project takes the name of a project')
        repo = project_repository(project)
        if repo is None or not repo.exists():
            raise CommandError(f'{project!r} is not a project with a library repository; nothing was written')
        return repo

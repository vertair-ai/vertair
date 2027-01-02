"""
``python manage.py fill_features --project <name> [--apply]`` — Features
View REQ-05.

The operator runs it once, after the upgrade that adds the Features view,
first without ``--apply`` to read the report. It looks at each story of the
project that is not deleted and has no specification link, and links the
Feature Specification that the first of four rules finds:

1. a general link of the story names a Feature Specification: the link with
   the lowest position, and the report names every other one;
2. the story's description or story fields name exactly one specification;
3. the text, on ``main``, of a Build Brief that the story links names exactly
   one specification;
4. none of these: no link, and the report gives the reason.

A story assigned to ``quality-engineer-agent`` is reported as a check of
another story, unless rule 1 applies. A story whose specification link names
a document that is not a Feature Specification is reported with that
document. A link that exists is never changed, so a second run writes
nothing: the write passes ``only_if_none``, so a story that a person links
while the fill runs keeps that link, and is reported as one that got a
feature while the fill ran.

Before each write ``work_item_changes.feature_refusal`` says whether the
document may be chosen; a replaced specification or one of another project
(Shared Library REQ-11) is refused and named in the report. The write is
``store.set_story_feature`` with the actor ``feature-fill``, one transaction
for each story; it changes no status and publishes ``work_item.updated``
only. A story the store refuses is reported, and the command goes on.

Without ``--apply`` nothing is written, and the same lines are printed.
The names of the specifications are those of the Features view
(``library.features``), and every file is read from ``main`` with one call
of ``features.read_main`` for each repository.

**Delivered (REQ-06).** After the links, the command looks at each Feature
Specification of the project (its answer, Shared Library REQ-02) that has an empty status
and no counted story, counting the links that this run writes, or would
write in a dry run. ``--evidence <file>`` (``-`` reads standard input) is a
JSON list of ``{"feature", "record", "line"}``, both paths from the root of
the repository. A specification that is not replaced becomes Delivered when
one entry that names it passes every check: the record's file name matches
``RELEASE_NOTES*.md``, ``*DOC_VS_CODE_AUDIT*.md`` or ``BUILD_AUDIT*.md``, the
record is on ``main``, the line is one whole line of it (spaces at both ends
removed), and the line names the specification by the rule for a text or by
its whole file name (``names_file``). The status is written by
``artifacts.delivered_fill.set_delivered``. Every other such specification is
listed with its reason: the check that its entries failed, or, without an
entry, the records that mention it. All records are read with one call of
``features.read_main``. A list that is not of that form ends the command
before any write.
"""

from __future__ import annotations

import fnmatch
import json
import posixpath
import re
import sys
import uuid
from collections import Counter
from dataclasses import dataclass

from django.core.exceptions import ObjectDoesNotExist
from django.core.management.base import BaseCommand, CommandError

from artifacts import delivered_fill
from artifacts.models import FEATURE_TYPE, Artifact, ArtifactSupersession
from library import document_projects, features, gitrepo
from library.prd_requests import project_repository
from library.work_item_changes import feature_refusal
from library.work_items import _document
from workitems import store
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemSpecificationLink
from workitems.status_vocabulary import baseline_of
from workitems.write_gate import WriteGateRejectedError

ACTOR = 'feature-fill'
BRIEF_TYPE = 'Build Brief'
QUALITY_ENGINEER = 'quality-engineer-agent'
_FEATURES_FOLDER = 'features'
# The story fields, in the order the report would read them.
_STORY_FIELDS = ('behavior', 'acceptance_criteria', 'constraints', 'edge_cases', 'out_of_scope',
                 'value_hypothesis', 'test_measurement')

NOT_A_SPECIFICATION = 'its specification link names {document}, which is not a ' + FEATURE_TYPE
CHECK_STORY = f'it is assigned to {QUALITY_ENGINEER}, so it is a check of another story'
NO_EVIDENCE = 'no general link, no text of its own and no linked Build Brief names a specification'
SEVERAL_IN_TEXT = 'its description and story fields name several specifications: {names}'
SEVERAL_IN_BRIEFS = 'the Build Briefs it links name several specifications: {names}'
BRIEF_UNREADABLE = 'the Build Brief {brief} cannot be read from main'
REFUSED = 'rule {rule} finds {document}, which is not linked: {reason}'
STORE_REFUSED = 'rule {rule} finds {document}, and the store refused the link: {reason}'
GOT_FEATURE_MEANWHILE = 'it got a feature while the fill ran'

# REQ-06: the records that can prove a feature shipped, by file name.
RECORD_PATTERNS = ('RELEASE_NOTES*.md', '*DOC_VS_CODE_AUDIT*.md', 'BUILD_AUDIT*.md')
DELIVERED = 'set to Delivered: {record} shows it shipped in the line "{line}"'
NOT_SET = 'not set to Delivered: {reason}'
NO_SUCH_SPECIFICATION = 'it names no specification of the project {project}'
HAS_STATUS = 'it has the status {status}, so the evidence list does not change it'
IS_REPLACED = 'it is replaced by another document, so it cannot be Delivered'
HAS_STORY = 'it has a counted story, so its stories decide its state'
NO_ENTRY = 'no entry of the evidence list names it'
MENTIONED_IN = 'the records that mention it are {records}; read them, and add an entry if one shows it shipped'
NO_MENTION = 'no release note or audit on main mentions it'
BAD_RECORD_NAME = ('the record {record} is not a release note or an audit: its file name does not match '
                   + ', '.join(RECORD_PATTERNS))
RECORD_NOT_ON_MAIN = 'the record {record} is not on main in the repository {repo}'
LINE_NOT_IN_RECORD = 'the line "{line}" is not a whole line of {record}'
LINE_DOES_NOT_NAME = 'the line "{line}" of {record} does not name it by its path, its title or its file name'
ENTRY_FAILED = 'the entry from {record} fails: {check}'
BAD_EVIDENCE = ('the evidence list must be a JSON list of objects, each with the texts "feature", "record" '
                'and "line"; {problem}. Nothing was written.')


@dataclass(frozen=True)
class Specification:
    """A Feature Specification as the rule for a text sees it: its record's
    id, its repository, its path in that repository and its title, the name
    that the Features view gives it (REQ-08)."""
    id: str
    repo: str
    path: str
    title: str

    @property
    def label(self) -> str:
        return f'{self.repo}/{self.path}'


def _path_from_features(path: str) -> str:
    """The path from its last ``features/`` folder on; the whole path when
    it has none."""
    parts = path.split('/')
    for index in range(len(parts) - 2, -1, -1):
        if parts[index] == _FEATURES_FOLDER:
            return '/'.join(parts[index:])
    return path


def _ends(path: str, tail: str) -> bool:
    return path == tail or path.endswith('/' + tail)


def _has_title(text: str, title: str) -> bool:
    pattern = r'(?<!\w)' + re.escape(title) + r'(?!\w)'
    return re.search(pattern, text) is not None


def specifications_named(text: str | None, specifications) -> list[Specification]:
    """The specifications that ``text`` names, in the order given (Features
    View REQ-05's rule for a text).

    A text names a specification when it contains the specification's path
    from ``features/`` on, or its whole title as separate words in the same
    letter case. A path that ends the paths of two of the given
    specifications names neither, and so does a title that two of them
    have. Track A5 calls this for a line of a release record."""
    if not text:
        return []
    specifications = list(specifications)
    titles: dict[str, int] = {}
    for spec in specifications:
        titles[spec.title] = titles.get(spec.title, 0) + 1
    named = []
    for spec in specifications:
        tail = _path_from_features(spec.path)
        by_path = tail in text and sum(1 for other in specifications if _ends(other.path, tail)) == 1
        by_title = bool(spec.title) and titles[spec.title] == 1 and _has_title(text, spec.title)
        if by_path or by_title:
            named.append(spec)
    return named


def _whole_name_at(text: str, start: int, end: int) -> bool:
    """Whether ``text[start:end]`` stands as a whole file name: the character
    before it and the one after it are not a letter, a digit, a hyphen, an
    underscore or a dot that a letter or digit follows."""
    def joins(index: int) -> bool:
        if index < 0 or index >= len(text):
            return False
        char = text[index]
        if char.isalnum() or char in '-_':
            return True
        return char == '.' and index + 1 < len(text) and text[index + 1].isalnum()
    return not joins(start - 1) and not joins(end)


def names_file(text: str | None, file_name: str) -> bool:
    """Whether ``text`` holds ``file_name`` as a whole name (REQ-06):
    ``human-work-items.md`` does not name ``work-items.md``."""
    if not text or not file_name:
        return False
    start = text.find(file_name)
    while start >= 0:
        if _whole_name_at(text, start, start + len(file_name)):
            return True
        start = text.find(file_name, start + 1)
    return False


def named_in_record(text: str | None, specifications) -> set[str]:
    """The ids of the specifications that ``text`` names under REQ-06: by the
    rule for a text of REQ-05, or by a file name that it holds as a whole
    name. A file name that two of the given specifications have names
    neither."""
    specifications = list(specifications)
    file_names = Counter(posixpath.basename(spec.path) for spec in specifications)
    named = {spec.id for spec in specifications_named(text, specifications)}
    for spec in specifications:
        file_name = posixpath.basename(spec.path)
        if file_names[file_name] == 1 and names_file(text, file_name):
            named.add(spec.id)
    return named


def is_record_name(path: str) -> bool:
    name = posixpath.basename(path)
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in RECORD_PATTERNS)


def parse_evidence(text: str) -> list[dict]:
    """The entries of an evidence list, or ``CommandError`` with a plain
    message."""
    try:
        data = json.loads(text)
    except ValueError as err:
        raise CommandError(BAD_EVIDENCE.format(problem=f'it is not JSON ({err})')) from err
    if not isinstance(data, list):
        raise CommandError(BAD_EVIDENCE.format(problem='it is not a list'))
    for number, entry in enumerate(data, 1):
        if not isinstance(entry, dict):
            raise CommandError(BAD_EVIDENCE.format(problem=f'entry {number} is not an object'))
        for key in ('feature', 'record', 'line'):
            if not isinstance(entry.get(key), str) or not entry[key].strip():
                raise CommandError(BAD_EVIDENCE.format(problem=f'entry {number} has no text "{key}"'))
    return [{key: entry[key] for key in ('feature', 'record', 'line')} for entry in data]


def _names(specs) -> str:
    return ', '.join(spec.label for spec in specs)


def _story_text(item: WorkItem) -> str:
    parts = [item.description or '']
    try:
        detail = item.story_detail
    except ObjectDoesNotExist:
        detail = None
    if detail is not None:
        parts += [getattr(detail, field) or '' for field in _STORY_FIELDS]
    return '\n'.join(parts)


class Command(BaseCommand):
    help = ("Link each story of a project that has no specification link to the Feature Specification "
            "its evidence names; list the others with the reason. Writes only with --apply.")

    def add_arguments(self, parser):
        parser.add_argument('--project', required=True, help="the project whose stories are filled")
        parser.add_argument('--apply', action='store_true', help='write the links; without it nothing is written')
        parser.add_argument('--evidence', metavar='FILE',
                            help='a JSON list of {"feature", "record", "line"} that proves features shipped; '
                                 '"-" reads standard input')

    # ``call_command(..., stdin=...)`` gives the standard input for ``--evidence -``.
    stealth_options = ('stdin',)

    def handle(self, *args, **options):
        project, apply = options['project'], options['apply']
        if not project.strip():
            raise CommandError('--project takes the name of a project')
        evidence = self._evidence(options.get('evidence'), options.get('stdin'))

        stories = list(WorkItem.objects.filter(project=project, type='story')
                       .select_related('story_detail').order_by('created_at', 'id'))
        linked_documents = self._linked_documents(stories)
        general = self._general_links(stories)
        specifications, briefs, brief_texts = self._library(general)
        by_id = {spec.id: spec for spec in specifications}

        lines, filled = [], 0
        would_link: dict[str, list[WorkItem]] = {}
        for item in stories:
            document = linked_documents.get(item.id)
            if document is not None:
                if document.document_type_id != FEATURE_TYPE:
                    name = _document(document)['name']
                    lines.append(self._line(item, NOT_A_SPECIFICATION.format(document=name)))
                continue
            rule, spec, reason = self._decide(item, general.get(item.id, []), by_id, specifications,
                                              briefs, brief_texts)
            if spec is None:
                lines.append(self._line(item, reason))
                continue
            refusal = feature_refusal(project, spec.id)
            if refusal is not None:
                lines.append(self._line(item, REFUSED.format(rule=rule, document=spec.label, reason=refusal)))
                continue
            if apply:
                try:
                    store.set_story_feature(item.id, spec.id, actor=ACTOR, only_if_none=True)
                except store.StoryHasFeatureError:
                    lines.append(self._line(item, GOT_FEATURE_MEANWHILE))
                    continue
                except (WriteGateRejectedError, store.ValidationError, store.UnresolvedArtifactError) as err:
                    lines.append(self._line(item, STORE_REFUSED.format(rule=rule, document=spec.label, reason=err)))
                    continue
            filled += 1
            would_link.setdefault(spec.id, []).append(item)
            lines.append(self._line(item, f'linked to {spec.label} by rule {rule}' + (f'; {reason}' if reason else '')))

        self.stdout.write(f'linked {filled}')
        for line in lines:
            self.stdout.write(line)

        delivered, spec_lines = self._deliver(project, specifications, evidence, would_link, apply)
        self.stdout.write(f'delivered {delivered}')
        for line in spec_lines:
            self.stdout.write(line)

        if not apply:
            self.stdout.write('dry run: nothing was written; run again with --apply to write')

    # ------------------------------------------------------------ the rules

    def _decide(self, item, links, by_id, specifications, briefs, brief_texts):
        """``(rule, specification or None, reason)``: the first rule of
        REQ-05 that applies."""
        linked_specs = [by_id[str(link.artifact_id)] for link in links if str(link.artifact_id) in by_id]
        if linked_specs:
            first, others = linked_specs[0], linked_specs[1:]
            return 1, first, (f'its other general links name {_names(others)}' if others else None)
        if item.assignee_agent_id == QUALITY_ENGINEER:
            return 4, None, CHECK_STORY

        named = specifications_named(_story_text(item), specifications)
        if len(named) == 1:
            return 2, named[0], None
        if named:
            return 4, None, SEVERAL_IN_TEXT.format(names=_names(named))

        named, unreadable = [], []
        for link in links:
            brief = briefs.get(str(link.artifact_id))
            if brief is None:
                continue
            text = brief_texts.get(brief)
            if text is None:
                unreadable.append(f'{brief[0]}/{brief[1]}')
                continue
            named += [spec for spec in specifications_named(text, specifications) if spec not in named]
        if len(named) == 1:
            return 3, named[0], None
        if named:
            return 4, None, SEVERAL_IN_BRIEFS.format(names=_names(named))
        if unreadable:
            return 4, None, '; '.join(BRIEF_UNREADABLE.format(brief=brief) for brief in unreadable)
        return 4, None, NO_EVIDENCE

    # ------------------------------------------------------------ REQ-06

    @staticmethod
    def _evidence(path: str | None, stdin) -> list[dict]:
        """The evidence list, read and checked before anything is written."""
        if path is None:
            return []
        try:
            if path == '-':
                text = (stdin or sys.stdin).read()
            else:
                with open(path, encoding='utf-8') as fh:
                    text = fh.read()
        except (OSError, UnicodeDecodeError) as err:
            raise CommandError(BAD_EVIDENCE.format(problem=f'the file {path} cannot be read ({err})')) from err
        return parse_evidence(text)

    def _deliver(self, project, specifications, evidence, would_link, apply):
        """``(count, lines)``: the specifications that the evidence proves
        shipped, set to Delivered with ``apply``, and a line for each
        specification of the project with an empty status and no counted
        story that stays unchanged, or that an entry names, with its reason."""
        own = self._own(project, specifications)
        by_path = {spec.path: spec for spec in own}
        statuses = dict(Artifact.objects.filter(id__in=[spec.id for spec in own]).values_list('id', 'status'))
        statuses = {str(key): value for key, value in statuses.items()}
        replaced = {str(i) for i in ArtifactSupersession.objects.filter(
            superseded_id__in=[spec.id for spec in own]).values_list('superseded_id', flat=True)}
        counted = self._counted(own, would_link)

        lines: list[str] = []
        entries_of: dict[str, list[dict]] = {}
        for entry in evidence:
            spec = by_path.get(entry['feature'])
            if spec is None:
                lines.append(f"evidence for {entry['feature']}: "
                             + NO_SUCH_SPECIFICATION.format(project=project))
                continue
            entries_of.setdefault(spec.id, []).append(entry)

        repo = self._repo(project)
        records = self._records(repo, evidence)
        # Each record is searched once for all specifications: a search for
        # each specification takes minutes on a library of a hundred of them.
        mentions = {path: named_in_record(text, own) for path, text in records.items() if is_record_name(path)}
        delivered = 0
        for spec in own:
            entries = entries_of.get(spec.id, [])
            status = statuses.get(spec.id)
            if status:
                if entries:
                    lines.append(f'{spec.label}: ' + HAS_STATUS.format(status=status))
                continue
            if spec.id in counted:
                if entries:
                    lines.append(f'{spec.label}: {HAS_STORY}')
                continue
            if spec.id in replaced:
                lines.append(f'{spec.label}: {IS_REPLACED}')
                continue
            if not entries:
                naming = [path for path, named in mentions.items() if spec.id in named]
                found = MENTIONED_IN.format(records=', '.join(naming)) if naming else NO_MENTION
                lines.append(f'{spec.label}: {NO_ENTRY}; {found}')
                continue
            failures, proof = [], None
            for entry in entries:
                check = self._failed_check(entry, spec, own, records, repo.name if repo is not None else project)
                if check is None:
                    proof = entry
                    break
                failures.append(ENTRY_FAILED.format(record=entry['record'], check=check))
            if proof is None:
                lines.append(f'{spec.label}: ' + '; '.join(failures))
                continue
            if apply:
                outcome = delivered_fill.set_delivered(spec.id)
                if not outcome.written:
                    lines.append(f'{spec.label}: ' + NOT_SET.format(reason=outcome.reason))
                    continue
            delivered += 1
            lines.append(f'{spec.label}: '
                         + DELIVERED.format(record=proof['record'], line=proof['line'].strip()))
        return delivered, lines

    @staticmethod
    def _failed_check(entry, spec, own, records, repo_name) -> str | None:
        """The check of REQ-06 that ``entry`` fails, in words, or None."""
        record, line = entry['record'], entry['line'].strip()
        if not is_record_name(record):
            return BAD_RECORD_NAME.format(record=record)
        text = records.get(record)
        if text is None:
            return RECORD_NOT_ON_MAIN.format(record=record, repo=repo_name)
        if not any(own_line.strip() == line for own_line in text.splitlines()):
            return LINE_NOT_IN_RECORD.format(line=line, record=record)
        if spec.id not in named_in_record(line, own):
            return LINE_DOES_NOT_NAME.format(line=line, record=record)
        return None

    @staticmethod
    def _counted(own, would_link) -> set[str]:
        """The specifications with a counted story: those that the stories
        on record count (``features.counted_stories``), and those that a
        story this run links, or would link, counts. The read of the record
        comes after the writes, so a story that a person linked while the
        fill ran counts for the feature it has now, and ``would_link`` does
        not hold it."""
        stories_of = features.counted_stories([uuid.UUID(spec.id) for spec in own])
        out = {str(key) for key, stories in stories_of.items() if stories}
        projects = {item.project for items in would_link.values() for item in items}
        custom = features._custom_statuses(projects)
        for spec_id, items in would_link.items():
            if any(features._counted([baseline_of(item.status, custom.get(item.project, []))]) for item in items):
                out.add(spec_id)
        return out

    @staticmethod
    def _own(project: str, specifications) -> list:
        """The specifications of the project, in their order: those whose
        answer (Shared Library REQ-02, ``document_projects.of``) names it.
        The check is by project, never by the name of the repository."""
        records = Artifact.objects.select_related('governing_prd').filter(
            id__in=[spec.id for spec in specifications])
        belongs = {str(record.id) for record in records if project in document_projects.of(record).names}
        return [spec for spec in specifications if spec.id in belongs]

    @staticmethod
    def _repo(project: str):
        """The project's repository (Shared Library REQ-01), or None."""
        return project_repository(project)

    @staticmethod
    def _records(repo, evidence) -> dict:
        """The text on ``main`` of each release note and audit of the
        repository, and of each record an entry names, by path; None for one
        that is not on ``main``. One call of ``features.read_main``."""
        named = [entry['record'] for entry in evidence if is_record_name(entry['record'])]
        if repo is None:
            return {path: None for path in named}
        listing = repo.git('ls-tree', '-r', '-z', '--name-only', gitrepo.MAIN_BRANCH, check=False)
        on_main = [path for path in (listing.stdout or b'').decode('utf-8', 'replace').split('\0')
                   if path and is_record_name(path)] if listing.returncode == 0 else []
        return features.read_main(repo, sorted(set(on_main) | set(named)))

    # --------------------------------------------------------------- reads

    @staticmethod
    def _line(item: WorkItem, reason: str) -> str:
        return f'{item.id} {item.display_name}: {reason}'

    @staticmethod
    def _linked_documents(stories) -> dict:
        """Each story's linked document, for the stories that have a link."""
        links = (WorkItemSpecificationLink.objects.filter(work_item_id__in=[s.id for s in stories])
                 .select_related('artifact'))
        return {link.work_item_id: link.artifact for link in links}

    @staticmethod
    def _general_links(stories) -> dict:
        """Each story's general links, lowest position first."""
        out: dict = {}
        links = (WorkItemArtifactLink.objects.filter(work_item_id__in=[s.id for s in stories])
                 .select_related('artifact').order_by('work_item_id', 'position'))
        for link in links:
            out.setdefault(link.work_item_id, []).append(link)
        return out

    @staticmethod
    def _library(general: dict):
        """Every Feature Specification of the library, replaced ones and
        those of other repositories included, so that the report can name
        them; the Build Briefs the stories link, by id, as ``(repo, path)``;
        and the texts on ``main`` of both, one ``read_main`` per repository."""
        records = list(Artifact.objects.filter(document_type_id=FEATURE_TYPE).order_by('file', 'id'))
        brief_records = {link.artifact_id: link.artifact for links in general.values() for link in links
                         if link.artifact.document_type_id == BRIEF_TYPE}

        wanted: dict[str, set] = {}
        located = {}
        for record in [*records, *brief_records.values()]:
            parts = gitrepo.split_record_path(record.path or '')
            if parts is None:
                continue
            located[record.id] = parts
            wanted.setdefault(parts[0], set()).add(parts[1])
        texts: dict = {}
        for name in sorted(wanted):
            repo = gitrepo.Repo(name)
            if not repo.exists():
                continue
            for path, text in features.read_main(repo, sorted(wanted[name])).items():
                texts[(name, path)] = text

        specifications = []
        for record in records:
            parts = located.get(record.id)
            if parts is None:
                continue
            title = features._feature_name(texts.get(parts), parts[1])
            specifications.append(Specification(str(record.id), parts[0], parts[1], title))
        briefs = {str(i): located[i] for i in brief_records if i in located}
        return specifications, briefs, texts

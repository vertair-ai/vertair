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
nothing.

Before each write ``work_item_changes.feature_refusal`` says whether the
document may be chosen; a replaced specification or one of another project's
repository is refused and named in the report. The write is
``store.set_story_feature`` with the actor ``feature-fill``, one transaction
for each story; it changes no status and publishes ``work_item.updated``
only. A story the store refuses is reported, and the command goes on.

Without ``--apply`` nothing is written, and the same lines are printed.
The names of the specifications are those of the Features view
(``library.features``), and every file is read from ``main`` with one call
of ``features.read_main`` for each repository.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from django.core.exceptions import ObjectDoesNotExist
from django.core.management.base import BaseCommand, CommandError

from artifacts.models import FEATURE_TYPE, Artifact
from library import features, gitrepo
from library.work_item_changes import feature_refusal
from library.work_items import _document
from workitems import store
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemSpecificationLink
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

    def handle(self, *args, **options):
        project, apply = options['project'], options['apply']
        if not project.strip():
            raise CommandError('--project takes the name of a project')

        stories = list(WorkItem.objects.filter(project=project, type='story')
                       .select_related('story_detail').order_by('created_at', 'id'))
        linked_documents = self._linked_documents(stories)
        general = self._general_links(stories)
        specifications, briefs, brief_texts = self._library(general)
        by_id = {spec.id: spec for spec in specifications}

        lines, filled = [], 0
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
                    store.set_story_feature(item.id, spec.id, actor=ACTOR)
                except (WriteGateRejectedError, store.ValidationError, store.UnresolvedArtifactError) as err:
                    lines.append(self._line(item, STORE_REFUSED.format(rule=rule, document=spec.label, reason=err)))
                    continue
            filled += 1
            lines.append(self._line(item, f'linked to {spec.label} by rule {rule}' + (f'; {reason}' if reason else '')))

        self.stdout.write(f'linked {filled}')
        for line in lines:
            self.stdout.write(line)

        # Features View REQ-06: track A5 adds here the Feature Specifications
        # that the evidence list proves shipped (``--evidence``), judged
        # after the links above, and the report of the others. It sets
        # Delivered through ``artifacts.delivered_fill.set_delivered``.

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

"""
Features View REQ-06: ``manage.py fill_features --evidence <file>`` sets
Delivered on a Feature Specification that a release record on ``main``
proves shipped, and lists every other specification with an empty status
and no counted story with its reason. The library repository is real and
its files are read from ``main``.
"""

from __future__ import annotations

import io
import json

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.utils import timezone

from artifacts import delivered_fill
from artifacts.models import FEATURE_TYPE, STATUS_DELIVERED, Artifact, ArtifactStatusChange, ArtifactSupersession
from library.management.commands import fill_features
from library.management.commands.fill_features import names_file
from tests.test_features_list import FOLDER, typed
from tests.test_fill_features import story, tables
from tests.test_library_app_support import lib
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from workitems import store
from workitems.models import WorkItem, WorkItemSpecificationLink

__all__ = ['lib']

NOTES = f'{FOLDER}/releases/RELEASE_NOTES_v1.md'
AUDIT = f'{FOLDER}/audits/V9_DOC_VS_CODE_AUDIT.md'
CHANGELOG = f'{FOLDER}/releases/CHANGELOG.md'

NOTES_TEXT = (
    '# Release notes v1\n'
    '\n'
    '  - Shipped features/shipped.md, the first one.  \n'
    '- Shipped the Partial Proof and more.\n'
    '- Shipped features/human-work-items.md for people.\n'
    '- Shipped features/has-status.md too.\n'
    '- Shipped features/has-story.md too.\n'
    '- Shipped features/linked-now.md too.\n'
    '- Shipped features/changed.md too.\n'
    '- Shipped features/replaced.md too.\n'
)
SHIPPED_LINE = '- Shipped features/shipped.md, the first one.'
NAMES = ('shipped', 'no-entry', 'mentioned', 'partial-proof', 'not-a-line', 'work-items', 'other-record',
         'has-status', 'has-story', 'linked-now', 'changed', 'replaced', 'successor')


def spec_path(name: str) -> str:
    return f'{FOLDER}/prds/ui/features/{name}.md'


def label(name: str) -> str:
    return f'{PROJECT}/{spec_path(name)}'


def entry(name: str, line: str, record: str = NOTES) -> dict:
    return {'feature': spec_path(name), 'record': record, 'line': line}


def run(*args, evidence: str | None = None, stdin: str | None = None) -> list[str]:
    out = io.StringIO()
    options = {'stdout': out}
    if stdin is not None:
        options['stdin'] = io.StringIO(stdin)
    extra = ['--evidence', evidence] if evidence is not None else []
    call_command('fill_features', '--project', PROJECT, *extra, *args, **options)
    return out.getvalue().splitlines()


def line_for(lines: list[str], name: str) -> str:
    found = [line for line in lines if line.startswith(f'{label(name)}: ')]
    assert len(found) == 1, lines
    return found[0]


def status(spec: Artifact) -> str | None:
    return Artifact.objects.get(id=spec.id).status


@pytest.fixture
def seeded(lib):
    """One specification for each outcome of REQ-06, a release note, an
    audit that mentions one specification, and a record of another file
    name."""
    # Titles that no record holds, so that only paths and file names name them.
    files = {f'prds/ui/features/{name}.md': f'# The {name} spec\n'.encode() for name in NAMES}
    files['releases/RELEASE_NOTES_v1.md'] = NOTES_TEXT.encode()
    files['audits/V9_DOC_VS_CODE_AUDIT.md'] = b'# Audit\n\nfeatures/mentioned.md is built.\n'
    files['releases/CHANGELOG.md'] = b'- Shipped features/other-record.md.\n'
    import_into(lib, PROJECT, files, folder=FOLDER)

    specs = {name: typed(f'prds/ui/features/{name}.md', FEATURE_TYPE) for name in NAMES}
    specs['has-status'] = typed('prds/ui/features/has-status.md', FEATURE_TYPE, status='In Progress')
    ArtifactSupersession.objects.create(superseding=specs['successor'], superseded=specs['replaced'],
                                        actor='tester', added_at=timezone.now())
    stories = {
        'has-story': story('linked already', document=specs['has-story']),
        # Linked by rule 2 in the same run: its text names the path.
        'linked-now': story('links in this run', description='Builds features/linked-now.md.'),
        # The successor has a counted story, so it is not listed.
        'successor': story('the successor', document=specs['successor']),
    }
    evidence = [
        entry('shipped', SHIPPED_LINE),
        entry('partial-proof', 'Shipped the Partial Proof'),
        entry('not-a-line', '- Shipped features/not-a-line.md in v1.'),
        entry('work-items', '- Shipped features/human-work-items.md for people.'),
        entry('other-record', '- Shipped features/other-record.md.', record=CHANGELOG),
        entry('has-status', '- Shipped features/has-status.md too.'),
        entry('has-story', '- Shipped features/has-story.md too.'),
        entry('linked-now', '- Shipped features/linked-now.md too.'),
        entry('replaced', '- Shipped features/replaced.md too.'),
        {'feature': f'{FOLDER}/prds/ui/features/nothing.md', 'record': NOTES, 'line': 'x'},
    ]
    return {'specs': specs, 'stories': stories, 'evidence': evidence}


@pytest.fixture
def evidence_file(seeded, tmp_path):
    path = tmp_path / 'evidence.json'
    path.write_text(json.dumps(seeded['evidence']), encoding='utf-8')
    return str(path)


# ------------------------------------------------------------- Acceptance

def test_a_specification_with_a_valid_entry_becomes_delivered_by_core(seeded, evidence_file):
    shipped = seeded['specs']['shipped']

    lines = run('--apply', evidence=evidence_file)

    assert status(shipped) == STATUS_DELIVERED
    changes = list(ArtifactStatusChange.objects.filter(artifact_id=shipped.id))
    assert len(changes) == 1
    assert changes[0].actor == delivered_fill.ACTOR == 'platform:core'
    assert changes[0].previous_status is None and changes[0].new_status == STATUS_DELIVERED
    assert 'set to Delivered' in line_for(lines, 'shipped') and NOTES in line_for(lines, 'shipped')
    assert 'delivered 1' in lines


def test_every_other_specification_stays_unchanged_and_the_report_gives_its_reason(seeded, evidence_file):
    specs = seeded['specs']
    before = {name: status(spec) for name, spec in specs.items()}

    lines = run('--apply', evidence=evidence_file)

    for name, spec in specs.items():
        if name != 'shipped':
            assert status(spec) == before[name], name
    no_entry = line_for(lines, 'no-entry')
    assert fill_features.NO_ENTRY in no_entry and fill_features.NO_MENTION in no_entry
    mentioned = line_for(lines, 'mentioned')
    assert fill_features.NO_ENTRY in mentioned and AUDIT in mentioned
    assert 'is not a whole line of' in line_for(lines, 'partial-proof')
    assert 'is not a whole line of' in line_for(lines, 'not-a-line')
    assert 'does not name it' in line_for(lines, 'work-items')
    other = line_for(lines, 'other-record')
    assert 'is not a release note or an audit' in other and CHANGELOG in other
    assert 'In Progress' in line_for(lines, 'has-status')
    assert line_for(lines, 'has-story').endswith(fill_features.HAS_STORY)
    assert line_for(lines, 'replaced').endswith(fill_features.IS_REPLACED)
    unknown = [line for line in lines if line.startswith(f'evidence for {FOLDER}/prds/ui/features/nothing.md')]
    assert len(unknown) == 1 and 'names no specification of the project' in unknown[0]
    assert not [line for line in lines if line.startswith(f"{label('successor')}: ")]


def test_the_second_run_writes_nothing_and_creates_no_work_item(seeded, evidence_file):
    items = WorkItem.all_objects.count()
    run('--apply', evidence=evidence_file)
    after_first = tables()

    second = run('--apply', evidence=evidence_file)

    assert tables() == after_first
    assert WorkItem.all_objects.count() == items
    assert 'delivered 0' in second
    assert STATUS_DELIVERED in line_for(second, 'shipped')


# ------------------------------------------------------------ the dry run

def test_the_dry_run_writes_nothing_and_counts_the_links_it_would_write(seeded, evidence_file):
    before = tables()

    dry = run(evidence=evidence_file)

    assert tables() == before
    assert dry[-1].startswith('dry run: nothing was written')
    # The story that rule 2 would link in this run counts, so the entry sets nothing.
    assert line_for(dry, 'linked-now').endswith(fill_features.HAS_STORY)
    applied = run('--apply', evidence=evidence_file)
    assert dry[:-1] == applied
    assert status(seeded['specs']['linked-now']) is None


def test_without_evidence_the_report_names_the_records_that_mention_each_specification(seeded):
    lines = run()

    assert fill_features.NO_ENTRY in line_for(lines, 'shipped') and NOTES in line_for(lines, 'shipped')
    assert AUDIT in line_for(lines, 'mentioned')
    # CHANGELOG.md is not a record of REQ-06, so it mentions nothing.
    assert fill_features.NO_MENTION in line_for(lines, 'other-record')
    assert 'delivered 0' in lines


# --------------------------------------------------------------- the list

def test_the_report_searches_each_record_only_once(seeded, monkeypatch):
    searched = []
    whole = fill_features.named_in_record

    def counted(text, specifications):
        searched.append(text)
        return whole(text, specifications)

    monkeypatch.setattr(fill_features, 'named_in_record', counted)
    run()

    assert searched
    assert len(searched) == len(set(searched))


def test_a_dash_reads_the_list_from_standard_input(seeded):
    lines = run('--apply', evidence='-', stdin=json.dumps([entry('shipped', SHIPPED_LINE)]))

    assert status(seeded['specs']['shipped']) == STATUS_DELIVERED
    assert 'set to Delivered' in line_for(lines, 'shipped')


@pytest.mark.parametrize('text', [
    'not json',
    '{"feature": "a", "record": "b", "line": "c"}',
    '[1]',
    '[{"feature": "a", "record": "b"}]',
    '[{"feature": "a", "record": "b", "line": 3}]',
])
def test_a_broken_list_ends_the_command_with_a_plain_message_before_any_write(seeded, text):
    before = tables()

    with pytest.raises(CommandError) as raised:
        run('--apply', evidence='-', stdin=text)

    assert 'the evidence list must be a JSON list of objects' in str(raised.value)
    assert tables() == before


def test_a_document_that_changed_before_the_write_is_reported_and_not_set(seeded, monkeypatch):
    changed = seeded['specs']['changed']
    real = delivered_fill.set_delivered

    def racing(document_id):
        if str(document_id) == str(changed.id):
            Artifact.objects.filter(id=changed.id).update(status='In Progress')
        return real(document_id)

    monkeypatch.setattr(delivered_fill, 'set_delivered', racing)
    lines = run('--apply', evidence='-', stdin=json.dumps(
        [*seeded['evidence'], entry('changed', '- Shipped features/changed.md too.')]))

    assert status(changed) == 'In Progress'
    assert not ArtifactStatusChange.objects.filter(artifact_id=changed.id).exists()
    assert line_for(lines, 'changed').endswith(fill_features.NOT_SET.format(reason=delivered_fill.HAS_STATUS))
    assert status(seeded['specs']['shipped']) == STATUS_DELIVERED


def test_a_story_that_a_person_links_while_the_fill_runs_counts_for_the_feature_it_has_now(seeded, monkeypatch):
    """REQ-05 and REQ-06: the fill does not link the story, so its rule's
    specification has no counted story and its entry sets Delivered; the
    specification the person chose has the story and is not listed."""
    story_id = seeded['stories']['linked-now']
    chosen = seeded['specs']['no-entry']
    real = store.set_story_feature

    def racing(item_id, document_id, *, actor, **options):
        if str(item_id) == story_id:
            real(item_id, chosen.id, actor='alice')
        return real(item_id, document_id, actor=actor, **options)

    monkeypatch.setattr(store, 'set_story_feature', racing)
    lines = run('--apply', evidence='-', stdin=json.dumps(seeded['evidence']))

    assert str(WorkItemSpecificationLink.objects.get(work_item_id=story_id).artifact_id) == str(chosen.id)
    assert lines[0] == 'linked 0'
    assert f'{story_id} links in this run: {fill_features.GOT_FEATURE_MEANWHILE}' in lines
    assert status(seeded['specs']['linked-now']) == STATUS_DELIVERED
    assert 'set to Delivered' in line_for(lines, 'linked-now')
    assert not [line for line in lines if line.startswith(f"{label('no-entry')}: ")]


def test_one_passing_entry_is_enough_when_several_name_one_specification(seeded):
    lines = run('--apply', evidence='-', stdin=json.dumps([
        entry('shipped', 'not in the record'),
        entry('shipped', SHIPPED_LINE),
    ]))

    assert status(seeded['specs']['shipped']) == STATUS_DELIVERED
    assert 'set to Delivered' in line_for(lines, 'shipped')


# ------------------------------------------------------ a whole file name

def test_a_file_name_names_only_as_a_whole_name():
    assert names_file('shipped work-items.md today', 'work-items.md')
    assert names_file('(work-items.md).', 'work-items.md')
    assert names_file('see features/work-items.md', 'work-items.md')
    assert names_file('human-work-items.md and work-items.md', 'work-items.md')
    assert not names_file('shipped human-work-items.md today', 'work-items.md')
    assert not names_file('shipped human_work-items.md', 'work-items.md')
    assert not names_file('shipped xwork-items.md', 'work-items.md')
    assert not names_file('shipped a.work-items.md', 'work-items.md')
    assert not names_file('shipped work-items.md.bak', 'work-items.md')
    assert not names_file('shipped work-items.mdx', 'work-items.md')

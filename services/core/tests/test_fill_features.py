"""
Features View REQ-05: ``manage.py fill_features --project <name> [--apply]``
on a real library repository whose files are read from ``main``.

The seeded project has one story for each rule, one with two general links,
one check story, one with an ambiguous text, one deleted story, one whose
link names a document that is not a Feature Specification, one that names a
replaced specification and one that is already linked.
"""

from __future__ import annotations

import io
import uuid

import pytest
from django.core.management import call_command
from django.utils import timezone

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact, ArtifactStatusChange, ArtifactSupersession
from library.management.commands import fill_features
from library.management.commands.fill_features import Specification, specifications_named
from tests.test_features_list import FOLDER, record, typed
from tests.test_library_app_support import lib
from tests.test_library_prd_projects import import_into
from tests.test_library_work_item import PROJECT
from workitems import store
from workitems.models import OutboxEvent, WorkItem, WorkItemHistory, WorkItemSpecificationLink
from workitems.write_gate import WriteGateRejectedError

__all__ = ['lib']

BRIEF_TYPE = 'Build Brief'


def spec_label(path: str) -> str:
    return f'{PROJECT}/{FOLDER}/{path}'


def story(name: str, *, description: str = '', assignee: str | None = None, links=(),
          document: Artifact | None = None) -> str:
    item_id = str(uuid.uuid4())
    fields = {'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': name, 'status': 'proposed',
              'description': description}
    store.create_work_item(fields, actor='tester')
    for artifact in links:
        store.add_artifact_link(item_id, artifact.id, actor='tester')
    if document is not None:
        WorkItemSpecificationLink.objects.create(work_item_id=item_id, artifact=document, requirement_id='')
    # Set directly: the write gate asks a story for its fields before it
    # leaves 'proposed', and the store asks whether the project has the agent.
    WorkItem.objects.filter(id=item_id).update(status='in-progress', assignee_agent_id=assignee)
    return item_id


def run(*args) -> list[str]:
    out = io.StringIO()
    call_command('fill_features', '--project', PROJECT, *args, stdout=out)
    return out.getvalue().splitlines()


def linked(item_id) -> str | None:
    link = WorkItemSpecificationLink.objects.filter(work_item_id=item_id).first()
    return str(link.artifact_id) if link is not None else None


def tables() -> dict:
    """Every row the fill could write, and every item's status."""
    return {
        'items': sorted((str(i), s) for i, s in WorkItem.all_objects.values_list('id', 'status')),
        'links': sorted((str(w), str(a), r) for w, a, r in
                        WorkItemSpecificationLink.objects.values_list('work_item_id', 'artifact_id', 'requirement_id')),
        'history': WorkItemHistory.objects.count(),
        'events': OutboxEvent.objects.count(),
        'statuses': ArtifactStatusChange.objects.count(),
        'documents': sorted((str(i), s) for i, s in Artifact.objects.values_list('id', 'status')),
    }


def line_of(lines: list[str], item_id: str) -> str:
    found = [line for line in lines if line.startswith(f'{item_id} ')]
    assert len(found) == 1, lines
    return found[0]


@pytest.fixture
def seeded(lib):
    import_into(lib, PROJECT, {
        'prds/ui/PRD.md': b'# Work in the UI\n',
        'prds/ui/features/feature-view.md': b'# Feature Specification: Features View\n',
        'prds/ui/features/story-gate.md': b'# Story Gate\n',
        'prds/ui/features/old-gate.md': b'# Old Gate\n',
        'prds/know/features/recall.md': b'# Recall\n',
        'briefs/build-brief-recall.md': b'# Build brief\n\nBuilds [recall](../prds/know/features/recall.md).\n',
    }, folder=FOLDER)
    prd = typed('prds/ui/PRD.md', PRD_TYPE)
    view = typed('prds/ui/features/feature-view.md', FEATURE_TYPE, prd=prd)
    gate = typed('prds/ui/features/story-gate.md', FEATURE_TYPE, prd=prd)
    old = typed('prds/ui/features/old-gate.md', FEATURE_TYPE, prd=prd)
    recall = typed('prds/know/features/recall.md', FEATURE_TYPE)
    brief = typed('briefs/build-brief-recall.md', BRIEF_TYPE)
    ArtifactSupersession.objects.create(superseding=gate, superseded=old, actor='tester', added_at=timezone.now())

    stories = {
        'rule1': story('rule one', links=[gate]),
        'two_links': story('two general links', links=[view, recall]),
        'rule2': story('rule two', description='Part of features/recall.md.'),
        'rule3': story('rule three', links=[brief]),
        'rule4': story('rule four', description='Nothing named here.'),
        'check': story('a check', description='Checks the Features View.', assignee='quality-engineer-agent'),
        'ambiguous': story('ambiguous', description='Touches Features View and Story Gate.'),
        'deleted': story('deleted', description='Builds the Features View.'),
        'not_a_spec': story('linked to a PRD', document=prd),
        'replaced': story('names a replaced one', description='Rework of the Old Gate.'),
        'linked': story('already linked', document=view),
    }
    store.mark_work_item_deleted(stories['deleted'], actor='tester')
    return {'prd': prd, 'view': view, 'gate': gate, 'old': old, 'recall': recall, 'brief': brief,
            'stories': stories}


# ------------------------------------------------------------ the dry run

def test_the_dry_run_changes_no_table_and_prints_the_lines_of_the_run(seeded):
    before = tables()

    dry = run()

    assert tables() == before
    assert dry[-1].startswith('dry run: nothing was written')
    applied = run('--apply')
    assert dry[:-1] == applied


# ---------------------------------------------------------------- --apply

def test_the_run_writes_the_expected_links_and_reports_every_other_story(seeded):
    s = seeded['stories']
    lines = run('--apply')

    assert linked(s['rule1']) == str(seeded['gate'].id)
    assert linked(s['two_links']) == str(seeded['view'].id)
    assert linked(s['rule2']) == str(seeded['recall'].id)
    assert linked(s['rule3']) == str(seeded['recall'].id)
    for key in ('rule4', 'check', 'ambiguous', 'deleted', 'replaced'):
        assert linked(s[key]) is None, key
    assert linked(s['not_a_spec']) == str(seeded['prd'].id)
    assert linked(s['linked']) == str(seeded['view'].id)
    assert WorkItemSpecificationLink.objects.get(work_item_id=s['rule1']).requirement_id == ''

    assert lines[0] == 'linked 4'
    assert 'by rule 1' in line_of(lines, s['rule1'])
    two = line_of(lines, s['two_links'])
    assert 'by rule 1' in two and spec_label('prds/know/features/recall.md') in two
    assert 'by rule 2' in line_of(lines, s['rule2'])
    assert 'by rule 3' in line_of(lines, s['rule3'])
    assert fill_features.NO_EVIDENCE in line_of(lines, s['rule4'])
    assert fill_features.CHECK_STORY in line_of(lines, s['check'])
    ambiguous = line_of(lines, s['ambiguous'])
    assert spec_label('prds/ui/features/feature-view.md') in ambiguous
    assert spec_label('prds/ui/features/story-gate.md') in ambiguous
    assert 'rule four' in line_of(lines, s['rule4'])
    assert f'{PROJECT}/{FOLDER}/prds/ui/PRD.md' in line_of(lines, s['not_a_spec'])
    replaced = line_of(lines, s['replaced'])
    assert spec_label('prds/ui/features/old-gate.md') in replaced and 'replaced' in replaced
    assert not [line for line in lines if line.startswith(s['deleted'])]
    assert not [line for line in lines if line.startswith(s['linked'])]


def test_the_run_changes_no_status_creates_no_item_and_publishes_only_updates(seeded):
    before = tables()
    events = set(OutboxEvent.objects.values_list('id', flat=True))

    run('--apply')

    after = tables()
    assert after['items'] == before['items']
    assert after['documents'] == before['documents'] and after['statuses'] == before['statuses']
    new = OutboxEvent.objects.exclude(id__in=events)
    assert new.count() == 4
    assert set(new.values_list('event_type', flat=True)) == {'work_item.updated'}
    assert all(e.payload['changed'] == ['feature'] for e in new)
    history = WorkItemHistory.objects.filter(field='feature', actor=fill_features.ACTOR)
    assert history.count() == 4


def test_the_second_run_writes_no_row(seeded):
    first = run('--apply')
    after_first = tables()

    second = run('--apply')

    assert tables() == after_first
    assert second[0] == 'linked 0'
    assert len(second) == len(first) - 4


def test_a_story_that_the_store_refuses_is_reported_and_the_command_goes_on(seeded, monkeypatch):
    s = seeded['stories']
    real = store.set_story_feature

    def refusing(item_id, document_id, *, actor, **options):
        if str(item_id) == s['rule1']:
            raise WriteGateRejectedError('project is in Jira mode')
        return real(item_id, document_id, actor=actor, **options)

    monkeypatch.setattr(store, 'set_story_feature', refusing)
    lines = run('--apply')

    assert linked(s['rule1']) is None
    assert 'the store refused the link: project is in Jira mode' in line_of(lines, s['rule1'])
    assert linked(s['rule2']) == str(seeded['recall'].id)
    assert lines[0] == 'linked 3'


def test_a_link_that_a_person_sets_while_the_fill_runs_stays(seeded, monkeypatch):
    """REQ-05: the fill never changes a link that exists, also one set
    between its read of the stories and its write."""
    s = seeded['stories']
    real = store.set_story_feature

    def racing(item_id, document_id, *, actor, **options):
        if str(item_id) == s['rule2']:
            real(item_id, seeded['view'].id, actor='alice')
        return real(item_id, document_id, actor=actor, **options)

    monkeypatch.setattr(store, 'set_story_feature', racing)
    lines = run('--apply')

    assert linked(s['rule2']) == str(seeded['view'].id)
    assert line_of(lines, s['rule2']) == f"{s['rule2']} rule two: {fill_features.GOT_FEATURE_MEANWHILE}"
    rows = WorkItemHistory.objects.filter(work_item_id=s['rule2'], field='feature')
    assert list(rows.values_list('actor', flat=True)) == ['alice']
    assert lines[0] == 'linked 3'
    assert linked(s['rule1']) == str(seeded['gate'].id)


# -------------------------------------------------------- the rule for a text

def spec(path: str, title: str) -> Specification:
    return Specification(str(uuid.uuid4()), 'repo', path, title)


def test_a_text_names_a_specification_by_its_path_from_features_on_or_by_its_whole_title():
    view = spec('prds/ui/features/feature-view.md', 'Features View')
    gate = spec('prds/ui/features/story-gate.md', 'Story Gate')
    specs = [view, gate]

    assert specifications_named('see features/feature-view.md', specs) == [view]
    assert specifications_named('the Story Gate, built', specs) == [gate]
    assert specifications_named('the story gate', specs) == []          # the letter case differs
    assert specifications_named('the Story Gates', specs) == []         # not a separate word
    assert specifications_named('feature-view.md', specs) == []         # not from features/ on
    assert specifications_named('Features View and Story Gate', specs) == [view, gate]
    assert specifications_named(None, specs) == []


def test_a_path_that_ends_two_paths_or_a_title_that_two_have_names_neither():
    one = spec('prds/a/features/gate.md', 'Gate A')
    two = spec('prds/b/features/gate.md', 'Gate B')
    assert specifications_named('features/gate.md', [one, two]) == []
    assert specifications_named('Gate A', [one, two]) == [one]

    same_one = spec('prds/a/features/x.md', 'Same')
    same_two = spec('prds/b/features/y.md', 'Same')
    assert specifications_named('the Same thing', [same_one, same_two]) == []
    assert specifications_named('features/y.md', [same_one, same_two]) == [same_two]

"""
Work-item paths REQ-11, track T8: scenarios of the rows of Vertair itself
for the moves that Core makes for releases, audits and splits.

Each scenario prepares its item with the status set directly in the database
(`new_item`), starts the real act that the row's sentence names, and finds
the move in the item's history with the right maker (`assert_moved`).
"""

from __future__ import annotations

import uuid

import pytest

from workitems import moves, store
from workitems.materialize import MaterializationUnresolvedArtifactError, materialize_decomposition
from workitems.models import WorkItem

from tests.test_subtask_completion import CANDIDATE, PROJECT, cut, make_story
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    DRAFTING, PRD_PATH, agent_write, audit_env, audit_story, item, run_pass, scope_task, start,
)
from tests.work_item_scenarios import assert_moved, last_move, new_item, shows

# The answers of the cut endpoint, which runs `releases.decide_cut`.
CUT = {'decision': 'cut', 'candidateSha': CANDIDATE}
REFUSED = {'decision': 'refused'}
STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c',
                'edgeCases': 'e', 'outOfScope': 'oos'}
# A new subtask of a story carries its criteria (Assure 1 REQ-01).
DESCRIPTION = 'Build the endpoint.\n\n## Acceptance Criteria\n- it answers 200'


def _parent(kind: str) -> str:
    """A parent of the kind at `ready`, as the Refinement Agent finds it."""
    values = {'storyDetail': STORY_DETAIL} if kind == 'story' else {}
    return new_item(kind, 'ready', project=PROJECT, **values)


def _proposal(**fields) -> dict:
    return {'id': str(uuid.uuid4()), 'displayName': 'Backend: build it', 'description': DESCRIPTION,
            'agent': 'backend-agent', 'Blocked By': [], **fields}


def _split(parent_id: str, *subtasks) -> None:
    """The split as the command `materializeDecomposition` applies it."""
    materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': list(subtasks)}, PROJECT,
                              actor='refinement-agent')


# ---------------------------------------------------------------------------
# The release
# ---------------------------------------------------------------------------

@shows('candidate-built', 'release')
def test_candidate_built_the_report_of_the_candidate_moves_the_release_to_in_review(clean_db):
    release = new_item('release', 'in-progress', project=PROJECT)
    assert cut(release, 1) == CUT

    store.report_release_candidate(release, candidate_sha=CANDIDATE)

    # The build job reports through the outside interface, and REQ-03 keeps
    # the origin of its event as it is: EXTERNAL_API, whose maker is a
    # person. The true maker of the move, Vertair itself, is proved in T4.
    #
    # The brief asks for `assert_moved(..., maker=moves.PERSON)`. That call
    # cannot pass: `assert_moved` also asserts that the row fits the move by
    # that maker, and `candidate-built` is a row of Vertair itself, so with a
    # person only `hand-release` fits. `work_item_scenarios.py` is not this
    # track's file, so the scenario asserts the two halves itself: the move
    # with its recorded maker, and that the row fits the two statuses by the
    # row's own maker.
    assert last_move(release)[:3] == ('in-progress', 'in-review', moves.PERSON)
    fitting = {row.id for row in moves.fitting_rows('release', 'in-progress', 'in-review', moves.VERTAIR)}
    assert 'candidate-built' in fitting


@shows('candidate-refused', 'release')
def test_candidate_refused_a_cut_that_the_gate_refuses_moves_the_release_back_to_proposed(clean_db):
    # A story of the candidate that no person has accepted refuses the cut.
    make_story('Checkout', status='in-review', pr=1)
    release = new_item('release', 'in-progress', project=PROJECT)

    assert cut(release, 1) == REFUSED

    assert_moved(release, 'candidate-refused', 'in-progress', 'proposed')


# ---------------------------------------------------------------------------
# The split
# ---------------------------------------------------------------------------

@shows('split-refused', 'story', 'part', 'task')
@pytest.mark.parametrize('kind', ['story', 'part', 'task'])
def test_split_refused_a_split_with_an_unknown_artifact_moves_the_parent_to_needs_clarification(clean_db, kind):
    parent = _parent(kind)

    with pytest.raises(MaterializationUnresolvedArtifactError):
        _split(parent, _proposal(artifactLinks=[str(uuid.uuid4())]))

    assert_moved(parent, 'split-refused', 'ready', 'needs-clarification')


@shows('split-off', 'part', 'task')
@pytest.mark.parametrize('parent_kind, kind', [('story', 'part'), ('task', 'task')])
def test_split_off_a_subtask_that_nothing_blocks_moves_to_ready(clean_db, parent_kind, kind):
    # A split off child of a story is a part. A split off child of a task
    # is a task.
    parent = _parent(parent_kind)
    subtask = _proposal()

    _split(parent, subtask)

    child = WorkItem.objects.get(pk=subtask['id'])
    assert moves.kind_of(child.type, parent_kind) == kind
    assert_moved(subtask['id'], 'split-off', 'proposed', 'ready')


# ---------------------------------------------------------------------------
# The audit
#
# An audit has the type `AUDIT_STEP_IRI`, not `story`, and its passes stand
# under it, so `kind_of` reads both as tasks.
# ---------------------------------------------------------------------------

def _pass_task(story) -> str:
    """The scope task done and the first `audit-pass` task at `in-progress`,
    the statuses set directly in the database."""
    WorkItem.objects.filter(pk=scope_task(story).id).update(status='done')
    task = new_item('task', 'ready', project=item(story).project,
                    displayName=f'audit-pass: {item(story).display_name}', parentId=str(story),
                    assigneeAgentId=DRAFTING)
    WorkItem.objects.filter(pk=task).update(status='in-progress')
    return task


@shows('pass-refused', 'task')
def test_pass_refused_a_pass_by_the_writer_of_the_document_cancels_its_task(audit_env):
    story = audit_story(audit_env)
    # The session that wrote an audited document may not audit it.
    agent_write(audit_env, audit_env.drafting.token, 'drafter', PRD_PATH, b'# PRD\n\nRevised.\n')
    task = _pass_task(story)

    response = start(audit_env, task, 'drafter')

    assert response.status_code == 409, response.content
    assert_moved(task, 'pass-refused', 'in-progress', 'cancelled')


@shows('audit-passed', 'task')
@shows('pass-recorded', 'task')
def test_audit_passed_and_pass_recorded_a_pass_without_findings_ends_the_audit_and_its_task(audit_env):
    story = audit_story(audit_env)
    task = _pass_task(story)

    _, response = run_pass(audit_env, task, 'p', 'Pass')

    assert response.status_code == 200, response.content
    assert_moved(story, 'audit-passed', 'proposed', 'done')
    assert_moved(task, 'pass-recorded', 'in-progress', 'done')

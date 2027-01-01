"""
Decision and Approval Types REQ-06, Core's part: the command
``createApproval`` (``{command, actor, workItemId, input}``) through the
command consumer's real handler, against a real library repository, the real
assignment check, write gate and rejection comment.

The handler is the one the stream consumer runs for each delivery
(``command_consumer._handler``); a repeated delivery is the same envelope,
with the same ``messageId``, handled again.
"""

from __future__ import annotations

import ast
import inspect
import os
import uuid

import pytest

from library import approvals, gitrepo
from tests.test_library_app_support import lib
from tests.test_library_approvals import DOC, OTHER, ask_body, counts, import_into, setup, sha, tree_of
from tests.test_library_work_item import PROJECT, new_item
from workitems import command_consumer, store
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemApproval, WorkItemComment

__all__ = ['lib']

AGENT = 'pm-agent'
NOT_MERGED = 'The document has changes that are not merged. Merge them, then ask for the approval.'


def envelope(agent_item: str, values: dict, *, actor: str = AGENT) -> dict:
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'createApproval', 'actor': actor, 'workItemId': agent_item, 'input': values,
    })


def comments_on(item_id: str) -> list[str]:
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at', 'id')
                .values_list('body', flat=True))


def test_req06_the_command_creates_the_item_and_the_row_asked_by_the_actor(lib):
    _, _, docs = setup(lib)
    agent_item = new_item()
    values = ask_body(docs[DOC])

    command_consumer._handler(envelope(agent_item, values))

    item = WorkItem.objects.get(id=values['id'])
    assert (item.type, item.status, item.project, item.display_name, item.assignee_user.username,
            item.assignee_agent_id, item.parent_id) == (
        'approval', 'ready', PROJECT, values['title'], values['assignee'], None, None)
    row = WorkItemApproval.objects.get(work_item_id=item.id)
    assert (row.artifact_id, row.document_path, row.sha256, row.allows, row.does_not_allow, row.requested_by,
            row.outcome) == (
        docs[DOC].id, f'{PROJECT}/{DOC}', approvals.version(docs[DOC])[1], values['allows'],
        values['doesNotAllow'], AGENT, None)
    assert row.sha256 == sha((tree_of(lib) / DOC).read_bytes())
    assert comments_on(agent_item) == []


def test_req06_a_repeated_delivery_creates_nothing(lib):
    _, _, docs = setup(lib)
    agent_item = new_item()
    delivered = envelope(agent_item, ask_body(docs[DOC]))

    command_consumer._handler(delivered)
    after_first = counts()
    command_consumer._handler(delivered)

    assert counts() == after_first
    assert WorkItemApproval.objects.count() == 1
    assert comments_on(agent_item) == []


def test_req06_an_unmerged_document_creates_no_item_and_one_comment_on_the_agents_item(lib):
    _, _, docs = setup(lib)
    agent_item = new_item()
    (tree_of(lib) / OTHER).write_bytes(b'# B\n\nnot merged\n')
    values = ask_body(docs[OTHER])
    delivered = envelope(agent_item, values)
    before = WorkItemApproval.objects.count(), WorkItem.all_objects.filter(type='approval').count()

    for _ in range(2):  # a redelivery adds no second comment
        with pytest.raises(store.ValidationError) as raised:
            command_consumer._handler(delivered)
        assert str(raised.value) == NOT_MERGED
        assert raised.value.permanent is True
        assert command_consumer.is_permanent_rejection(raised.value)

    assert (WorkItemApproval.objects.count(), WorkItem.all_objects.filter(type='approval').count()) == before
    assert not WorkItem.all_objects.filter(id=values['id']).exists()
    [comment] = comments_on(agent_item)
    assert comment.startswith('[system] createApproval rejected: ')
    assert NOT_MERGED in comment


UNKNOWN = str(uuid.uuid4())


@pytest.mark.parametrize('values, sentence', [
    (lambda docs: ask_body(docs[DOC], assignee=AGENT), 'You cannot ask yourself for an approval.'),
    (lambda docs: ask_body(docs[DOC], title=' '), 'The key title must be text that is not blank.'),
    (lambda docs: ask_body(UNKNOWN), f'The document {UNKNOWN} is not in the library.'),
])
def test_req06_each_refusal_of_the_request_is_a_validation_error_with_its_sentence(lib, values, sentence):
    _, _, docs = setup(lib)
    agent_item = new_item()
    before = counts()

    with pytest.raises(store.ValidationError) as raised:
        command_consumer.handle_command(envelope(agent_item, values(docs)))

    assert str(raised.value) == sentence
    assert isinstance(raised.value.__cause__, approvals.decisions.Refused)
    assert counts() == before


def test_req06_a_missing_document_file_is_refused_for_good(lib):
    _, _, docs = setup(lib)
    agent_item = new_item()
    os.remove(tree_of(lib) / DOC)

    with pytest.raises(store.ValidationError, match='not merged'):
        command_consumer._handler(envelope(agent_item, ask_body(docs[DOC])))
    assert len(comments_on(agent_item)) == 1


def test_req06_a_document_of_another_project_is_refused(lib):
    _, _, _docs = setup(lib)
    gitrepo.Repo('library').create()
    other = import_into(lib, {'c.md': b'# C\n'}, repo='library')
    agent_item = new_item()

    with pytest.raises(store.ValidationError, match='belongs to the project library, not to '):
        command_consumer._handler(envelope(agent_item, ask_body(other['strategy/c.md'])))
    assert WorkItemApproval.objects.count() == 0


def test_req06_the_consumer_imports_the_library_inside_the_function_only():
    """``workitems`` imports ``library`` at the place of use (brief §5 rule 6),
    as ``workitems/prd_review.py`` does."""
    tree = ast.parse(inspect.getsource(command_consumer))
    top = [node for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))]
    assert not [node for node in top if isinstance(node, ast.ImportFrom) and (node.module or '').startswith('library')]
    assert 'from library import approvals' in inspect.getsource(command_consumer.create_approval)

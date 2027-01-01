"""
Features View REQ-06, Core's part: ``artifacts.delivered_fill.set_delivered``
sets Delivered on one Feature Specification as Core's own caller, and the
status routes still refuse Delivered to a person and to an unproven agent
with the present codes.

The documents and the delivery-check task are made as in
``test_v82_status_delivered``, through Core's real routes.
"""

from __future__ import annotations

import uuid

import pytest
from django.utils import timezone

from artifacts import delivered_fill
from artifacts.models import ArtifactStatusChange, ArtifactSupersession
from tests.artifacts_support import admin_client, without_status
from tests.test_definition_work_tracking_status import library_set, new_doc
from tests.test_library_access_support import library_env, record, status_call  # noqa: F401
from tests.test_library_app_support import person
from tests.test_v82_status_delivered import (  # noqa: F401
    FEATURE, NOT_MET, NOT_SETTABLE, PRD, agent, deliver, delivery_task, history, story,
)
from workitems.models import WorkItem


def old_doc(**kwargs):
    """A document from before the rule that a new specification starts as Draft."""
    return without_status(new_doc(**kwargs))


def item_count() -> int:
    return WorkItem.all_objects.count()


# ------------------------------------------------------------ the function

def test_a_specification_with_an_empty_status_becomes_delivered_with_one_history_row_by_core(library_env):
    feature = old_doc(type_name=FEATURE)
    before = item_count()

    outcome = delivered_fill.set_delivered(feature.pk)

    assert outcome == delivered_fill.Outcome(True)
    assert record(feature.id)['status'] == 'Delivered'
    rows = history(feature)
    assert len(rows) == 1
    assert rows[0]['actor'] == 'platform:core' and rows[0]['newStatus'] == 'Delivered'
    assert rows[0]['previousStatus'] is None
    # No delivery-check task, no basis, and no work item is created.
    assert item_count() == before


def test_the_second_call_writes_nothing(library_env):
    feature = old_doc(type_name=FEATURE)
    assert delivered_fill.set_delivered(feature.pk).written

    again = delivered_fill.set_delivered(feature.pk)

    assert again == delivered_fill.Outcome(False, delivered_fill.HAS_STATUS)
    assert ArtifactStatusChange.objects.filter(artifact_id=feature.pk).count() == 1


@pytest.mark.parametrize('status', ['Draft', 'In Progress', 'Audited'])
def test_a_specification_with_a_status_is_not_set(library_env, status):
    feature = old_doc(type_name=FEATURE)
    type(feature).objects.filter(pk=feature.pk).update(status=status)

    outcome = delivered_fill.set_delivered(feature.pk)

    assert outcome == delivered_fill.Outcome(False, delivered_fill.HAS_STATUS)
    assert record(feature.id)['status'] == status
    assert history(feature) == []


def test_a_replaced_specification_is_not_set(library_env):
    old, new = old_doc(type_name=FEATURE), old_doc(type_name=FEATURE)
    ArtifactSupersession.objects.create(superseding=new, superseded=old, actor='tester', added_at=timezone.now())

    outcome = delivered_fill.set_delivered(old.pk)

    assert outcome == delivered_fill.Outcome(False, delivered_fill.REPLACED)
    assert record(old.id)['status'] is None and history(old) == []


def test_a_document_that_is_not_a_specification_is_not_set(library_env):
    prd = old_doc(type_name=PRD)

    outcome = delivered_fill.set_delivered(prd.pk)

    assert outcome == delivered_fill.Outcome(False, delivered_fill.NOT_A_SPECIFICATION)
    assert record(prd.id)['status'] is None


def test_a_missing_document_is_reported(library_env):
    assert delivered_fill.set_delivered(uuid.uuid4()) == delivered_fill.Outcome(False, delivered_fill.NO_DOCUMENT)


def test_the_text_and_the_update_time_of_the_document_do_not_change(library_env):
    feature = old_doc(type_name=FEATURE)
    before = type(feature).objects.get(pk=feature.pk)

    delivered_fill.set_delivered(feature.pk)

    after = type(feature).objects.get(pk=feature.pk)
    assert (after.file.name, after.updated_at) == (before.file.name, before.updated_at)


# --------------------------------------------- the routes still refuse others

def test_a_person_is_still_refused_delivered_with_the_present_code(agent):
    feature = old_doc(type_name=FEATURE)
    story(feature, finished=True)
    body = {'status': 'Delivered', 'taskId': str(delivery_task()), 'basis': [str(feature.pk)]}

    admin = status_call(feature.id, body, client=admin_client('p-admin-fill'))
    library = library_set(person('fill-person'), feature, body)

    for response in (admin, library):
        assert (response.status_code, response.json()['error']) == (403, NOT_SETTABLE), response.content
    assert record(feature.id)['status'] is None and history(feature) == []


def test_an_agent_without_its_delivery_check_task_is_still_refused_with_the_present_code(agent):
    feature = old_doc(type_name=FEATURE)
    story(feature, finished=True)

    refused = deliver(feature, agent.token, basis=[feature])

    assert (refused.status_code, refused.json()['error']) == (403, NOT_SETTABLE)
    assert record(feature.id)['status'] is None and history(feature) == []


def test_an_agent_whose_basis_is_not_done_is_still_refused_with_the_present_code(agent):
    feature = old_doc(type_name=FEATURE)
    story(feature, finished=False)

    refused = deliver(feature, agent.token, task=delivery_task(), basis=[feature])

    assert (refused.status_code, refused.json()['error']) == (409, NOT_MET)
    assert record(feature.id)['status'] is None and history(feature) == []

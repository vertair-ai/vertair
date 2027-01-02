"""
Pipeline Test Suites REQ-14, Core's sentence: "Core stores it beside
`preview_url` as `test_run_url`." The release candidate job sends
`testRunUrl` in the page's fields when the candidate commit holds a
declaration of test suites, and sends no such field otherwise.

Through the real endpoint the job calls, then the two reads, the full
record and the release's page: a report that carries `testRunUrl` returns
it as `test_run_url` (and as `testRunUrl` in the page's read); one without
it returns `null`, and every other field is as it was before.
"""

from __future__ import annotations

import json

from django.contrib.auth.models import AnonymousUser
from django.test import Client

from workitems import release_approval, store

from tests.test_subtask_completion import CANDIDATE
from tests.test_views_http_api import _create_release, _request_and_cut_release

TEST_RUN_URL = ('https://jenkins.example/job/alpha/job/PR-12/'
                'lastCompletedBuild/artifact/test-evidence/summary.txt')
FIELDS = {'candidateSha': CANDIDATE, 'buildIdentifier': 'build-9',
          'previewUrl': f'https://preview.example/{CANDIDATE}'}
# The ids and the check differ from one release to the next.
IDS = {'id', 'work_item_id', 'check', 'checkId', 'criteria'}


def _reported(body):
    client = Client()
    item_id = _create_release(client)
    _request_and_cut_release(client, item_id)
    res = client.post(f'/admin/work-items/{item_id}/release-candidate', data=json.dumps(body),
                      content_type='application/json')
    assert res.status_code == 200, res.content
    full = client.get(f'/work-items/{item_id}', {'full': 'true'}).json()
    page = release_approval.read_release(store.get_work_item(item_id), AnonymousUser())
    return res.json(), full, page


def _rest(values, field):
    return {k: v for k, v in values.items() if k not in IDS | {field}}


def test_a_report_with_test_run_url_returns_it_as_test_run_url(clean_db):
    answer, full, page = _reported({**FIELDS, 'testRunUrl': TEST_RUN_URL})

    assert answer['releaseDetail']['test_run_url'] == TEST_RUN_URL
    assert full['releaseDetail']['test_run_url'] == TEST_RUN_URL
    assert page['testRunUrl'] == TEST_RUN_URL
    assert full['releaseDetail']['preview_url'] == FIELDS['previewUrl']
    assert page['previewUrl'] == FIELDS['previewUrl']


def test_a_report_without_test_run_url_returns_null_and_changes_nothing_else(clean_db):
    _, with_full, with_page = _reported({**FIELDS, 'testRunUrl': TEST_RUN_URL})
    answer, full, page = _reported(dict(FIELDS))

    assert answer['releaseDetail']['test_run_url'] is None
    assert full['releaseDetail']['test_run_url'] is None
    assert page['testRunUrl'] is None

    assert full['releaseDetail']['candidate_sha'] == CANDIDATE
    assert full['releaseDetail']['build_identifier'] == 'build-9'
    assert full['releaseDetail']['preview_url'] == FIELDS['previewUrl']
    assert full['status'] == with_full['status'] == 'in-review'
    assert _rest(full['releaseDetail'], 'test_run_url') == _rest(with_full['releaseDetail'], 'test_run_url')
    assert _rest(page, 'testRunUrl') == _rest(with_page, 'testRunUrl')

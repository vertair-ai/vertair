import { cleanup, screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import type { Release } from '../platform/releases';
import type { WorkItem } from '../platform/workItems';

/**
 * Pipeline Test Suites REQ-14, "the release's page shows the link": with `testRunUrl` set, the release's section shows
 * one link with REQ-14's text and the address; without it, no such link.
 */

// REQ-14's text, copied from the requirement, not read from the module.
const TEXT = 'Full test run of the release commit';
const ADDRESS = 'https://jenkins.example/job/alpha/job/PR-12/lastCompletedBuild/artifact/test-evidence/summary.txt';
const SHA = 'a'.repeat(40);

const item: WorkItem = {
  id: 'r1',
  project: 'alpha',
  type: 'release',
  display_name: 'Release r1',
  status: 'in-review',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
  parked: null,
};

const release = (patch: Partial<Release> = {}): Release => ({
  id: 'r1',
  project: 'alpha',
  name: 'Release r1',
  status: 'in-review',
  recorded: true,
  canRequest: false,
  canCancel: true,
  canApprove: false,
  canCheck: false,
  reason: 'Your account may not approve.',
  notes: null,
  candidateSha: SHA,
  buildIdentifier: 'build-42',
  previewUrl: 'https://preview.example.com/alpha/',
  baseSha: null,
  lastVersionTag: null,
  proposedVersion: null,
  proposalRule: null,
  version: null,
  mergeSha: null,
  deployedAt: null,
  tag: null,
  contents: null,
  check: null,
  criteria: [],
  ...patch,
});

async function section(r: Release) {
  mockApi({ username: 'alice', workItems: [item], releases: { r1: r } });
  renderApp('#/tasks?project=alpha&item=r1');
  return within(await screen.findByRole('dialog')).findByRole('region', { name: 'Release' });
}

test('REQ-14 with test_run_url the page shows one link with the text and the address', async () => {
  const s = await section(release({ testRunUrl: ADDRESS }));
  const links = within(s).getAllByRole('link', { name: TEXT });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', ADDRESS);
  expect(links[0].textContent).toBe(TEXT);
});

test('REQ-14 without test_run_url the page shows no link', async () => {
  for (const r of [release({ testRunUrl: null }), release()]) {
    const s = await section(r);
    expect(within(s).queryByRole('link', { name: TEXT })).toBeNull();
    expect(within(s).queryByText(TEXT)).toBeNull();
    expect(s.querySelector('[data-field="test-run"]')).toBeNull();
    // The preview address is still shown, so the section was read.
    expect(within(s).getByRole('link', { name: 'https://preview.example.com/alpha/' })).toBeInTheDocument();
    cleanup();
  }
});

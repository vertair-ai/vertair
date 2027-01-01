import { MENU } from './mockDecisions';

/**
 * One answered decision, key for key and in the order in which Core sends it: `library_work_items` and
 * `serialize_comment`, and what the two reads add to them, `affects` as the contract of the affects brief gives it, and `settlesNothing` last, the stored marks as the contract of the decision status brief gives them (`library/work_items.py`, `library/decisions.py`). The mocks
 * hold only the fields that the UI uses; this holds them all.
 */
const ID = '6f1d2c3b-4a59-4e68-8f70-1b2c3d4e5f60';
const SHARED = {
  id: ID,
  external_key: null,
  // A decision has its own type (Decision and Approval Types REQ-01).
  type: 'decision',
  display_name: 'Decision 1: Which database?',
  description: `Question key: ${ID}\n${MENU}`,
  status: 'ready',
  assignee_agent_id: null,
  assignee_user: 'alice',
  priority: 0,
  writes_files: null,
  writes_services: null,
  parent_id: null,
  project: 'alpha',
  created_at: '2026-12-20T09:00:00.123456+00:00',
  updated_at: '2026-12-21T09:30:00.654321+00:00',
  feature: null,
  prd: { id: '0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d', name: 'Decisions in the UI' },
};
const COMMENTS = [
  {
    id: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
    work_item_id: ID,
    author: 'alice',
    body: '2. It fits the budget.',
    reference_file: null,
    reference_function: null,
    source_message_id: null,
    relayed_by: 'manager',
    created_at: '2026-12-21T09:30:00.654321+00:00',
  },
];

/** The ten minimum statuses in Core's order (`status_vocabulary.MINIMUM_STATUSES`). */
const STATUSES = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed'];
/** `choices` for a task in a project with one installed agent and two assignable people (Act on a Work Item REQ-02). */
const TASK_CHOICES = { statuses: STATUSES, agents: ['coder'], people: ['alice', 'bob'], linkTypes: ['blocks', 'relates-to'] };
const STORY_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const HISTORY_ROW = { id: '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7', work_item_id: ID, field: 'status', old_value: null, new_value: 'proposed', actor: 'manager', occurred_at: '2026-12-20T09:00:00.123456+00:00' };

/** `GET /api/decisions/<id>`, and one row of `GET /api/decisions`. */
export const CORE_DECISION = {
  ...SHARED,
  decisionNumber: 1,
  comments: COMMENTS,
  outcome: 'answer-taken' as const,
  answer: { body: COMMENTS[0].body, author: 'alice', createdAt: COMMENTS[0].created_at, relayedBy: 'manager' },
  recordTask: { id: 'd4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70', status: 'ready', statusSince: '2026-12-21T09:30:00.654321+00:00' },
  record: null,
  rePresentedBy: null,
  affects: [{ id: '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e', name: 'Orders survive a restart', type: 'story', status: 'blocked', link: 'blocks' as const }],
  settlesNothing: [4],
};

/** `GET /api/work-items/<id>` for the same decision: open, so `choices` is null, and its `blocks` link to the story. */
export const CORE_WORK_ITEM = {
  ...SHARED,
  comments: COMMENTS,
  decision: 'open' as const,
  commentable: false,
  prdReview: null,
  approval: null,
  storyDetail: null,
  links: [{ id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', linkType: 'blocks', direction: 'from' as const, item: { id: '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e', display_name: 'Orders survive a restart', status: 'blocked' } }],
  history: [HISTORY_ROW],
  choices: null,
};

/** The same read for a story: no decision, and a description that was never written. */
export const CORE_STORY = {
  ...SHARED,
  id: STORY_ID,
  external_key: 'ALPHA-7',
  type: 'story',
  display_name: 'Orders survive a restart',
  description: null,
  assignee_user: null,
  assignee_agent_id: 'coder',
  comments: [{ ...COMMENTS[0], id: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b', work_item_id: STORY_ID, author: 'bob', body: 'Seen on the test host.', relayed_by: null }],
  decision: null,
  commentable: true,
  prdReview: null,
  approval: null,
  storyDetail: {
    work_item_id: STORY_ID,
    behavior: 'An order placed before a restart is there after it.',
    acceptance_criteria: 'Restart the service with one open order; the order is listed.',
    constraints: 'One host.',
    edge_cases: '',
    out_of_scope: 'Replication.',
    value_hypothesis: 'Fewer lost orders.',
    test_measurement: 'No order lost in a week of restarts.',
  },
  // The link of the decision above, at its `to` end, and a related task. A history row for a link is on the `to` item only.
  links: [
    { id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', linkType: 'blocks', direction: 'to' as const, item: { id: ID, display_name: 'Decision 1: Which database?', status: 'ready' } },
    { id: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', linkType: 'relates-to', direction: 'from' as const, item: { id: '9c8b7a6f-5e4d-4c3b-8a29-1f0e9d8c7b6a', display_name: 'Review the PRD: orders', status: 'ready' } },
  ],
  history: [
    { ...HISTORY_ROW, id: '4f5a6b7c-8d9e-4f0a-b1c2-d3e4f5a6b7c8', work_item_id: STORY_ID },
    { id: '5a6b7c8d-9e0f-4a1b-c2d3-e4f5a6b7c8d9', work_item_id: STORY_ID, field: 'work_item_link', old_value: null, new_value: `blocks:${ID}`, actor: 'alice', occurred_at: '2026-12-21T09:30:00.654321+00:00' },
  ],
  // A story is offered no status whose baseline is `done`.
  choices: { ...TASK_CHOICES, statuses: STATUSES.filter((s) => s !== 'done') },
};

/**
 * The same read for a review task (New PRD REQ-05): `prdReview` as the contract of the New PRD brief gives it, its drafting
 * task's status the baseline, and one document linked to the step item.
 */
export const CORE_REVIEW_TASK = {
  ...SHARED,
  id: '9c8b7a6f-5e4d-4c3b-8a29-1f0e9d8c7b6a',
  type: 'task',
  display_name: 'Review the PRD: orders',
  description: null,
  prd: null,
  comments: [],
  decision: null,
  commentable: true,
  prdReview: {
    draftingTask: { id: '2b3c4d5e-6f70-4a81-9b2c-3d4e5f607182', name: '2 Draft the PRD: orders', status: 'needs-clarification' },
    lastComment: { author: 'pm-drafting-agent', body: 'Which market comes first?', createdAt: '2026-12-25T10:00:00.123456+00:00' },
    documents: [{ id: '5d6e7f80-91a2-4b3c-8d4e-5f60718293a4', title: 'PRD: Orders', path: 'git/library/prds/orders.md', status: 'Draft' }],
    mayAct: true,
  },
  approval: null,
  storyDetail: null,
  links: [],
  history: [],
  choices: TASK_CHOICES,
};

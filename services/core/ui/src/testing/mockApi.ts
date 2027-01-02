import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { vi } from 'vitest';
import App from '../App';
import type { Acceptance, AcceptanceRecord, AcceptanceWrite } from '../platform/acceptance';
import type { Release, ReleaseApprovalWrite } from '../platform/releases';
import type { Feature, FeatureDetail, Features, ReshapeRequest } from '../platform/features';
import type { BuildStart } from '../platform/buildBriefs';
import type { PrdRequestProject } from '../platform/prdRequests';
import type { DocumentStatus, Listing, TreeEntry, UnmergedDocument } from '../platform/library';
import type { DocumentsByStatusList } from '../platform/documentsByStatus';
import type { SearchAnswer } from '../platform/search';
import type { Approval, PrdReview, ReshapeReview, WorkItem, WorkItemComment, WorkItemDetail } from '../platform/workItems';

/**
 * An in-memory stand-in for Core's library API, installed as `fetch`. It answers the calls the UI makes with
 * the shapes Core's views return, records every request, and lets a test script a refusal for any call.
 */

export interface MockFile {
  /** `git/<repo>/<path>` or an artifact id. */
  ref: string;
  bytes: Uint8Array;
  /** The artifact record's id, for a registered document. */
  id?: string;
  status?: DocumentStatus;
}

export interface MockOptions {
  username?: string;
  /** `git/<repo>/<path>` → text, or full entries. */
  files?: Record<string, string | Omit<MockFile, 'ref'>>;
  repos?: string[];
  artifacts?: { id: string; originalFilename: string; bytes: Uint8Array }[];
  workItems?: WorkItem[];
  /**
   * What `GET /api/work-items/<id>` adds to a listed item (Work Item Modal REQ-03, Act on a Work Item REQ-01), by id. The default
   * is a plain item, commentable, with no comments, the null that Core sends for no description, `DEFAULT_UPDATED_AT`, no story
   * detail, no links, no history and `choices` null, so that no change control shows unless a test gives its own lists.
   */
  details?: Record<string, Partial<Pick<WorkItemDetail, 'description' | 'comments' | 'decision' | 'commentable' | 'prdReview' | 'approval' | 'tokens' | 'updated_at' | 'storyDetail' | 'links' | 'history' | 'choices'>>>;
  /**
   * How many documents of each repository differ from main. The listing names them (Document UI Improvement REQ-19): a count
   * with no `unmergedDocuments` of its repository stands for that many changed documents `git/<repo>/unmerged-<n>.md`.
   */
  unmerged?: Record<string, number>;
  /** The documents of each repository that differ from main; they set the repository's count and take the place of `unmerged`. */
  unmergedDocuments?: Record<string, UnmergedDocument[]>;
  /**
   * What `GET /api/work-items/<id>/acceptance` answers (Story Acceptance REQ-07), by id; an item with none answers 404, as one that
   * is not a story does. `POST` to the same path writes a record against it (REQ-03), as below.
   */
  acceptance?: Record<string, Acceptance>;
  /**
   * What `GET /api/work-items/<id>/release` answers (Release REQ-01), by id; an item with none answers 404. Each act on
   * it, and `POST /api/releases`, change it as below.
   */
  releases?: Record<string, Release>;
  /** The answer to `GET /api/search` (Universal Search), or a function of the searched text that gives it; three empty groups when none is given. */
  search?: SearchAnswer | ((q: string) => SearchAnswer);
  /**
   * What `GET /api/features` answers (Features View REQ-08), as a function of its `project` parameter, which is undefined
   * when the read names none; undefined from the function answers 404. `featuresFor(SEEDED_FEATURES)` when none is given.
   */
  features?: (project: string | undefined) => Features | undefined;
  /**
   * What `GET /api/features/<key>` answers (Features View REQ-08's single read), as a function of the key; undefined answers
   * 404. When none is given, a feature of the seeded list answers with `featureDetail`'s empty parts, and any other key 404.
   */
  feature?: (key: string) => FeatureDetail | undefined;
  /**
   * What `GET /api/prd-requests/projects` answers (New PRD REQ-01), which also says for which project a person may request a
   * merge (Reshape Features REQ-16). None when no list is given, so that no request control shows unless a test asks.
   */
  prdRequestProjects?: PrdRequestProject[];
  /**
   * What `POST /api/feature-requests` answers (Reshape Features REQ-01), as a function of the body; undefined passes to the
   * default, which accepts a new id with 201, a repeat of the same body with 200 and the same items, and the same id with
   * other values with 409 `ID_IN_USE`. The drafting task's id is the request's id.
   */
  reshape?: (body: ReshapeRequest) => Answer | undefined;
  /**
   * What `GET /api/build-briefs/<id>/start` answers (Reshape Features REQ-14), as a function of the brief's id, called at each
   * read so that a test can change it between reads; a `BuildStart` answers 200, an `Answer` answers as it says, and undefined
   * passes to the default, which answers `BUILD_START_NOT_APPROVED` for any id.
   */
  buildStart?: (id: string) => BuildStart | Answer | undefined;
  /**
   * What `POST /api/build-briefs/<id>/start` answers (Reshape Features REQ-15), as a function of the id and the body; undefined
   * passes to the default, which answers 201 with a new task the first time for a brief, and 200 with the same task afterwards.
   * The task's id is `task-<brief>`.
   */
  startBuild?: (id: string, body: { features: string[] }) => Answer | undefined;
  /**
   * What `POST /api/work-items/<id>/approval` answers (Decision and Approval Types REQ-08) before the default, as a function of
   * the id and the body; undefined passes to the default. A test gives a refusal with it, such as a 409 the default would not give.
   * The default refuses in the order of REQ-08's table and otherwise records the answer as Core does.
   */
  approvalAnswer?: (id: string, body: { action?: unknown; text?: unknown }) => Answer | undefined;
  /**
   * What `GET /api/documents/by-status` answers (Documents by Status REQ-06), or a function that gives it at each read, so that a
   * test can change it between reads. `EMPTY_DOCUMENTS_BY_STATUS` when none is given. A refusal goes through `on`.
   */
  documentsByStatus?: DocumentsByStatusList | (() => DocumentsByStatusList);
  /**
   * A refusal of a facts write to `POST /api/documents/<id>/status` (Facts about a Document), as a function of the document's id
   * and the body; undefined lets the default store the facts. Core's refusal has `error` with the code and `message` with the
   * text, such as 409 `DOCUMENT_ID_IN_USE`. The other new keys of the status answer (`factHistory`, `approval`,
   * `openApprovals`, `governingPrdDocument`) a test gives in the file's `status`.
   */
  factsRefusal?: (id: string, body: FactsBody) => { status: number; error: string; message: string } | undefined;
}

/** The body of a status write: a status, the facts, or both. */
type FactsBody = { status?: string; documentIdentifier?: string | null; targetVersion?: string | null };

/**
 * The answer of `GET /api/documents/by-status` for a library without specifications and with nothing for the person: an empty
 * first group and the seven groups of REQ-06, in the order of PRD §7.10, each with an empty list.
 */
export const EMPTY_DOCUMENTS_BY_STATUS: DocumentsByStatusList = {
  attention: [],
  groups: (['Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered', null] as const).map((status) => ({ status, documents: [] })),
  failures: [],
};

/** The read of the start of a brief whose test gives none: not offered, with Core's sentence for a brief not approved (REQ-14). */
export const BUILD_START_NOT_APPROVED: BuildStart = {
  offered: false,
  missing: 'This build brief is not approved yet, or its approval is not merged.',
  approval: null,
  covers: [],
  task: null,
};

/** The `updated_at` of a single read whose test gives none, in the form Core sends it. */
export const DEFAULT_UPDATED_AT = '2026-12-24T10:00:00.123456+00:00';

/** What a single read holds when a test gives nothing else: the keys of Act on a Work Item REQ-01 empty, `choices` null. */
const DETAIL_DEFAULTS = { description: null, decision: null, commentable: true, updated_at: DEFAULT_UPDATED_AT, storyDetail: null, links: [], history: [], choices: null };

/** What `GET /api/search` answers when a test gives no answer: three groups with nothing in them. */
export const EMPTY_SEARCH: SearchAnswer = {
  decisions: { total: 0, results: [] },
  workItems: { total: 0, results: [] },
  documents: { total: 0, results: [] },
};

/** The ids of the seeded answer's PRDs. */
export const SEEDED_PRD = { ui: 'prd-ui', core: 'prd-core', old: 'prd-old' };

const seededFeature = (f: Partial<Feature> & Pick<Feature, 'key' | 'name' | 'state' | 'stories'>): Feature => ({
  document: { id: `doc-${f.key}`, name: `vertair-source/prds/work-in-the-ui/features/${f.key}.md` },
  prd: SEEDED_PRD.ui,
  needsAttention: false,
  shippedIn: null,
  replaced: false,
  ...f,
});

/**
 * The seeded answer of `GET /api/features` (Features View REQ-08): a card for each row of REQ-09's table, in the table's
 * order (keys `row-1` to `row-10`), and beside them a replaced feature in each kind of group, a feature without a PRD, a
 * PRD whose table cannot be read and 9 stories without a feature. Marks: row 3 needs attention, rows 1, 2 and 6 shipped,
 * running here, not yet running here and with no word on it.
 */
export const SEEDED_FEATURES: Features = {
  projects: ['vertair-source', 'alpha'],
  project: 'vertair-source',
  prds: [
    { id: SEEDED_PRD.core, name: 'vertair-source/prds/core/PRD.md', title: 'Core Platform' },
    { id: SEEDED_PRD.ui, name: 'vertair-source/prds/work-in-the-ui/PRD.md', title: 'Work in the UI' },
    { id: SEEDED_PRD.old, name: 'vertair-source/prds/old/PRD.md', title: 'Old Plans' },
  ],
  features: [
    // REQ-09's table, row by row: the stories, the document's status, and whether there is a document.
    // 1. All stories done: Delivered.
    seededFeature({ key: 'row-1', name: 'All Stories Done', state: 'delivered', stories: { done: 5, total: 5 }, shippedIn: { version: 'v10.10.0', releaseId: 'rel-1', runsHere: true } }),
    // 2. The 1 story done: Delivered.
    seededFeature({ key: 'row-2', name: 'One Story Done', state: 'delivered', stories: { done: 1, total: 1 }, shippedIn: { version: 'v10.9.0', releaseId: 'rel-2', runsHere: false } }),
    // 3. Some stories started, not all done: In progress.
    seededFeature({ key: 'row-3', name: 'Features View', state: 'in-progress', stories: { done: 3, total: 5 }, needsAttention: true }),
    // 4. One story started, none done: In progress.
    seededFeature({ key: 'row-4', name: 'One Story Started', state: 'in-progress', stories: { done: 0, total: 1 } }),
    // 5. No story started: Planned.
    seededFeature({ key: 'row-5', name: 'Nothing Started', state: 'planned', stories: { done: 0, total: 5 } }),
    // 6. No stories, the document Delivered: Delivered.
    seededFeature({ key: 'row-6', name: 'Delivered Document', prd: SEEDED_PRD.core, state: 'delivered', stories: { done: 0, total: 0 }, shippedIn: { version: 'v10.8.0', releaseId: 'rel-3', runsHere: null } }),
    // 7. No stories, the document In Progress: In progress.
    seededFeature({ key: 'row-7', name: 'Document In Progress', prd: SEEDED_PRD.core, state: 'in-progress', stories: { done: 0, total: 0 } }),
    // 8. No stories, the document at another status: Planned.
    seededFeature({ key: 'row-8', name: 'Audited Document', prd: SEEDED_PRD.core, state: 'planned', stories: { done: 0, total: 0 } }),
    // 9. No stories and no status: in no group.
    seededFeature({ key: 'row-9', name: 'No Status', state: null, stories: { done: 0, total: 0 } }),
    // 10. A planned row of a capability table, without a document: Planned.
    seededFeature({ key: 'row-10', name: 'Planned Row', document: null, state: 'planned', stories: { done: 0, total: 0 } }),
    // Beside the table.
    seededFeature({ key: 'no-prd', name: 'Without A PRD', prd: null, state: 'planned', stories: { done: 0, total: 2 } }),
    seededFeature({ key: 'replaced-1', name: 'Replaced Plan', prd: SEEDED_PRD.old, state: 'in-progress', stories: { done: 1, total: 2 }, replaced: true }),
    seededFeature({ key: 'replaced-2', name: 'Replaced Without Status', prd: SEEDED_PRD.old, state: null, stories: { done: 0, total: 0 }, replaced: true }),
  ],
  unreadable: [{ prd: SEEDED_PRD.core, reason: 'it has no column "Specification"' }],
  storiesWithoutFeature: 9,
};

/**
 * The answer of `GET /api/features` for a seeded body: the body for no project or for its own, the same lists empty for its
 * other projects, and 404 for a name that is not in `projects`.
 */
export function featuresFor(body: Features): (project: string | undefined) => Features | undefined {
  return (project) => {
    if (project === undefined || project === body.project) return body;
    if (!body.projects.includes(project)) return undefined;
    return { ...body, project, prds: [], features: [], unreadable: [], storiesWithoutFeature: 0 };
  };
}

/** The single read of a listed feature: the feature, and what the single read adds, empty unless `patch` gives it. */
export function featureDetail(feature: Feature, patch: Partial<FeatureDetail> = {}): FeatureDetail {
  return { ...feature, stateReason: 'The stories say so.', causes: [], storyList: [], tokens: feature.document === null ? null : { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, unknownSteps: 0 }, replaces: [], replacedBy: [], briefs: [], ...patch };
}

/** The default answer of the single read: the seeded list's features by key, or by document id, which is Core's key for a document. */
const seededFeatureDetail = (key: string) => {
  const feature = SEEDED_FEATURES.features.find((f) => f.key === key || f.document?.id === key);
  return feature === undefined ? undefined : featureDetail(feature);
};

export interface Recorded {
  method: string;
  path: string;
  headers: Headers;
  body: string | Uint8Array | null;
}

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
type Override = (req: Recorded) => Answer | undefined | Promise<Answer | undefined>;

const enc = new TextEncoder();
const dec = new TextDecoder();

let etagSeq = 0;
const nextEtag = () => `"e${++etagSeq}"`;

/**
 * An example of `reshape` in a review (Reshape Features REQ-07), as Core gives it: a merge of two features into one, with a
 * requirement left out and an old specification without numbers. A test puts it into `details[id].prdReview.reshape`; no
 * review has one by default.
 */
export const RESHAPE_MERGE: ReshapeReview = {
  action: 'merge',
  features: [
    { key: '6a1f0c3e-2b4d-4e5f-8a9b-0c1d2e3f4a5b', name: 'Order history', document: { id: '6a1f0c3e-2b4d-4e5f-8a9b-0c1d2e3f4a5b', path: 'vertair-source/strategy/prds/orders/features/order-history.md' } },
    { key: 'row:order-export', name: 'Order export', document: null },
  ],
  unnumbered: [{ id: '7b2e1d4f-3c5e-4f6a-9b0c-1d2e3f4a5b6c', path: 'vertair-source/strategy/prds/orders/features/order-notes.md' }],
  leftOut: [
    {
      specification: 'vertair-source/strategy/prds/orders/features/order-history.md',
      requirement: 'REQ-03',
      reason: 'The export covers it.',
      passage: 'The history MUST offer a download of the shown orders.',
    },
  ],
  mayAccept: true,
  problem: null,
};

/** Core's ten minimum statuses, in Core's order: the default answer of `GET /api/projects/<project>/statuses`. */
const MINIMUM_STATUSES = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed'];

export function mockApi(options: MockOptions = {}) {
  const username = options.username ?? 'alice';
  const repos = options.repos ?? ['library'];
  const files = new Map<string, MockFile & { etag: string }>();
  for (const [ref, v] of Object.entries(options.files ?? {})) {
    const f = typeof v === 'string' ? { bytes: enc.encode(v) } : v;
    files.set(ref, { ref, etag: nextEtag(), ...f });
  }
  for (const a of options.artifacts ?? []) files.set(a.id, { ref: a.id, id: a.id, bytes: a.bytes, etag: nextEtag() });
  const requests: Recorded[] = [];
  const overrides: Override[] = [];
  /** The texts written by each PUT, in order. */
  const saves: { ref: string; text: string; ifMatch: string | null }[] = [];
  /** The same texts alone, for tests that read only what was written. */
  const texts: string[] = [];
  /** The documents that differ from main, by repository and then by path: the listing's list, and its count. */
  const pending: Record<string, Map<string, UnmergedDocument['change']>> = {};
  const pendingOf = (repo: string) => (pending[repo] ??= new Map());
  for (const [repo, n] of Object.entries(options.unmerged ?? {})) {
    if (options.unmergedDocuments?.[repo] !== undefined) continue;
    for (let i = 1; i <= n; i += 1) pendingOf(repo).set(`git/${repo}/unmerged-${i}.md`, 'changed');
  }
  for (const [repo, docs] of Object.entries(options.unmergedDocuments ?? {})) for (const d of docs) pendingOf(repo).set(d.path, d.change);
  const unmergedDocuments = (repo: string): UnmergedDocument[] =>
    [...(pending[repo] ?? new Map<string, UnmergedDocument['change']>()).entries()]
      .map(([path, change]) => ({ path, change }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const comments: Record<string, WorkItemComment[]> = {};
  let statusSets: { id: string; status: string }[] = [];
  /** Every body of a status write that names a fact, in order, with the document's id, whatever the answer. */
  const factSets: { id: string; body: { documentIdentifier?: string | null; targetVersion?: string | null } }[] = [];
  /** The ids of the items resumed by `POST /api/work-items/<id>/resume`, in order (Verdict Check and Rework REQ-10). */
  const resumes: string[] = [];
  /** The work items, copied so that a Resume changes this mock's items and never the test's own array. */
  const workItems: WorkItem[] = [...(options.workItems ?? [])];
  /** Each story's acceptance, copied so that a write changes this mock's answer and never the test's own. */
  const acceptances: Record<string, Acceptance> = { ...(options.acceptance ?? {}) };
  /** The bodies of the acceptance writes that Core answered 201, in order, with the item's id. */
  const acceptanceWrites: { id: string; body: AcceptanceWrite }[] = [];
  /** Each release, copied so that an act changes this mock's answer and never the test's own. */
  const releases: Record<string, Release> = { ...(options.releases ?? {}) };
  /** The release writes that Core accepted, in order: the act, the item's id (the new one, for a create) and the body. */
  const releaseWrites: { act: 'request' | 'cancel' | 'approve' | 'check' | 'create'; id: string; body: object }[] = [];
  /** Each review task's `prdReview` (New PRD REQ-05), copied so that a review changes this mock's answer and never the test's own. */
  const reviews: Record<string, PrdReview> = {};
  for (const [id, d] of Object.entries(options.details ?? {})) if (d.prdReview) reviews[id] = d.prdReview;
  /** Each approval's `approval` (Decision and Approval Types REQ-11), copied so that an answer changes this mock's read and never the test's own. */
  const approvals: Record<string, Approval> = {};
  for (const [id, d] of Object.entries(options.details ?? {})) if (d.approval) approvals[id] = d.approval;
  /** Every body sent to `POST /api/work-items/<id>/approval`, in order, with the id, whatever the answer. */
  const approvalRequests: { id: string; body: { action?: unknown; text?: unknown } }[] = [];
  /** The review writes that Core accepted and that wrote something, in order, with the comment a send-back left on the drafting task. */
  const reviewWrites: { id: string; body: { action: string; text?: string }; comment: string | null }[] = [];
  /** Every body sent to `POST /api/feature-requests`, in order, whatever the answer. */
  const reshapeRequests: ReshapeRequest[] = [];
  /** The requests that the default answer accepted, by id. */
  const reshapes = new Map<string, ReshapeRequest>();
  /** Every body sent to `POST /api/build-briefs/<id>/start`, in order, with its id, whatever the answer. */
  const buildStartRequests: { id: string; body: { features: string[] } }[] = [];
  /** The tasks that the default answer of a build's start made, by brief. */
  const buildStarts = new Map<string, string>();

  function tree(repo: string): TreeEntry[] {
    const root: TreeEntry[] = [];
    const prefix = `git/${repo}/`;
    for (const f of [...files.values()].filter((x) => x.ref.startsWith(prefix)).sort((a, b) => a.ref.localeCompare(b.ref))) {
      const parts = f.ref.slice(prefix.length).split('/');
      let level = root;
      for (const dir of parts.slice(0, -1)) {
        let d = level.find((e): e is Extract<TreeEntry, { type: 'directory' }> => e.type === 'directory' && e.name === dir);
        if (d === undefined) {
          d = { name: dir, type: 'directory', children: [] };
          level.push(d);
        }
        level = d.children;
      }
      level.push({
        name: parts[parts.length - 1],
        type: 'file',
        ref: f.ref,
        id: f.id ?? null,
        ...(f.status ? { documentType: f.status.documentType, status: f.status.status } : {}),
      });
    }
    return root;
  }

  function listing(): Listing {
    return {
      git: repos.map((repo) => {
        const docs = unmergedDocuments(repo);
        return { repo, tree: tree(repo), unmerged: docs.length, unmergedDocuments: docs };
      }),
      artifacts: (options.artifacts ?? []).map((a) => ({ id: a.id, originalFilename: a.originalFilename, source: 'upload' })),
    };
  }

  function byId(id: string) {
    return [...files.values()].find((f) => f.id === id);
  }

  async function answer(req: Recorded): Promise<Answer> {
    for (const o of overrides) {
      const a = await o(req);
      if (a !== undefined) return a;
    }
    const { method, path } = req;
    if (path === '/api/me') return { status: 200, body: { username, csrfToken: 'tok' } };
    if (path === '/api/documents' && method === 'GET') return { status: 200, body: listing() };
    if (path === '/api/documents/by-status' && method === 'GET') {
      const given = options.documentsByStatus;
      return { status: 200, body: given === undefined ? EMPTY_DOCUMENTS_BY_STATUS : typeof given === 'function' ? given() : given };
    }
    // No decision, unless a test installs `mockDecisions`.
    if (path.split('?')[0] === '/api/decisions' && method === 'GET') return { status: 200, body: [] };
    if (path.split('?')[0] === '/api/search' && method === 'GET') {
      const q = new URL(path, 'http://x').searchParams.get('q') ?? '';
      const given = options.search;
      return { status: 200, body: given === undefined ? EMPTY_SEARCH : typeof given === 'function' ? given(q) : given };
    }
    if (path.split('?')[0] === '/api/features' && method === 'GET') {
      const project = new URL(path, 'http://x').searchParams.get('project') ?? undefined;
      const body = (options.features ?? featuresFor(SEEDED_FEATURES))(project);
      return body === undefined ? { status: 404, body: { error: 'Unknown project.' } } : { status: 200, body };
    }
    if (path === '/api/prd-requests/projects' && method === 'GET') return { status: 200, body: options.prdRequestProjects ?? [] };
    if (path === '/api/feature-requests' && method === 'POST') {
      const body = JSON.parse(req.body as string) as ReshapeRequest;
      reshapeRequests.push(body);
      const given = options.reshape?.(body);
      if (given !== undefined) return given;
      const before = reshapes.get(body.id);
      const items = { stepItem: `step-${body.id}`, draftingTask: body.id };
      if (before === undefined) {
        reshapes.set(body.id, body);
        return { status: 201, body: items };
      }
      const same = (r: ReshapeRequest) => JSON.stringify([r.project, r.action, [...r.features].sort(), r.text]);
      return same(before) === same(body) ? { status: 200, body: items } : { status: 409, body: { error: 'ID_IN_USE', message: 'This id belongs to another request.' } };
    }
    const buildStart = /^\/api\/build-briefs\/([^/?]+)\/start$/.exec(path);
    if (buildStart && method === 'GET') {
      const given = options.buildStart?.(decodeURIComponent(buildStart[1]));
      if (given === undefined) return { status: 200, body: BUILD_START_NOT_APPROVED };
      return 'offered' in given ? { status: 200, body: given } : given;
    }
    if (buildStart && method === 'POST') {
      const id = decodeURIComponent(buildStart[1]);
      const body = JSON.parse(req.body as string) as { features: string[] };
      buildStartRequests.push({ id, body });
      const given = options.startBuild?.(id, body);
      if (given !== undefined) return given;
      const before = buildStarts.get(id);
      if (before !== undefined) return { status: 200, body: { task: before } };
      const task = `task-${id}`;
      buildStarts.set(id, task);
      return { status: 201, body: { task } };
    }
    const single = /^\/api\/features\/([^/?]+)$/.exec(path);
    if (single && method === 'GET') {
      const body = (options.feature ?? seededFeatureDetail)(decodeURIComponent(single[1]));
      return body === undefined ? { status: 404, body: { error: 'no such feature' } } : { status: 200, body };
    }
    // Resume clears the marker of a parked item, in place, so later reads give the item without it; any other item is refused with 409.
    const resume = /^\/api\/work-items\/([^/?]+)\/resume$/.exec(path);
    if (resume) {
      const id = decodeURIComponent(resume[1]);
      const index = workItems.findIndex((i) => i.id === id);
      if (index < 0) return { status: 404, body: { error: 'no such work item' } };
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const listed = workItems[index];
      if (!listed.parked) return { status: 409, body: { error: 'not-parked', message: 'The item is not parked.' } };
      resumes.push(id);
      const cleared: WorkItem = { ...listed, parked: null };
      workItems[index] = cleared;
      return { status: 200, body: cleared };
    }
    // A story's acceptance: the answer the test gave for the item, read only; anything else is 404, as Core answers for an item that is not a story.
    const acceptance = /^\/api\/work-items\/([^/?]+)\/acceptance$/.exec(path);
    // A write checks the story is in review and the read's review id is current, then stores the record, moves the story to `done`
    // or, with a rejected entry, to `in-progress`, and answers 201 with the record (REQ-03). A test scripts any other refusal with `on`.
    if (acceptance) {
      const id = decodeURIComponent(acceptance[1]);
      const found = acceptances[id];
      if (found === undefined) return { status: 404, body: { error: 'not-found', message: 'No such story.' } };
      if (method === 'GET') return { status: 200, body: found };
      if (method !== 'POST') return { status: 405, body: { error: 'GET or POST only.' } };
      const body = JSON.parse(String(req.body)) as AcceptanceWrite;
      if (found.status !== 'in-review' || body.reviewId !== found.reviewId)
        return { status: 409, body: { error: 'conflict', message: 'The story is no longer in review as you saw it.' } };
      acceptanceWrites.push({ id, body });
      const rejected = body.entries.some((e) => e.decision === 'rejected');
      const next = rejected ? 'in-progress' : 'done';
      const record: AcceptanceRecord = {
        id: `rec${acceptanceWrites.length}`,
        workItemId: id,
        projectId: workItems.find((i) => i.id === id)?.project ?? '',
        outcome: rejected ? 'rejected' : 'accepted',
        acceptedBy: username,
        recordedAt: '2026-12-26T10:00:00Z',
        deploymentId: body.deploymentId,
        revision: found.deployment?.revision ?? null,
        buildIdentifier: found.deployment?.build ?? null,
        betaUrl: found.deployment?.betaUrl ?? null,
        checkId: body.checkId,
        verdict: found.check?.verdict ?? null,
        verdictAt: body.verdictAt,
        reviewId: body.reviewId,
        entries: body.entries.map((e) => {
          const c = found.criteria.find((x) => x.criterion === e.criterion);
          return { position: c?.position ?? 0, criterion: e.criterion, decision: e.decision, note: e.note ?? null, acceptedRisk: e.acceptedRisk ?? null, verifierVerdict: c?.verdict ?? null };
        }),
      };
      acceptances[id] = { ...found, status: next, canAccept: false, reason: 'The story is not in review.', records: [record, ...found.records] };
      const index = workItems.findIndex((i) => i.id === id);
      if (index >= 0) workItems[index] = { ...workItems[index], status: next };
      return { status: 201, body: record };
    }
    // A release: the answer the test gave for the item. A request moves it from `proposed` to `in-progress`, a cancel to `cancelled`,
    // an approval to `done`, each only when the body's status is the stored one, and the listed item moves with it. The act `check`
    // names the check's status and moves the check to `ready`. The refusals are Core's; a test scripts any other with `on`.
    const release = /^\/api\/work-items\/([^/?]+)\/release(?:\/(request|cancel|approve|check))?$/.exec(path);
    if (release) {
      const id = decodeURIComponent(release[1]);
      const found = releases[id];
      if (found === undefined) return { status: 404, body: { error: 'no such release', message: 'There is no release with this id.' } };
      const act = release[2] as 'request' | 'cancel' | 'approve' | 'check' | undefined;
      if (act === undefined) return method === 'GET' ? { status: 200, body: found } : { status: 405, body: { error: 'GET only.' } };
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const refuse = (error: string, message: string) => ({ status: 409, body: { error, message } });
      const body = JSON.parse(String(req.body)) as ReleaseApprovalWrite;
      const keys = act === 'approve' ? ['candidateSha', 'checkId', 'entries', 'notes', 'status', 'verdictAt', 'version'] : ['status'];
      if (Object.keys(body).sort().join() !== keys.join()) return { status: 400, body: { error: 'invalid body', message: `The keys must be ${keys.join(', ')}.` } };
      if (act === 'check') {
        if (found.check !== null && body.status !== found.check.status)
          return refuse('STATUS_CHANGED', `The release's check is \`${found.check.status}\` and no longer \`${body.status}\`. Read the release again.`);
        if (found.check === null || !found.canCheck) return refuse('NO_CHECK', 'The release has no check that could run again.');
        releaseWrites.push({ act, id, body });
        const again: Release = {
          ...found,
          canApprove: false,
          canCheck: false,
          reason: "The release's check is running: it is `ready`. Wait for its verdict.",
          check: { ...found.check, status: 'ready', verdict: null, verdictAt: null },
          criteria: found.criteria.map((c) => ({ ...c, verdict: null, proof: null, needs: null, readings: null })),
        };
        releases[id] = again;
        return { status: 200, body: again };
      }
      if (body.status !== found.status) return refuse('STATUS_CHANGED', `The release is \`${found.status}\` and no longer \`${body.status}\`. Read it again.`);
      if (act === 'request' && !found.canRequest)
        return refuse('NOT_PROPOSED', `The release is \`${found.status}\`, and only a release at \`proposed\` can be requested.`);
      if (act === 'cancel' && !found.canCancel) return refuse('ALREADY_CANCELLED', 'The release is already cancelled.');
      if (act === 'approve') {
        if (found.status !== 'in-review') return refuse('NOT_IN_REVIEW', `The release is \`${found.status}\`, and only a release at \`in-review\` can be approved.`);
        if (body.candidateSha !== found.candidateSha) return refuse('CANDIDATE_CHANGED', 'The candidate is not the one that was shown. Read the release again.');
        if (body.entries.map((e) => e.criterion).sort().join('\n') !== found.criteria.map((c) => c.criterion).sort().join('\n'))
          return refuse('CRITERIA_MISMATCH', 'The entries do not match the criteria.');
        if (body.checkId !== (found.check?.id ?? null) || body.verdictAt !== (found.check?.verdictAt ?? null))
          return refuse('CHECK_CHANGED', "The release's check or its verdict changed after it was shown. Read the release again.");
        if (!found.canApprove) return refuse('VERDICT_REFUSED', found.reason ?? '');
        const failed = found.criteria.filter((c) => c.verdict === 'fail').map((c) => c.criterion);
        const lacking = body.entries.filter((e) => (failed.length === 0 || failed.includes(e.criterion)) && !e.acceptedRisk?.trim());
        if (found.check !== null && found.check.verdict !== null && found.check.verdict !== 'pass' && lacking.length > 0)
          return refuse('VERDICT_REFUSED', `The release's check did not pass. These criteria need an accepted risk: ${lacking.map((e) => `"${e.criterion}"`).join('; ')}`);
      }
      const next = act === 'request' ? 'in-progress' : act === 'approve' ? 'done' : 'cancelled';
      releaseWrites.push({ act, id, body });
      const changed: Release = {
        ...found,
        status: next,
        canRequest: false,
        canCancel: act !== 'cancel' && found.recorded,
        canApprove: false,
        canCheck: false,
        reason: `The release is \`${next}\`, and only a release at \`in-review\` can be approved.`,
        ...(act === 'approve' ? { version: body.version, notes: body.notes } : {}),
      };
      releases[id] = changed;
      const index = workItems.findIndex((i) => i.id === id);
      if (index >= 0) workItems[index] = { ...workItems[index], status: next };
      return { status: 200, body: changed };
    }
    if (path === '/api/releases' && method === 'POST') {
      const body = JSON.parse(String(req.body)) as { project: string; name: string };
      const id = `rel${releaseWrites.length + 1}`;
      const made: Release = {
        id,
        project: body.project,
        name: body.name,
        status: 'proposed',
        recorded: true,
        canRequest: true,
        canCancel: true,
        canApprove: false,
        canCheck: false,
        reason: 'The release is `proposed`, and only a release at `in-review` can be approved.',
        notes: null,
        candidateSha: null,
        buildIdentifier: null,
        previewUrl: null,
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
      };
      releaseWrites.push({ act: 'create', id, body });
      releases[id] = made;
      workItems.push({ id, project: body.project, type: 'release', display_name: body.name, status: 'proposed', assignee_user: null, assignee_agent_id: null, priority: 0, parked: null });
      return { status: 201, body: made };
    }
    // A review (New PRD REQ-06), with Core's refusals in the order of its table. A finish moves the review task to `done`; a
    // send-back leaves a comment on the drafting task, moves it to `ready`, then moves the review task to `done`.
    const review = /^\/api\/work-items\/([^/?]+)\/review$/.exec(path);
    if (review) {
      const id = decodeURIComponent(review[1]);
      const index = workItems.findIndex((i) => i.id === id);
      const found = reviews[id];
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      let body: { action?: unknown; text?: unknown };
      try {
        body = JSON.parse(String(req.body)) as typeof body;
      } catch {
        return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Send a JSON object.' } };
      }
      const sendBack = body.action === 'send-back';
      const accept = body.action === 'accept';
      if ((body.action !== 'finish' && !sendBack && !accept) || (sendBack && (typeof body.text !== 'string' || body.text.trim() === '')))
        return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Send {"action": "finish"}, or {"action": "send-back"} with a text that is not blank.' } };
      if (index < 0 || found === undefined) return { status: 404, body: { error: 'NOT_A_REVIEW_TASK', message: 'There is no PRD review task with this id.' } };
      // Reshape Features REQ-07: only the review of a feature draft can be accepted.
      if (accept && (found.reshape === undefined || found.reshape === null))
        return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Only the review of a feature draft can be accepted.' } };
      const listed = workItems[index];
      if (listed.assignee_user !== username) return { status: 403, body: { error: 'NOT_THE_ASSIGNEE', message: `Only ${listed.assignee_user ?? 'its assignee'} can review this draft.` } };
      const detail = () => ({ ...DETAIL_DEFAULTS, ...options.details?.[id], ...workItems[index], comments: comments[id] ?? [], prdReview: reviews[id] }) as WorkItemDetail;
      if (accept && found.reshape) {
        if (['done', 'cancelled', 'failed'].includes(listed.status)) return { status: 409, body: { error: 'REVIEW_CLOSED', message: 'This review is closed, so the draft can no longer be accepted.' } };
        if (!found.reshape.mayAccept)
          return { status: 409, body: { error: 'DRAFT_REFUSED', message: found.reshape.problem ?? 'The draft cannot be accepted.' } };
        reviews[id] = { ...found, mayAct: false, reshape: { ...found.reshape, mayAccept: false } };
        workItems[index] = { ...listed, status: 'done' };
        reviewWrites.push({ id, body: { action: 'accept' }, comment: null });
        return { status: 200, body: detail() };
      }
      if (['done', 'cancelled', 'failed'].includes(listed.status)) {
        if (!sendBack) return { status: 200, body: detail() };
        return { status: 409, body: { error: 'REVIEW_CLOSED', message: 'This review is already closed.' } };
      }
      if (!['done', 'needs-clarification', 'failed', 'cancelled'].includes(found.draftingTask.status))
        return { status: 409, body: { error: 'DRAFT_RUNNING', message: 'The agent is still working on the draft.' } };
      let comment: string | null = null;
      let next = found;
      if (sendBack) {
        comment = [`Sent back by ${username}.`, ...found.documents.map((d) => `${d.path} (${d.id})`), String(body.text)].join('\n');
        next = { ...found, draftingTask: { ...found.draftingTask, status: 'ready' }, lastComment: { author: username, body: comment, createdAt: '2026-12-26T10:00:00Z' } };
      }
      reviews[id] = { ...next, mayAct: false };
      workItems[index] = { ...listed, status: 'done' };
      reviewWrites.push({ id, body: body as { action: string; text?: string }, comment });
      return { status: 200, body: detail() };
    }
    // An approval's answer (Decision and Approval Types REQ-08), with Core's refusals in the order of its table. Approve moves the
    // item to `done`, Send back to `cancelled`; the answer is the item's single read.
    const approval = /^\/api\/work-items\/([^/?]+)\/approval$/.exec(path);
    if (approval) {
      const id = decodeURIComponent(approval[1]);
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      let body: { action?: unknown; text?: unknown };
      try {
        body = JSON.parse(String(req.body)) as typeof body;
      } catch {
        return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Send a JSON object.' } };
      }
      approvalRequests.push({ id, body });
      const given = options.approvalAnswer?.(id, body);
      if (given !== undefined) return given;
      const sendBack = body.action === 'send-back';
      if (body.action !== 'approve' && !sendBack) return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Send {"action": "approve"} or {"action": "send-back"} with a text.' } };
      if (sendBack && (typeof body.text !== 'string' || body.text.trim() === '')) return { status: 400, body: { error: 'INVALID_REQUEST', message: 'Write what is wrong.' } };
      const index = workItems.findIndex((i) => i.id === id);
      const found = approvals[id];
      if (index < 0 || found === undefined) return { status: 404, body: { error: 'NOT_AN_APPROVAL', message: 'There is no approval with this id.' } };
      const listed = workItems[index];
      if (listed.assignee_user !== username) return { status: 403, body: { error: 'NOT_THE_ASSIGNEE', message: 'Only the person this approval is assigned to can answer it.' } };
      if (found.state !== 'open' && found.state !== 'changed') return { status: 409, body: { error: 'APPROVAL_CLOSED', message: 'This approval is closed. Nothing was changed.' } };
      if (!sendBack && found.state === 'changed')
        return {
          status: 409,
          body: { error: 'DOCUMENT_CHANGED', message: 'The document has changed since this approval was requested, so it cannot be approved. Send it back, and ask for a new approval.' },
        };
      const answeredAt = '2026-12-31T10:00:00Z';
      approvals[id] = sendBack
        ? { ...found, state: 'sent-back', mayApprove: false, maySendBack: false, answeredBy: username, answeredAt, sentence: String(body.text) }
        : { ...found, state: 'approved', mayApprove: false, maySendBack: false, answeredBy: username, answeredAt, sentence: null };
      workItems[index] = { ...listed, status: sendBack ? 'cancelled' : 'done' };
      const detail = { ...DETAIL_DEFAULTS, ...options.details?.[id], ...workItems[index], comments: comments[id] ?? [], prdReview: null, approval: approvals[id] } as WorkItemDetail;
      return { status: 200, body: detail };
    }
    const one = /^\/api\/work-items\/([^/?]+)(\/comments)?$/.exec(path);
    if (one) {
      const id = decodeURIComponent(one[1]);
      const listed = workItems.find((i) => i.id === id);
      if (listed === undefined) return { status: 404, body: { error: 'no such work item' } };
      const extra = (comments[id] ??= [...(options.details?.[id]?.comments ?? [])]);
      if (one[2] === undefined) {
        const d = options.details?.[id] ?? {};
        const detail: WorkItemDetail = { ...DETAIL_DEFAULTS, ...d, ...listed, comments: extra, prdReview: reviews[id] ?? null, approval: approvals[id] ?? null } as WorkItemDetail;
        return { status: 200, body: detail };
      }
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const text = (JSON.parse(String(req.body)) as { body: string }).body;
      const comment: WorkItemComment = {
        id: `c${extra.length + 1}`,
        work_item_id: id,
        author: username,
        body: text,
        reference_file: null,
        reference_function: null,
        source_message_id: null,
        relayed_by: null,
        created_at: '2026-12-24T10:00:00Z',
      };
      extra.push(comment);
      return { status: 201, body: comment };
    }
    // A project's statuses: the ten minimum statuses and no own status. A test that needs own statuses answers through `on`
    // (mockWorkflow does), which comes first.
    if (/^\/api\/projects\/[^/]+\/statuses$/.test(path) && method === 'GET') return { status: 200, body: { minimum: [...MINIMUM_STATUSES], custom: [] } };
    if (path.split('?')[0] === '/api/work-items') {
      const q = new URL(path, 'http://x').searchParams;
      let items = workItems;
      if (q.get('project')) items = items.filter((i) => i.project === q.get('project'));
      if (q.get('type')) items = items.filter((i) => i.type === q.get('type'));
      if (q.get('assignee') === 'me') items = items.filter((i) => i.assignee_user === username);
      return { status: 200, body: items };
    }
    const status = /^\/api\/documents\/([^/]+)\/status$/.exec(path);
    if (status) {
      const f = byId(decodeURIComponent(status[1]));
      if (f?.status === undefined) return { status: 404, body: { error: 'no such document' } };
      if (method === 'POST') {
        const body = JSON.parse(String(req.body)) as FactsBody;
        const facts = (['documentIdentifier', 'targetVersion'] as const).filter((k) => k in body);
        if (facts.length > 0) {
          factSets.push({ id: f.id!, body: Object.fromEntries(facts.map((k) => [k, body[k] ?? null])) });
          const refusal = options.factsRefusal?.(f.id!, body);
          if (refusal !== undefined) return { status: refusal.status, body: { error: refusal.error, message: refusal.message } };
          let history = f.status.factHistory ?? [];
          const changed = { ...f.status };
          for (const k of facts) {
            const previousValue = f.status[k] ?? null;
            const newValue = body[k] ?? null;
            changed[k] = newValue;
            if (previousValue !== newValue) history = [...history, { fact: k, previousValue, newValue, actor: username, changedAt: '2026-12-22T10:00:00Z' }];
          }
          f.status = { ...changed, factHistory: history };
        }
        if (body.status !== undefined) {
          const next = body.status;
          statusSets = [...statusSets, { id: f.id!, status: next }];
          f.status = {
            ...f.status,
            status: next,
            statusHistory: [...f.status.statusHistory, { previousStatus: f.status.status, newStatus: next, actor: username, changedAt: '2026-12-22T10:00:00Z' }],
          };
        }
      }
      return { status: 200, body: f.status };
    }
    if (path === '/api/merge' && method === 'POST') {
      const { repo } = JSON.parse(String(req.body)) as { repo: string };
      const had = pending[repo]?.size ?? 0;
      pending[repo]?.clear();
      return { status: 200, body: { result: had > 0 ? 'merged' : 'nothing to merge', commit: 'abc123' } };
    }
    const doc = /^\/api\/documents\/(.+)$/.exec(path);
    if (doc) {
      const ref = doc[1].split('/').map(decodeURIComponent).join('/');
      const f = files.get(ref);
      if (f === undefined) return { status: 404, body: { error: 'no such document' } };
      if (method === 'GET') return { status: 200, body: f.bytes, headers: { ETag: f.etag } };
      if (method === 'PUT') {
        const ifMatch = req.headers.get('If-Match');
        if (ifMatch !== f.etag) return { status: 409, body: { error: 'the document changed since it was read', etag: f.etag } };
        const text = dec.decode(req.body as Uint8Array);
        saves.push({ ref, text, ifMatch });
        texts.push(text);
        f.bytes = enc.encode(text);
        f.etag = nextEtag();
        // A saved file that main does not know yet stays "added"; any other is "changed".
        if (ref.startsWith('git/')) {
          const docs = pendingOf(ref.split('/')[1]);
          if (docs.get(ref) !== 'added') docs.set(ref, 'changed');
        }
        return { status: 200, body: { etag: f.etag }, headers: { ETag: f.etag } };
      }
    }
    return { status: 404, body: { error: `mock: no route for ${method} ${path}` } };
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const raw = init.body;
    // jsdom and Node each have their own typed-array classes, so bytes are recognised by shape, not by class.
    const body = raw == null ? null : typeof raw === 'string' ? raw : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw as ArrayBuffer);
    const req: Recorded = { method: (init.method ?? 'GET').toUpperCase(), path, headers: new Headers(init.headers), body };
    requests.push(req);
    const a = await answer(req);
    const payload = ArrayBuffer.isView(a.body) ? Uint8Array.from(a.body as Uint8Array) : JSON.stringify(a.body ?? {});
    return new Response(payload as BodyInit, { status: a.status, headers: a.headers });
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    username,
    requests,
    saves,
    texts,
    files,
    get statusSets() {
      return statusSets;
    },
    factSets,
    /** How many documents of each repository differ from main, as the listing counts them. */
    get unmerged(): Record<string, number> {
      return Object.fromEntries(Object.entries(pending).map(([repo, docs]) => [repo, docs.size]));
    },
    resumes,
    acceptanceWrites,
    releaseWrites,
    reviewWrites,
    reshapeRequests,
    buildStartRequests,
    /** Replaces a review task's `prdReview`, as Core's would change behind the page: the next read gives it. */
    setReview(id: string, r: PrdReview) {
      reviews[id] = r;
    },
    approvalRequests,
    /** Replaces an approval's `approval`, as Core's would change behind the page: the next read gives it. */
    setApproval(id: string, a: Approval) {
      approvals[id] = a;
    },
    /** Replaces a release, as Core's would change behind the page: the next read gives it. */
    setRelease(id: string, r: Release) {
      releases[id] = r;
    },
    /** Replaces a story's acceptance, as Core's would change behind the page: the next read gives it. */
    setAcceptance(id: string, a: Acceptance) {
      acceptances[id] = a;
    },
    /** Answers matching calls with `fn`'s answer before the default handling; return undefined to pass. */
    on(fn: Override) {
      overrides.push(fn);
    },
    /** Changes a file as another writer would: new bytes, a new ETag. */
    changeBehind(ref: string, text: string) {
      const f = files.get(ref)!;
      f.bytes = enc.encode(text);
      f.etag = nextEtag();
    },
    /** The last text written to `ref`. */
    lastSave(ref?: string) {
      const list = ref === undefined ? saves : saves.filter((s) => s.ref === ref);
      return list[list.length - 1]?.text;
    },
  };
}

export type MockApi = ReturnType<typeof mockApi>;

/** Renders the whole page at `hash`. */
export function renderApp(hash = '#/overview') {
  window.location.hash = hash;
  const user = userEvent.setup();
  render(createElement(App));
  return user;
}

/**
 * Opens `text` as `git/library/docs/a.md` in the document view, through the page as a person does: the tree,
 * then the file. Resolves once the editor shows it.
 */
export async function openDocument(text: string, options: MockOptions = {}) {
  const ref = 'git/library/docs/a.md';
  const api = mockApi({ ...options, files: { [ref]: text, ...(options.files ?? {}) } });
  const user = renderApp(`#/documents?ref=${encodeURIComponent(ref)}`);
  await screen.findByTestId('editor');
  /** Saves with the Save button; resolves the text written. */
  const save = async () => {
    const before = api.saves.length;
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await vi.waitFor(() => {
      if (api.saves.length === before) throw new Error('not saved yet');
    });
    return api.lastSave(ref)!;
  };
  return { user, api, ref, save };
}

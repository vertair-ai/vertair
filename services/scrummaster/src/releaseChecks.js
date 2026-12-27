'use strict';

// Release Candidate Verdict REQ-02, REQ-06 and REQ-07: the check of a
// release's candidate.
//
// Core publishes `work_item.release_candidate_recorded` when the candidate's
// preview is up, and gives the check's id with the release. This module creates
// that one check, says on the release when there is none or when it ended
// without a verdict, and cancels it with its release. A verdict is only read:
// Core shows it on the release, and nothing here repairs a candidate.
//
// NO RECORD IS KEPT, as in verifications.js, which ends each check and calls
// this module there. Core's items say which steps are done.
//
// verifications.js is required where it is used, because it reaches this
// module.

const canonicalWorkItems = require('./canonicalWorkItems');
const { oneLine } = require('./prompt');
const { isExternal } = require('./rework');

const readFull = id => canonicalWorkItems.getWorkItem(String(id), { full: true });

// The release's detail when its candidate can get a check, or null. Core
// records no release whose status an external tracker holds.
async function checkableDetail(release) {
  const { statusOf } = require('./verifications');
  if (!release || release.type !== 'release' || statusOf(release) !== 'in-review') return null;
  const detail = release.releaseDetail;
  if (!detail || !detail.recorded || !detail.candidate_sha || await isExternal(release.project)) return null;
  return detail;
}

function comment(release, sourceMessageId, text) {
  const { ACTOR } = require('./verifications');
  return canonicalWorkItems.publishCommand(release.project, {
    command: 'appendComment', actor: ACTOR, workItemId: String(release.id), author: 'system',
    body: `[system] ${text}\nTicket: ${release.id}`, sourceMessageId,
  }, { dedupeKey: `${sourceMessageId}:comment` });
}

// ---------------------------------------------------------------------------
// REQ-02: the candidate gets its check
// ---------------------------------------------------------------------------

// On the event. An error raises, so that the event is delivered again and the
// check is completed from the first step that Core does not show.
function startCheck(project, { id, candidateSha }) {
  const { inTurn } = require('./verifications');
  return inTurn(project, async () => {
    const release = await readFull(id);
    const detail = await checkableDetail(release);
    if (!detail || detail.candidate_sha !== candidateSha) return;
    if (!detail.checkId) {
      // Core gives no id when the recorded contents are another candidate's.
      const why = (detail.criteria || []).length
        ? 'its recorded contents belong to another commit. Cancel the release and request a new one.'
        : 'the release has no acceptance criteria. There was nothing to check.';
      await comment(release, `release-check:${release.id}:${candidateSha}:no-criteria`,
        `The candidate ${candidateSha} gets no release check, because ${why}`);
      return;
    }
    await ensureCheck(release, detail);
  });
}

// REQ-06: the same for a release whose event was lost. verifications.js calls
// it in its check of the project, for each release at `in-review`. Resolves to
// the id of the check while it is not yet `ready`, or to null.
async function createMissing(releaseId) {
  const release = await readFull(releaseId);
  const detail = await checkableDetail(release);
  return detail && detail.checkId && await ensureCheck(release, detail) ? String(detail.checkId) : null;
}

// Create, link, ready, from the first step that Core does not show. Resolves
// to false when Core shows that all are done.
async function ensureCheck(release, { checkId, candidate_sha: commit, criteria }) {
  const { QUALITY_ENGINEER_ID, statusOf, canVerify, publishStep, CREATION_STEP } = require('./verifications');
  const existing = await readFull(checkId);
  if (existing && statusOf(existing) !== 'proposed') return false;
  if (!await canVerify(release.project)) {
    await comment(release, `release-check:${checkId}:not-enabled`,
      `The candidate ${commit} has no release check, because the Quality Engineer is not enabled in this project. ScrumMaster creates the check by itself after a person enables the Quality Engineer.`);
    return true;
  }

  const item = { id: String(checkId), project: release.project };
  if (!existing) {
    await publishStep(item, 'create', {
      command: 'create',
      input: {
        id: item.id, project: release.project, type: 'story', status: 'proposed',
        displayName: `Verify release: ${release.id}`,
        description: [`Commit: ${commit}`, '', `Release: ${oneLine(release.display_name)}`].join('\n'),
        assigneeAgentId: QUALITY_ENGINEER_ID,
        storyDetail: {
          acceptanceCriteria: criteria.map(criterion => `- ${criterion}`).join('\n'),
          behavior: 'The stories of the release work together in the one build of its candidate. Every acceptance criterion below holds there.',
          constraints: 'Judge the release\'s candidate, and change nothing in the repository.',
          edgeCases: 'None beyond the acceptance criteria.',
          outOfScope: 'Everything that the acceptance criteria do not name.',
        },
      },
    }, CREATION_STEP);
  }
  const isLinked = existing && (existing.links || []).some(link => link.link_type === 'verifies' && String(link.to_work_item_id) === String(release.id));
  if (!isLinked) {
    await publishStep(item, 'link', { command: 'createLink', fromWorkItemId: item.id, toWorkItemId: String(release.id), linkType: 'verifies' }, CREATION_STEP);
  }
  await publishStep(item, 'ready', { command: 'transitionStatus', workItemId: item.id, status: 'ready', expectedStatus: 'proposed' }, CREATION_STEP);
  console.log(`[releaseChecks] ${release.project}: ${item.id} checks the candidate ${commit} of release ${release.id}`);
  return true;
}

// ---------------------------------------------------------------------------
// REQ-07: the release is cancelled
// ---------------------------------------------------------------------------

// On the release's `abandoned` event. An error is logged and never holds back
// the teardown of the preview, because the next check of the project cancels
// the release check too.
async function cancelCheck(project, releaseId) {
  const { inTurn, isOpen } = require('./verifications');
  try {
    await inTurn(project, async () => {
      const release = await readFull(releaseId);
      const checkId = release && release.releaseDetail && release.releaseDetail.checkId;
      const check = checkId && await readFull(checkId);
      if (check && isOpen(check)) await cancelWithRelease(check, release);
    });
  } catch (err) {
    console.error(`[releaseChecks] ${project}: the check of release ${releaseId} was not cancelled (${err.message}) — the next check tries again`);
  }
}

// Resolves to whether the release is `cancelled`, and its open check with it.
async function cancelWithRelease(check, release) {
  const { statusOf, moveWithComment } = require('./verifications');
  if (!release || statusOf(release) !== 'cancelled') return false;
  await moveWithComment(check, 'cancelled', `This check is not needed any more: its release ${release.id} is \`cancelled\`.`);
  return true;
}

// ---------------------------------------------------------------------------
// REQ-06: a check that ended without a verdict
// ---------------------------------------------------------------------------

// Called for as long as the check is `failed`. The key holds the time that the
// run ended, so each run that ends this way has its own comment.
async function reportWithoutVerdict(check, { releaseId }) {
  const { ACTOR, statusOf, statusRows } = require('./verifications');
  const release = await readFull(releaseId);
  if (!release || statusOf(release) !== 'in-review') return;
  const ended = statusRows(check).at(-1);
  await comment(release, `release-check:${check.id}:${new Date(ended.occurred_at).toISOString()}:no-verdict`,
    `The release check ${check.id} ended without a verdict: ${ended.actor === ACTOR
      ? 'it had neither a verdict nor a failure for 60 minutes'
      : 'its turn failed, and the comments on the check say why'}. ScrumMaster makes no second try. A person can run the check again, or approve the release without a verdict.`);
}

module.exports = { startCheck, createMissing, cancelCheck, cancelWithRelease, reportWithoutVerdict };

/**
 * PrairieLearn owns each review's decision, editor job, and result in `course_agent_reviews`; the
 * agent service owns what was asked and delivering the result to the agent. A result is recorded
 * before it is sent, so a failed send is retried by the sweeper or by Resume, never lost.
 *
 * A review asks to save file changes (`changes`), for access to course datasets (`data_access`), or
 * to run an action (`action`). Only file changes have a job: an approval of data access lets the
 * agent read those datasets, and an approved action runs in the transaction that records it.
 *
 * Local editing writes the approved files and syncs from disk. Git editing writes,
 * commits, and pushes the approved files, then syncs from disk. Both use the editor's job.
 */
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import {
  type ActionResult,
  type AutoApproveResponse,
  type RequestChangesResult,
  type Review,
  type ReviewKind,
  type ReviewResult,
  ReviewResultSchema,
  type ReviewSnapshot,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import { runInTransactionAsync } from '@prairielearn/postgres';
import { run } from '@prairielearn/run';
import * as Sentry from '@prairielearn/sentry';

import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type {
  Course,
  CourseAgentConversation,
  CourseAgentReview,
  User,
} from '../../../lib/db-types.js';
import { FileDeleteEditor, FileUploadEditor, MultiEditor } from '../../../lib/editors.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { type ServerJobExecutor, getJobSequence } from '../../../lib/server-jobs.js';
import type { JobSequenceWithTokens } from '../../../lib/server-jobs.types.js';
import { selectCourseById } from '../../../models/course.js';
import { selectUserById, selectUserIsAdministrator } from '../../../models/user.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import {
  expireUndeliveredCourseAgentReviews,
  insertCourseAgentReview,
  selectOptionalCourseAgentReview,
  selectUndeliveredCourseAgentReviews,
  updateCourseAgentReviewDelivered,
  updateCourseAgentReviewResult,
  updateCourseAgentReviewStuckReported,
} from '../../models/course-agent-review.js';
import { COURSE_DATA_DATASETS, isCourseDataset } from '../../routers/courseAgentData/datasets.js';

import { courseAgentEnabled } from './access.js';
import { CourseActionError, buildCourseActionContext } from './actions/action.js';
import { selectCourseAction } from './actions/index.js';
import {
  deliverCourseAgentReviewResult,
  getCourseAgentReview,
  resumeCourseAgentConversation,
} from './client.js';
import { ReviewConflictSchema, checkReviewConflicts } from './review-conflicts.js';
import { type ReviewDiffFile, createReviewDiff } from './review-diff.js';

const jobDescriptions = {
  local: 'Save and sync reviewed local course edits',
  github: 'Publish and sync reviewed course edits',
};

const MAX_DIAGNOSTICS_LENGTH = 16_000;

const DENIED: RequestChangesResult = {
  kind: 'changes',
  decision: 'denied',
  publication: { status: 'not_attempted' },
  sync: { status: 'not_attempted' },
};

/** An approval whose save was lost before it recorded how far it got. */
const UNKNOWN: RequestChangesResult = {
  kind: 'changes',
  decision: 'approved',
  publication: { status: 'unknown' },
  sync: { status: 'unknown' },
};

// A Worker restart or deploy delays delivery briefly; only a result that stays stuck is a fault.
const STUCK_DELIVERY_MS = 60 * 60 * 1000;
// A result still undelivered after this long will not succeed by retrying; Resume can still send it.
const DELIVERY_CUTOFF = '7 days';

function verifyReviewBinding(
  course: Pick<Course, 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
) {
  if (snapshot.type === 'local') {
    if (!config.devMode || config.fileEditorUseGit) {
      throw new HttpStatusError(
        409,
        'Local course requests require local file editing. Start a new conversation.',
      );
    }
    return;
  }
  if (!config.fileEditorUseGit) {
    throw new HttpStatusError(409, 'Git editing was disabled. Start a new conversation.');
  }
  const repository = parseGithubRepository(course.repository ?? '');
  if (
    !repository ||
    `${repository.owner}/${repository.repo}` !== snapshot.repository ||
    course.branch !== snapshot.branch
  ) {
    throw new HttpStatusError(409, 'The course repository or branch changed. Start a new review.');
  }
}

/**
 * A pending file review shows its diff, generated from immutable local Git objects and saved
 * bytes, and a decided one its result. A data access review names its datasets. A row recorded
 * before reviews had kinds is unavailable.
 */
export async function getReview(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  conversation: CourseAgentConversation,
  reviewId: string,
) {
  const decided = await selectOptionalCourseAgentReview({
    course_agent_conversation_id: conversation.id,
    agent_review_id: reviewId,
  });
  if (decided) {
    const result = ReviewResultSchema.nullable().safeParse(decided.result).data;
    if (decided.kind === 'data_access' && result?.kind === 'data_access') {
      return {
        kind: 'data_access' as const,
        status: 'decided' as const,
        datasets: result.datasets,
        result,
      };
    }
    if (decided.kind === 'action' && result?.kind === 'action') {
      return {
        kind: 'action' as const,
        status: 'decided' as const,
        sentence: describeAction(result),
        input: result.input,
        result,
      };
    }
    // A file review's result is recorded once its save job finishes.
    if (decided.kind === 'changes' && (result === null || result?.kind === 'changes')) {
      return { kind: 'changes' as const, status: 'decided' as const, result };
    }
    return { status: 'unavailable' as const };
  }
  const review = await getCourseAgentReview(conversation.agent_conversation_id, reviewId);
  if (!review) return { status: 'unavailable' as const };
  if (review.kind === 'data_access') {
    return { kind: review.kind, status: 'pending' as const, datasets: review.datasets };
  }
  if (review.kind === 'action') {
    return {
      kind: review.kind,
      status: 'pending' as const,
      sentence: describeAction(review),
      input: review.input,
    };
  }
  let diff: { files: ReviewDiffFile[] | null; error: string | null };
  try {
    verifyReviewBinding(course, review.snapshot);
    diff = { files: await createReviewDiff(course, review.snapshot), error: null };
  } catch (error) {
    // A broken diff must not hide the pending review or prevent its owner from denying it.
    if (!(error instanceof HttpStatusError)) {
      logger.error('Course agent review diff failed', error);
      Sentry.captureException(error);
    }
    diff = {
      files: null,
      error: error instanceof Error ? error.message : 'Could not load the reviewed changes.',
    };
  }
  return { kind: review.kind, status: 'pending' as const, diff };
}

/** The card's sentence for an action request, or its name if the request no longer reads. */
function describeAction({ action, input }: Pick<ActionResult, 'action' | 'input'>) {
  try {
    return selectCourseAction(action).describe(input);
  } catch {
    return action;
  }
}

/** Repeated decisions must agree with the first; the unique review row makes the first win. */
function matchDecision(
  review: CourseAgentReview,
  decision: 'approved' | 'denied',
  viaMessage = false,
) {
  // The browser sends the message only after this succeeds, and only a denial via message
  // leaves the agent waiting for it; after any other decision the agent is busy continuing.
  if (viaMessage && !ReviewResultSchema.nullable().safeParse(review.result).data?.viaMessage) {
    throw new HttpStatusError(
      409,
      `This request was already ${review.decision}, so your message was not sent. Send it again once the course agent continues.`,
    );
  }
  if (review.decision !== decision) {
    throw new HttpStatusError(409, 'This review already has a different decision.');
  }
  return { decision };
}

/**
 * The agent refuses the browser's message until it has the denial, so a delivery that failed
 * fails the request, and a retry delivers again.
 */
async function deliverDenialByMessage(
  conversation: CourseAgentConversation,
  row: CourseAgentReview,
) {
  if (row.result_delivered_at !== null) return;
  if (!(await deliverResult(conversation, row, ReviewResultSchema.parse(row.result)))) {
    throw new HttpStatusError(
      503,
      'The request was denied, but the course agent could not be reached, so your message was not sent. Try again.',
    );
  }
}

export async function postReviewDecision({
  course: courseContext,
  conversation,
  user,
  authzData,
  reviewId,
  decision,
  viaMessage = false,
}: {
  course: Pick<Course, 'id'>;
  conversation: CourseAgentConversation;
  user: User;
  authzData: { has_course_permission_edit: boolean; authn_user: Pick<User, 'id'> };
  reviewId: string;
  decision: 'approved' | 'denied';
  /** The browser sends a chat message once this denial is recorded, which delivers it. */
  viaMessage?: boolean;
}) {
  const key = { course_agent_conversation_id: conversation.id, agent_review_id: reviewId };
  const existing = await selectOptionalCourseAgentReview(key);
  if (existing) {
    matchDecision(existing, decision, viaMessage);
    if (viaMessage) await deliverDenialByMessage(conversation, existing);
    return { decision };
  }
  const review = await getCourseAgentReview(conversation.agent_conversation_id, reviewId);
  if (!review) throw new HttpStatusError(409, 'This review is no longer pending.');
  if (review.kind === 'action' && decision === 'approved') {
    return await runApprovedAction({ conversation, user, review, key });
  }
  // A denial, and either decision on data access, has its result at once: there is nothing to save.
  if (review.kind !== 'changes' || decision === 'denied') {
    const result: ReviewResult = {
      ...run((): ReviewResult => {
        switch (review.kind) {
          case 'data_access':
            return { kind: review.kind, datasets: review.datasets, decision };
          case 'action':
            return { kind: review.kind, action: review.action, input: review.input, decision };
          case 'changes':
            return DENIED;
        }
      }),
      ...(viaMessage ? { viaMessage: true as const } : {}),
    };
    const row = await insertCourseAgentReview({
      ...key,
      kind: review.kind,
      decision,
      job_sequence_id: null,
      result,
    });
    if (!row) {
      const winner = (await selectOptionalCourseAgentReview(key))!;
      matchDecision(winner, decision, viaMessage);
      if (viaMessage) await deliverDenialByMessage(conversation, winner);
      return { decision };
    }
    if (viaMessage) {
      await deliverDenialByMessage(conversation, row);
    } else {
      await deliverResult(conversation, row, result);
    }
    return { decision };
  }
  const course = await selectCourseById(courseContext.id);
  verifyReviewBinding(course, review.snapshot);
  const locals = { course, user, authz_data: authzData };
  const container = { rootPath: course.path, invalidRootPaths: [path.join(course.path, '.git')] };
  const editor = new MultiEditor({ locals, description: jobDescriptions[review.snapshot.type] }, [
    new FileUploadEditor({
      locals,
      container,
      files: Object.fromEntries(
        review.snapshot.additions.map((file) => [
          path.join(course.path, file.path),
          Buffer.from(file.contents, 'base64'),
        ]),
      ),
    }),
    ...review.snapshot.deletions.map(
      (file) =>
        new FileDeleteEditor({ locals, container, deletePath: path.join(course.path, file.path) }),
    ),
  ]);
  const serverJob = await editor.prepareServerJob();
  const row = await insertCourseAgentReview({
    ...key,
    kind: review.kind,
    decision,
    job_sequence_id: serverJob.jobSequenceId,
    result: null,
  });
  if (!row) {
    // A concurrent decision won; this job must never run.
    await serverJob.executeUnsafe(async (job) => {
      job.stop('Another decision for this review was recorded first.');
    });
    return matchDecision((await selectOptionalCourseAgentReview(key))!, decision);
  }
  void applyChanges(editor, serverJob, course, conversation, row, review);
  return { decision };
}

/** Thrown inside the run's transaction when another decision was recorded first, to undo the run. */
class DecisionConflict extends Error {}

/** What the agent is told when an approved action could not run. */
function actionFailureMessage(error: unknown) {
  if (error instanceof CourseActionError) return error.message;
  // A model function's refusal explains itself, as it would on the page.
  if (error instanceof HttpStatusError && error.status < 500) return error.message;
  logger.error('Course agent action failed', error);
  Sentry.captureException(error);
  return 'PrairieLearn could not complete this action because of an unexpected error.';
}

/**
 * Runs an approved action as `user`, checking it again first, and records the decision with its
 * outcome in the same transaction. A run that fails changes nothing and is recorded as failed.
 * Work that must follow the commit, such as sending a score to the LMS, runs after it.
 */
async function runApprovedAction({
  conversation,
  user,
  review,
  key,
}: {
  conversation: CourseAgentConversation;
  user: User;
  review: Extract<Review, { kind: 'action' }>;
  key: { course_agent_conversation_id: string; agent_review_id: string };
}) {
  const approved = {
    kind: 'action',
    action: review.action,
    input: review.input,
    decision: 'approved',
  } as const;
  const record = (result: ActionResult) =>
    insertCourseAgentReview({
      ...key,
      kind: 'action',
      decision: 'approved',
      job_sequence_id: null,
      result,
    });
  let recorded: {
    row: CourseAgentReview;
    result: ActionResult;
    afterCommit?: () => Promise<void>;
  } | null;
  try {
    recorded = await runInTransactionAsync(async () => {
      const ctx = await buildCourseActionContext(user, conversation.course_id);
      const { summary, afterCommit } = await selectCourseAction(review.action).run(
        ctx,
        review.input,
      );
      const result: ActionResult = { ...approved, outcome: { status: 'succeeded', summary } };
      const row = await record(result);
      if (!row) throw new DecisionConflict();
      return { row, result, afterCommit };
    });
  } catch (error) {
    if (error instanceof DecisionConflict) {
      recorded = null;
    } else {
      const result: ActionResult = {
        ...approved,
        outcome: { status: 'failed', message: actionFailureMessage(error) },
      };
      const row = await record(result);
      recorded = row && { row, result };
    }
  }
  if (!recorded) return matchDecision((await selectOptionalCourseAgentReview(key))!, 'approved');
  try {
    await recorded.afterCommit?.();
  } catch (error) {
    logger.error('Course agent action follow-up failed', error);
    Sentry.captureException(error);
  }
  await deliverResult(conversation, recorded.row, recorded.result);
  return { decision: 'approved' as const };
}

/** Refuses an action request that `user` could not carry out, before anyone is asked. */
async function checkActionRequest(
  user: User,
  course_id: string,
  review: Extract<Review, { kind: 'action' }>,
) {
  try {
    const ctx = await buildCourseActionContext(user, course_id);
    await selectCourseAction(review.action).check(ctx, review.input);
  } catch (error) {
    if (error instanceof CourseActionError) throw new HttpStatusError(400, error.message);
    throw error;
  }
}

/** Refuses a data access request that could never be approved, before anyone is asked. */
function checkDataAccessRequest(review: Extract<Review, { kind: 'data_access' }>) {
  const unknown = review.datasets.filter((name) => !isCourseDataset(name));
  if (unknown.length > 0) {
    throw new HttpStatusError(
      400,
      `Unknown datasets: ${unknown.join(', ')}. Datasets: ${Object.keys(COURSE_DATA_DATASETS).join(', ')}.`,
    );
  }
}

/**
 * Answers the agent service's request to auto-approve a review the agent just submitted. A data
 * access or action request is checked first in either mode, an action as the conversation's
 * owner, and one that fails is refused with a 400. If the conversation auto-approves, and its
 * owner can still use the course agent in the course, the review is approved as theirs, with the
 * same checks, saving, and running as when they click "Approve once".
 */
export async function autoApproveReview(
  agentConversationId: string,
  reviewId: string,
  kind: ReviewKind,
): Promise<AutoApproveResponse> {
  const conversation = await selectOptionalCourseAgentConversationByAgentId(agentConversationId);
  if (!conversation) throw new HttpStatusError(404, 'Conversation not found.');
  const user = await selectUserById(conversation.user_id);
  if (kind !== 'changes') {
    const review = await getCourseAgentReview(conversation.agent_conversation_id, reviewId);
    if (review?.kind !== kind) throw new HttpStatusError(409, 'This review is no longer pending.');
    if (review.kind === 'data_access') checkDataAccessRequest(review);
    if (review.kind === 'action') {
      await checkActionRequest(user, conversation.course_id, review);
    }
  }
  if (conversation.approval_mode !== 'always_approve') return { approved: false };
  const { authzData, course, institution } = await constructCourseOrInstanceContext({
    user,
    course_id: conversation.course_id,
    course_instance_id: null,
    ip: null,
    req_date: new Date(),
    is_administrator: await selectUserIsAdministrator(user.id),
    // There is no request, so no IP address to derive exam mode from.
    overrides: { mode: 'Public' },
  });
  if (
    !authzData ||
    !(await courseAgentEnabled({
      course,
      institution,
      authn_user: user,
      authz_data: {
        has_course_permission_own: authzData.has_course_permission_own,
        authn_has_course_permission_own: authzData.has_course_permission_own,
      },
    }))
  ) {
    return { approved: false };
  }
  await postReviewDecision({
    course,
    conversation,
    user,
    authzData: {
      has_course_permission_edit: authzData.has_course_permission_edit,
      authn_user: user,
    },
    reviewId,
    decision: 'approved',
  });
  return { approved: true };
}

async function applyChanges(
  editor: MultiEditor,
  serverJob: ServerJobExecutor,
  course: Course,
  conversation: CourseAgentConversation,
  row: CourseAgentReview,
  review: Extract<Review, { kind: 'changes' }>,
) {
  const snapshot = review.snapshot;
  try {
    try {
      // Local development saves overwrite the files on disk, which the reviewed diff was built from.
      await editor.executeWithServerJob(
        serverJob,
        snapshot.type === 'github'
          ? { beforeWrite: (job) => checkReviewConflicts(course, snapshot, job) }
          : {},
      );
    } catch {
      // The editor has already persisted the failure and save/sync flags in its job.
    }
    const sequence = await getJobSequence(serverJob.jobSequenceId, conversation.course_id);
    await recordAndDeliverResult(conversation, row, getReviewJobResult(sequence, snapshot.type));
  } catch (error) {
    logger.error('Course agent review result was not recorded; it will be retried.', error);
    Sentry.captureException(error);
  }
}

/** Report a result once when it has gone undelivered for longer than a restart explains. */
async function reportStuckDelivery(row: CourseAgentReview, error: unknown) {
  if (row.stuck_delivery_reported_at || Date.now() - row.created_at.getTime() < STUCK_DELIVERY_MS) {
    return;
  }
  Sentry.captureException(error);
  await updateCourseAgentReviewStuckReported(row.id);
}

/** Record a result once; whichever caller records it first decides what the agent receives. */
async function recordAndDeliverResult(
  conversation: CourseAgentConversation,
  row: CourseAgentReview,
  result: ReviewResult,
) {
  const recorded = await updateCourseAgentReviewResult({ id: row.id, result });
  return recorded ? await deliverResult(conversation, recorded, result) : true;
}

/**
 * A failed send leaves the result undelivered for the sweeper or Resume to retry. Returns false
 * when the service did not answer, so the sweeper can stop instead of waiting out each timeout.
 */
async function deliverResult(
  conversation: CourseAgentConversation,
  row: CourseAgentReview,
  result: ReviewResult,
) {
  try {
    await deliverCourseAgentReviewResult(
      conversation.agent_conversation_id,
      row.agent_review_id,
      result,
    );
    await updateCourseAgentReviewDelivered(row.id);
    return true;
  } catch (error) {
    if (error instanceof HttpStatusError && error.status === 409) {
      // Retrying cannot change the service's answer, so stop sending this result.
      logger.error('Course agent service refused the review result.', error);
      Sentry.captureException(error);
      await updateCourseAgentReviewDelivered(row.id);
      return true;
    }
    logger.error('Course agent review result was not delivered; it will be retried.', error);
    await reportStuckDelivery(row, error);
    return false;
  }
}

/** Map a finished editor job to the result the agent receives. */
export function getReviewJobResult(
  sequence: JobSequenceWithTokens,
  mode: ReviewSnapshot['type'],
): RequestChangesResult {
  const job = sequence.jobs[0];
  const data: Record<string, unknown> = job.data;
  // The agent receives these logs as its tool result; a large course's sync log ends with the errors.
  const diagnostics = stripVTControlCharacters(job.output ?? '').slice(-MAX_DIAGNOSTICS_LENGTH);
  if (job.status === 'Running' || job.status === 'Stopping') {
    throw new HttpStatusError(409, 'The changes are still being saved. Try again shortly.');
  }
  // Only the abandoned-job sweeper (errorAbandonedJobs) records an error message. It ends a job
  // whose process died without persisting the flags below, so how far the save got is unknown.
  if (job.error_message !== null) return UNKNOWN;
  // A stopped job still records how far it got, like a failed one, so the agent can continue.
  if (data.courseAgentConflict) {
    const { paths } = ReviewConflictSchema.parse(data.courseAgentConflict);
    return {
      kind: 'changes',
      decision: 'approved',
      publication: { status: 'conflict', paths },
      sync: { status: 'not_attempted' },
    };
  }
  if (!data.saveSucceeded) {
    return {
      kind: 'changes',
      decision: 'approved',
      publication: { status: 'failed', error: diagnostics },
      sync: { status: 'not_attempted' },
    };
  }
  return {
    kind: 'changes',
    decision: 'approved',
    publication: { status: mode === 'github' ? 'published' : 'saved_locally' },
    sync: data.syncSucceeded ? { status: 'succeeded' } : { status: 'failed', error: diagnostics },
  };
}

/**
 * Send every result the service has not acknowledged. A result missing because PrairieLearn
 * stopped while saving is rebuilt from the finished job; a job still running is left for later.
 * The sweep (no conversation) first retires results it has retried for too long.
 */
export async function deliverUndeliveredReviewResults(conversationId: string | null = null) {
  if (!config.courseAgentServiceUrl) return;
  if (conversationId === null) {
    for (const id of await expireUndeliveredCourseAgentReviews({ cutoff: DELIVERY_CUTOFF })) {
      logger.error(`Course agent review ${id} result was never delivered; no longer retrying.`);
    }
  }
  const rows = await selectUndeliveredCourseAgentReviews({
    course_agent_conversation_id: conversationId,
  });
  for (const { review: row, conversation } of rows) {
    // An unreachable service would fail every later row too, so the sweep stops and the next
    // one retries. Other failures only skip their own row.
    if (!(await deliverUndeliveredReviewResult(conversation, row))) return;
  }
}

/** Returns false when the course agent service did not answer. */
async function deliverUndeliveredReviewResult(
  conversation: CourseAgentConversation,
  row: CourseAgentReview,
) {
  try {
    if (row.result !== null) {
      return await deliverResult(conversation, row, ReviewResultSchema.parse(row.result));
    }
    // Only approvals wait for a result. Each creates a job, so a missing one was deleted before
    // its result was recorded.
    if (row.job_sequence_id === null) {
      return await recordAndDeliverResult(conversation, row, UNKNOWN);
    }
    const sequence = await getJobSequence(row.job_sequence_id, conversation.course_id);
    if (sequence.jobs[0].status === 'Running' || sequence.jobs[0].status === 'Stopping') {
      return true;
    }
    let review: Review | null;
    try {
      // The snapshot is retained until its result is delivered, so its mode is still available.
      review = await getCourseAgentReview(conversation.agent_conversation_id, row.agent_review_id);
    } catch (error) {
      logger.error('Course agent review could not be loaded; it will be retried.', error);
      await reportStuckDelivery(row, error);
      return false;
    }
    if (review?.kind !== 'changes') return true;
    return await recordAndDeliverResult(
      conversation,
      row,
      getReviewJobResult(sequence, review.snapshot.type),
    );
  } catch (error) {
    logger.error('Course agent review result delivery failed; it will be retried.', error);
    await reportStuckDelivery(row, error);
    return true;
  }
}

/** Resume first sends any unacknowledged results, then asks the agent to repair and continue. */
export async function resumeConversation(conversation: CourseAgentConversation) {
  await deliverUndeliveredReviewResults(conversation.id);
  return resumeCourseAgentConversation(conversation.agent_conversation_id);
}

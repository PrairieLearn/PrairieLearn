/**
 * The agent service owns each review: it records the decision and delivers the result to the
 * agent. PrairieLearn relays the instructor's decision, and saves approved file changes as the
 * conversation's owner when the service asks, in a job the service polls for the result.
 *
 * Local editing writes the approved files and syncs from disk. Git editing writes,
 * commits, and pushes the approved files, then syncs from disk. Both use the editor's job.
 */
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import {
  type AppliedChanges,
  type ApplyChangesResponse,
  type RequestChangesResult,
  RequestChangesResultSchema,
  type ReviewSnapshot,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as Sentry from '@prairielearn/sentry';

import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, CourseAgentConversation, CourseAgentReview } from '../../../lib/db-types.js';
import { FileDeleteEditor, FileUploadEditor, MultiEditor } from '../../../lib/editors.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { type ServerJobExecutor, getOptionalJobSequence } from '../../../lib/server-jobs.js';
import type { JobSequenceWithTokens } from '../../../lib/server-jobs.types.js';
import { selectUserById } from '../../../models/user.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import { selectOptionalCourseAgentReview } from '../../models/course-agent-review.js';

import { courseAgentEnabled } from './access.js';
import { COURSE_AGENT_ACTIONS } from './actions/index.js';
import { decideCourseAgentReview, getCourseAgentReview } from './client.js';
import { ReviewConflictSchema, checkReviewConflicts } from './review-conflicts.js';
import { type ReviewDiffFile, createReviewDiff } from './review-diff.js';

const jobDescriptions = {
  local: 'Save and sync reviewed local course edits',
  github: 'Publish and sync reviewed course edits',
};

const MAX_DIAGNOSTICS_LENGTH = 16_000;

/** An approval whose save was lost before it recorded how far it got. */
const UNKNOWN: RequestChangesResult = {
  decision: 'approved',
  publication: { status: 'unknown' },
  sync: { status: 'unknown' },
};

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
 * A pending review shows its diff, generated from immutable local Git objects and saved bytes.
 * A decided review shows its result once it has one.
 */
export async function getReview(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  conversation: CourseAgentConversation,
  reviewId: string,
) {
  // Decided before the agent service recorded decisions itself.
  const decided = await selectOptionalCourseAgentReview({
    course_agent_conversation_id: conversation.id,
    agent_review_id: reviewId,
  });
  if (decided) {
    return {
      status: 'decided' as const,
      kind: 'changes' as const,
      autoApproved: decided.auto_approved,
      result: decided.result === null ? null : RequestChangesResultSchema.parse(decided.result),
    };
  }
  const review = await getCourseAgentReview(conversation.agent_conversation_id, reviewId);
  if (!review) return { status: 'unavailable' as const };
  if (review.kind === 'action') {
    const { kind, action, input, autoApproved, result } = review;
    const definition = Object.hasOwn(COURSE_AGENT_ACTIONS, action)
      ? COURSE_AGENT_ACTIONS[action]
      : null;
    const request = {
      kind,
      action,
      // What the instructor approves, in plain words, since its name is an ID and its input is JSON.
      sentence: definition?.describe(input) ?? null,
      description: definition?.description ?? null,
      input,
    };
    // An approved action shows as decided while it runs, with no result yet.
    return review.running || result
      ? { status: 'decided' as const, ...request, autoApproved, result }
      : { status: 'pending' as const, ...request };
  }
  // Approved changes show as decided while they save, with no result yet.
  if (review.running || review.result) {
    return {
      status: 'decided' as const,
      kind: 'changes' as const,
      autoApproved: review.autoApproved,
      result: review.result,
    };
  }
  if (!review.snapshot) return { status: 'unavailable' as const };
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
  return { status: 'pending' as const, kind: 'changes' as const, diff };
}

/** Repeated decisions must agree with the first; the unique review row makes the first win. */
function matchDecision(
  review: CourseAgentReview,
  decision: 'approved' | 'denied',
  viaMessage = false,
) {
  // The browser sends the message only after this succeeds, and only a denial via message
  // leaves the agent waiting for it; after any other decision the agent is busy continuing.
  if (viaMessage && !RequestChangesResultSchema.nullable().parse(review.result)?.viaMessage) {
    throw new HttpStatusError(
      409,
      review.decision === 'approved'
        ? 'These changes were already approved, so your message was not sent. Send it again once the course agent continues.'
        : 'These changes were already denied, so your message was not sent. Send it again once the course agent continues.',
    );
  }
  if (review.decision !== decision) {
    throw new HttpStatusError(409, 'This review already has a different decision.');
  }
  return { decision };
}

/**
 * Relays the instructor's decision to the agent service, which records it and, for approved
 * changes, asks PrairieLearn to save them. The caller must have checked that they own the
 * conversation.
 */
export async function postReviewDecision({
  conversation,
  reviewId,
  decision,
  viaMessage = false,
}: {
  conversation: CourseAgentConversation;
  reviewId: string;
  decision: 'approved' | 'denied';
  /** The browser sends a chat message once this denial is recorded, which delivers it. */
  viaMessage?: boolean;
}) {
  const existing = await selectOptionalCourseAgentReview({
    course_agent_conversation_id: conversation.id,
    agent_review_id: reviewId,
  });
  if (existing) return matchDecision(existing, decision, viaMessage);
  return await decideCourseAgentReview(conversation.agent_conversation_id, reviewId, {
    decision,
    ...(viaMessage ? { viaMessage: true as const } : {}),
  });
}

function refused(message: string): ApplyChangesResponse {
  return { status: 'refused', message };
}

/**
 * Starts a job saving approved changes as the conversation's owner, with the same checks as when
 * they click "Approve". The agent service polls the job with `getAppliedChanges`.
 */
export async function applyReviewedChanges(
  agentConversationId: string,
  reviewId: string,
): Promise<ApplyChangesResponse> {
  const conversation = await selectOptionalCourseAgentConversationByAgentId(agentConversationId);
  if (!conversation) throw new HttpStatusError(404, 'Conversation not found.');
  const review = await getCourseAgentReview(agentConversationId, reviewId);
  // The service marks changes approved before it asks for them to be saved.
  if (review?.kind !== 'changes' || !review.running || !review.snapshot) {
    throw new HttpStatusError(409, 'These changes are not approved.');
  }
  const { snapshot } = review;
  const user = await selectUserById(conversation.user_id);
  const { authzData, course, institution } = await constructCourseOrInstanceContext({
    user,
    course_id: conversation.course_id,
    course_instance_id: null,
    ip: null,
    req_date: new Date(),
    // Administrator access never applies to the course agent.
    is_administrator: false,
    // There is no request, so no IP address to derive exam mode from.
    overrides: { mode: 'Public' },
  });
  if (
    !authzData ||
    !(await courseAgentEnabled({
      course,
      institution,
      authn_user: user,
      authn_is_administrator: false,
      authz_data: {
        has_course_permission_own: authzData.has_course_permission_own,
        authn_has_course_permission_own: authzData.has_course_permission_own,
        is_institution_administrator: authzData.is_institution_administrator,
      },
    }))
  ) {
    return refused('You can no longer use the course agent in this course.');
  }
  try {
    verifyReviewBinding(course, snapshot);
  } catch (error) {
    if (error instanceof HttpStatusError) return refused(error.message);
    throw error;
  }
  const locals = {
    course,
    user,
    authz_data: {
      has_course_permission_edit: authzData.has_course_permission_edit,
      authn_user: user,
    },
  };
  const container = { rootPath: course.path, invalidRootPaths: [path.join(course.path, '.git')] };
  const editor = new MultiEditor({ locals, description: jobDescriptions[snapshot.type] }, [
    new FileUploadEditor({
      locals,
      container,
      files: Object.fromEntries(
        snapshot.additions.map((file) => [
          path.join(course.path, file.path),
          Buffer.from(file.contents, 'base64'),
        ]),
      ),
    }),
    ...snapshot.deletions.map(
      (file) =>
        new FileDeleteEditor({ locals, container, deletePath: path.join(course.path, file.path) }),
    ),
  ]);
  let serverJob: ServerJobExecutor;
  try {
    serverJob = await editor.prepareServerJob();
  } catch (error) {
    // The editor refuses an owner who can no longer edit the course.
    if (error instanceof HttpStatusError) return refused(error.message);
    throw error;
  }
  void saveReviewedChanges(editor, serverJob, course, snapshot);
  return { status: 'started', jobSequenceId: serverJob.jobSequenceId };
}

async function saveReviewedChanges(
  editor: MultiEditor,
  serverJob: ServerJobExecutor,
  course: Course,
  snapshot: ReviewSnapshot,
) {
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
}

/** The result of a save `applyReviewedChanges` started, once its job finishes. */
export async function getAppliedChanges(
  agentConversationId: string,
  jobSequenceId: string,
  mode: ReviewSnapshot['type'],
): Promise<AppliedChanges> {
  const conversation = await selectOptionalCourseAgentConversationByAgentId(agentConversationId);
  if (!conversation) throw new HttpStatusError(404, 'Conversation not found.');
  const sequence = await getOptionalJobSequence(jobSequenceId, conversation.course_id);
  if (!sequence || sequence.jobs.length === 0) {
    throw new HttpStatusError(404, 'Save job not found.');
  }
  const { status } = sequence.jobs[0];
  if (status === 'Running' || status === 'Stopping') return { status: 'running' };
  return { status: 'finished', result: getReviewJobResult(sequence, mode) };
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
  // Only the abandoned-job sweeper (errorAbandonedJobs) records an error message. It ends a job
  // whose process died without persisting the flags below, so how far the save got is unknown.
  if (job.error_message !== null) return UNKNOWN;
  // A stopped job still records how far it got, like a failed one, so the agent can continue.
  if (data.courseAgentConflict) {
    const { paths } = ReviewConflictSchema.parse(data.courseAgentConflict);
    return {
      decision: 'approved',
      publication: { status: 'conflict', paths },
      sync: { status: 'not_attempted' },
    };
  }
  if (!data.saveSucceeded) {
    return {
      decision: 'approved',
      publication: { status: 'failed', error: diagnostics },
      sync: { status: 'not_attempted' },
    };
  }
  return {
    decision: 'approved',
    publication: { status: mode === 'github' ? 'published' : 'saved_locally' },
    sync: data.syncSucceeded ? { status: 'succeeded' } : { status: 'failed', error: diagnostics },
  };
}

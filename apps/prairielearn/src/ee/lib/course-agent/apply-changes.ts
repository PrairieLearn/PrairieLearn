/**
 * The agent service owns each review: it records the decision and delivers the result to the
 * agent. PrairieLearn relays the instructor's decision, and saves approved file changes as the
 * conversation's owner when the service asks, in a job the service polls for the result.
 *
 * Local editing applies the review's Git bundle to disk and syncs from disk. Git editing merges
 * the review's Git bundle onto HEAD, commits, pushes, and syncs from disk. Both use the editor job.
 */
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { execa } from 'execa';

import {
  type AppliedChanges,
  type ApplyChangesResponse,
  type RequestChangesResult,
  RequestChangesResultSchema,
  type ReviewSnapshot,
  type ServiceReview,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as Sentry from '@prairielearn/sentry';

import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, CourseAgentConversation } from '../../../lib/db-types.js';
import { Editor } from '../../../lib/editors.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { type ServerJobExecutor, getOptionalJobSequence } from '../../../lib/server-jobs.js';
import type { JobSequenceWithTokens } from '../../../lib/server-jobs.types.js';
import { selectUserById } from '../../../models/user.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import { selectOptionalCourseAgentReview } from '../../models/course-agent-review.js';

import { courseAgentEnabled } from './access.js';
import {
  decideCourseAgentReview,
  downloadCourseAgentReviewBundle,
  getCourseAgentReview,
} from './client.js';
import { withReviewBundle } from './review-bundle.js';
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
 * A pending review shows its diff, generated natively from the review's Git bundle.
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
  let scratch: string | null = null;
  try {
    verifyReviewBinding(course, review.snapshot);
    scratch = await mkdtemp(path.join(os.tmpdir(), 'pl-review-diff-dl-'));
    const bundlePath = path.join(scratch, 'review.bundle');
    await downloadCourseAgentReviewBundle(conversation.agent_conversation_id, reviewId, bundlePath);
    diff = { files: await createReviewDiff(course, review.snapshot, bundlePath), error: null };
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
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  return { status: 'pending' as const, kind: 'changes' as const, diff };
}

/**
 * Applies a review's Git bundle to the course checkout. In GitHub mode, merges the bundle commit
 * onto HEAD and updates the index and working tree atomically via `git read-tree -m -u`. In local
 * mode, deletes removed files and extracts proposed files via `git checkout-index`.
 */
export class ReviewBundleEditor extends Editor {
  private readonly snapshot: ReviewSnapshot;
  private readonly bundlePath: string;

  constructor(params: {
    locals: {
      course: Course;
      user: Awaited<ReturnType<typeof selectUserById>>;
      authz_data: { has_course_permission_edit: boolean; authn_user: { id: string } };
    };
    snapshot: ReviewSnapshot;
    bundlePath: string;
    description: string;
  }) {
    super({ locals: params.locals, description: params.description });
    this.snapshot = params.snapshot;
    this.bundlePath = params.bundlePath;
  }

  async write() {
    if (this.snapshot.type === 'github') {
      await execa('git', ['bundle', 'unbundle', this.bundlePath], { cwd: this.course.path });
      const { stdout: mergedTree } = await execa(
        'git',
        [
          'merge-tree',
          '--write-tree',
          '--no-messages',
          `--merge-base=${this.snapshot.baseCommit}`,
          'HEAD',
          this.snapshot.commit,
        ],
        { cwd: this.course.path },
      );
      await execa('git', ['read-tree', '-m', '-u', 'HEAD', mergedTree.trim()], {
        cwd: this.course.path,
      });
      // `read-tree -m -u` already staged the merged tree in the index.
      return { pathsToAdd: [], commitMessage: this.description };
    }

    // Local mode: course.path may not be a Git repository, so unpack in an isolated bare repo.
    await withReviewBundle(
      this.course,
      this.snapshot,
      this.bundlePath,
      async ({ gitDir, entries }) => {
        const deletedPaths = entries
          .filter((entry) => entry.status === 'D')
          .map((entry) => entry.path);
        const addedPaths = new Set(
          entries.filter((entry) => entry.status !== 'D').map((entry) => entry.path),
        );
        const BATCH_SIZE = 64;
        for (let i = 0; i < deletedPaths.length; i += BATCH_SIZE) {
          await Promise.all(
            deletedPaths
              .slice(i, i + BATCH_SIZE)
              .map((file) => rm(path.join(this.course.path, file), { force: true })),
          );
        }
        // Remove empty directories under any directory being replaced by a proposed file.
        const deletedDirs = new Set<string>();
        for (const file of deletedPaths) {
          for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
            deletedDirs.add(dir);
          }
        }
        const replacedRoots = new Set([...addedPaths].filter((file) => deletedDirs.has(file)));
        if (replacedRoots.size > 0) {
          const toRemove = [...deletedDirs]
            .filter((dir) => {
              for (let cur = dir; cur !== '.'; cur = path.posix.dirname(cur)) {
                if (replacedRoots.has(cur)) return true;
              }
              return false;
            })
            .sort((a, b) => b.split('/').length - a.split('/').length);
          for (const dir of toRemove) {
            await rmdir(path.join(this.course.path, dir)).catch((err: NodeJS.ErrnoException) => {
              if (err.code !== 'ENOENT') throw err;
            });
          }
        }
        if (addedPaths.size > 0) {
          await execa('git', ['--git-dir', gitDir, 'read-tree', this.snapshot.commit]);
          await execa('git', [
            '--git-dir',
            gitDir,
            'checkout-index',
            '-a',
            '-f',
            `--prefix=${this.course.path}${path.sep}`,
          ]);
        }
      },
    );
    return { pathsToAdd: [], commitMessage: this.description };
  }
}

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
  let review: ServiceReview | null;
  try {
    review = await getCourseAgentReview(agentConversationId, reviewId, { forSave: true });
  } catch (error) {
    logger.error('Could not load reviewed changes to save', error);
    Sentry.captureException(error);
    return refused('Could not load the changes. Try again.');
  }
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
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'pl-review-apply-'));
  const bundlePath = path.join(scratch, 'review.bundle');
  try {
    await downloadCourseAgentReviewBundle(agentConversationId, reviewId, bundlePath, {
      forSave: true,
    });
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    logger.error('Could not download reviewed changes bundle', error);
    Sentry.captureException(error);
    return refused('Could not load the changes. Try again.');
  }
  const locals = {
    course,
    user,
    authz_data: {
      has_course_permission_edit: authzData.has_course_permission_edit,
      authn_user: user,
    },
  };
  const editor = new ReviewBundleEditor({
    locals,
    snapshot,
    bundlePath,
    description: jobDescriptions[snapshot.type],
  });
  let serverJob: ServerJobExecutor;
  try {
    serverJob = await editor.prepareServerJob();
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    // The editor refuses an owner who can no longer edit the course.
    if (error instanceof HttpStatusError) return refused(error.message);
    throw error;
  }
  void saveReviewedChanges(editor, serverJob, course, snapshot, bundlePath, scratch);
  return { status: 'started', jobSequenceId: serverJob.jobSequenceId };
}

async function saveReviewedChanges(
  editor: ReviewBundleEditor,
  serverJob: ServerJobExecutor,
  course: Course,
  snapshot: ReviewSnapshot,
  bundlePath: string,
  scratch: string,
) {
  try {
    // Local development saves overwrite the files on disk, which the reviewed diff was built from.
    await editor.executeWithServerJob(
      serverJob,
      snapshot.type === 'github'
        ? { beforeWrite: (job) => checkReviewConflicts(course, snapshot, bundlePath, job) }
        : {},
    );
  } catch {
    // The editor has already persisted the failure and save/sync flags in its job.
  } finally {
    await rm(scratch, { recursive: true, force: true });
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
  if (!sequence || sequence.authn_user_id !== conversation.user_id || sequence.jobs.length === 0) {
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

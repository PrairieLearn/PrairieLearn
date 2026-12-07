import assert from 'node:assert';

import { isPlainObject } from 'es-toolkit';
import { z } from 'zod';

import * as error from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as sqldb from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';
import { withResolvers } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import { updateCourseInstanceUsagesForGradingJob } from '../models/course-instance-usages.js';
import {
  selectOptionalGradingJobById,
  updateGradingJobAfterGrading,
} from '../models/grading-job.js';
import { lockSubmission } from '../models/submission.js';

import { config } from './config.js';
import {
  CourseSchema,
  GradingJobSchema,
  QuestionSchema,
  SubmissionSchema,
  VariantSchema,
} from './db-types.js';
import { type Grader, type GradingRequestErrorContext } from './externalGraderCommon.js';
import { ExternalGraderLocal } from './externalGraderLocal.js';
import { ExternalGraderSqs } from './externalGraderSqs.js';
import * as externalGradingSocket from './externalGradingSocket.js';
import * as ltiOutcomes from './ltiOutcomes.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const GradingJobInfoSchema = z.object({
  grading_job: GradingJobSchema,
  submission: SubmissionSchema,
  variant: VariantSchema,
  question: QuestionSchema,
  course: CourseSchema,
});

let grader: Grader | null = null;
const recoveredDispatchPool = new sqldb.PostgresPool();

export async function initRecoveredGradingJobLocks(
  pgConfig: sqldb.PostgresPoolConfig,
  idleErrorHandler: Parameters<sqldb.PostgresPool['initAsync']>[1],
) {
  await recoveredDispatchPool.initAsync(pgConfig, idleErrorHandler);
}

export async function closeRecoveredGradingJobLocks() {
  await recoveredDispatchPool.closeAsync();
}

export async function beginRecoveredGradingJob(
  grading_job_id: string,
  canDispatch: () => Promise<boolean>,
) {
  const localSubmit = withResolvers<undefined>();
  // A separate pool avoids holding a connection that dispatch needs for its writes.
  const finished = recoveredDispatchPool.runInTransactionAsync(async () => {
    const acquired = await recoveredDispatchPool.queryScalar(
      sql.try_lock_recovered_grading_job,
      { grading_job_id },
      z.boolean(),
    );
    if (!acquired) return;
    const keepAlive = setInterval(() => {
      recoveredDispatchPool.execute(sql.keep_lock_alive).catch((err) => {
        logger.error('Error keeping recovered grading dispatch lock alive', err);
        Sentry.captureException(err);
      });
    }, 60_000);
    keepAlive.unref();
    try {
      if (await canDispatch()) {
        await beginGradingJob(grading_job_id, {
          onLocalSubmit: () => localSubmit.resolve(undefined),
        });
      }
    } finally {
      clearInterval(keepAlive);
    }
  });

  // Local grading can outlive the request. Keep the lock until its result is saved.
  await Promise.race([finished, localSubmit.promise]);
}

export function init(): void {
  if (config.externalGradingUseAws) {
    logger.verbose('External grader running on AWS');
    grader = new ExternalGraderSqs();
  } else {
    // local dev mode
    logger.verbose('External grader running locally');
    grader = new ExternalGraderLocal();
  }
}

export async function beginGradingJob(
  grading_job_id: string,
  { onLocalSubmit }: { onLocalSubmit?: () => void } = {},
): Promise<void> {
  // This function should only be called for questions with a grading method of "External".
  assert(grader, 'External grader not initialized');

  const { grading_job, submission, variant, question, course } = await sqldb.queryRow(
    sql.select_grading_job_info,
    { grading_job_id },
    GradingJobInfoSchema,
  );

  logger.verbose(`Submitting external grading job ${grading_job.id}.`);

  const recovered = submission.recovered_from_user_id !== null;
  const waitForLocalResult = recovered && !config.externalGradingUseAws;
  const gradeRequest = grader.handleGradingRequest(
    grading_job,
    submission,
    variant,
    question,
    course,
  );
  await new Promise<void>((resolve, reject) => {
    let errorReceived = false;
    gradeRequest.on('submit', () => {
      updateJobSubmissionTime(grading_job.id).then(
        () => {
          if (errorReceived) return;
          if (waitForLocalResult) onLocalSubmit?.();
          else resolve();
        },
        (err) => {
          logger.error('Error updating job submission time', err);
          Sentry.captureException(err);
          if (recovered && config.externalGradingUseAws && !errorReceived) reject(err);
        },
      );
    });
    gradeRequest.on('received', (receivedTime: string) => {
      // Locally the grader reports progress in process. AWS delivers it through SQS.
      updateJobReceivedTime(grading_job.id, receivedTime).catch((err) => {
        logger.error('Error updating job received time', err);
        Sentry.captureException(err);
      });
    });
    gradeRequest.on('results', (gradingResult: Record<string, any>) => {
      // This event will only be fired when running locally; in production,
      // external grader results wil be delivered via SQS.
      processGradingResult(gradingResult).then(
        () => {
          logger.verbose(`Successfully processed grading job ${grading_job.id}`);
          resolve();
        },
        (err) => {
          logger.error(`Error processing grading job ${grading_job.id}`, err);
          reject(err);
        },
      );
    });
    gradeRequest.on('error', (err: Error, context?: GradingRequestErrorContext) => {
      errorReceived = true;
      if (recovered && config.externalGradingUseAws && context?.retryable !== false) {
        // Retry transient preparation failures and sends that may have reached the queue.
        logger.error(`Error submitting external grading job ${grading_job.id}`, err);
        Sentry.captureException(err);
        reject(err);
      } else {
        const processed = handleGraderError(grading_job.id, err);
        if (recovered) {
          // Keep the dispatch lock until the error result is written, even if submit fires later.
          processed.then(() => reject(err), reject);
        }
      }
    });

    if (!recovered) resolve();
  });
}

function handleGraderError(grading_job_id: string, err: Error): Promise<void> {
  logger.error(`Error processing external grading job ${grading_job_id}`);
  logger.error('handleGraderError', err);
  Sentry.captureException(err);
  return processGradingResult({
    gradingId: grading_job_id,
    grading: {
      score: 0,
      startTime: null,
      endTime: null,
      feedback: {
        results: { succeeded: false, gradable: false },
        message: err.toString(),
      },
    },
  }).catch((err) => {
    logger.error(`Error processing results for grading job ${grading_job_id}`, err);
    Sentry.captureException(err);
  });
}

async function updateJobSubmissionTime(grading_job_id: string): Promise<void> {
  await sqldb.execute(sql.update_grading_submitted_time, {
    grading_job_id,
    grading_submitted_at: new Date().toISOString(),
  });
  await externalGradingSocket.gradingJobStatusUpdated(grading_job_id);
}

async function updateJobReceivedTime(grading_job_id: string, receivedTime: string): Promise<void> {
  await sqldb.execute(sql.update_grading_received_time, {
    grading_job_id,
    grading_received_at: receivedTime,
  });
  await externalGradingSocket.gradingJobStatusUpdated(grading_job_id);
}

/**
 * Process the result of an external grading job.
 *
 * @param content - The grading job data to process.
 */
export async function processGradingResult(content: any): Promise<void> {
  try {
    if (content.grading == null || !isPlainObject(content.grading)) {
      throw new error.AugmentedError('invalid grading', { data: { content } });
    }

    if (content.grading.feedback != null && !isPlainObject(content.grading.feedback)) {
      throw new error.AugmentedError('invalid grading.feedback', { data: { content } });
    }

    // There are two "succeeded" flags in the grading results. The first
    // is at the top level and is set by `grader-host`; the second is in
    // `results` and is set by course code.
    //
    // If the top-level flag is false, that means there was a serious
    // error in the grading process and we should treat the submission
    // as not gradable. This avoids penalizing students for issues outside
    // their control.
    const jobSucceeded = !!content.grading?.feedback?.succeeded;

    const succeeded = !!(content.grading.feedback?.results?.succeeded ?? true);
    if (!succeeded) {
      content.grading.score = 0;
    }

    // The submission is only gradable if the job as a whole succeeded
    // and the course code marked it as gradable. We default to true for
    // backwards compatibility with graders that don't set this flag.
    let gradable = jobSucceeded && !!(content.grading.feedback?.results?.gradable ?? true);

    if (gradable) {
      // We only care about the score if it is gradable.
      if (content.grading.score === undefined) {
        content.grading.feedback = {
          results: { succeeded: false, gradable: false },
          message: 'Error parsing external grading results: score was not provided.',
          original_feedback: content.grading.feedback,
        };
        content.grading.score = 0;
        gradable = false;
      }
      if (!Number.isFinite(content.grading.score)) {
        content.grading.feedback = {
          results: { succeeded: false, gradable: false },
          message: 'Error parsing external grading results: score is not a number.',
          original_feedback: content.grading.feedback,
        };
        content.grading.score = 0;
        gradable = false;
      }
      if (content.grading.score < 0 || content.grading.score > 1) {
        content.grading.feedback = {
          results: { succeeded: false, gradable: false },
          message: 'Error parsing external grading results: score is out of range.',
          original_feedback: content.grading.feedback,
        };
        content.grading.score = 0;
        gradable = false;
      }
    }

    await sqldb.runInTransactionAsync(async () => {
      const grading_job = await selectOptionalGradingJobById(content.gradingId);
      assert(grading_job, 'External grading job does not exist');
      await lockSubmission({ submission_id: grading_job.submission_id });

      // A result may have been processed or canceled while we waited for the lock.
      const currentGradingJob = await selectOptionalGradingJobById(content.gradingId);
      assert(currentGradingJob, 'External grading job does not exist');
      if (
        currentGradingJob.graded_at != null ||
        currentGradingJob.grading_request_canceled_at != null
      ) {
        return;
      }

      const updatedGradingJob = await updateGradingJobAfterGrading({
        grading_job_id: content.gradingId,
        received_time: content.grading.receivedTime,
        start_time: content.grading.startTime,
        finish_time: content.grading.endTime,
        format_errors: content.grading.format_errors,
        gradable,
        broken: false,
        feedback: content.grading.feedback,
        partial_scores: {},
        score: content.grading.score,
        overridePartialCreditScore: true,
      });

      if (
        updatedGradingJob.graded_at != null &&
        updatedGradingJob.grading_request_canceled_at == null
      ) {
        // Count usage in the same transaction so result replays cannot count it twice.
        await updateCourseInstanceUsagesForGradingJob({ grading_job_id: content.gradingId });
      }
    });

    const assessment_instance_id = await sqldb.queryOptionalScalar(
      sql.select_assessment_for_grading_job,
      { grading_job_id: content.gradingId },
      IdSchema,
    );
    if (assessment_instance_id != null) {
      await ltiOutcomes.updateScore(assessment_instance_id);
    }
  } finally {
    await externalGradingSocket.gradingJobStatusUpdated(content.gradingId);
  }
}

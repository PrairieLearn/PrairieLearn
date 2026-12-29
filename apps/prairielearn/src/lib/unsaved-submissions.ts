import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import { loadSqlEquiv, queryScalar, runInTransactionAsync } from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';

import {
  deleteUnsavedSubmissionRevision,
  selectOptionalUnsavedSubmissionForAssessment,
} from '../models/unsaved-submission.js';
import { lockVariant } from '../models/variant.js';

import type { Course } from './db-types.js';
import { gradeVariant, insertParsedSubmission, parseSubmission } from './grading.js';
import { idsEqual } from './id.js';
import { canGradeRecoveredVariant } from './question-points.js';
import type { ResLocalsForPage } from './res-locals.js';

export function canCollectUnsavedSubmissions(locals: ResLocalsForPage<'instance-question'>) {
  return (
    idsEqual(locals.authn_user.id, locals.user.id) &&
    locals.authz_result.authorized_edit &&
    locals.authz_result.active &&
    !locals.authz_result.time_limit_expired &&
    locals.assessment_instance.open &&
    locals.instance_question.open &&
    locals.instance_question_info.question_access_mode !== 'read_only_lockpoint' &&
    (!locals.group_config?.has_roles || !!locals.group_role_permissions?.can_submit)
  );
}

const sql = loadSqlEquiv(import.meta.url);

export async function promoteUnsavedSubmission({
  assessment_id,
  unsaved_submission_id,
  revision,
  course,
  authn_user_id,
}: {
  assessment_id: string;
  unsaved_submission_id: string;
  revision: string;
  course: Course;
  authn_user_id: string;
}) {
  const draft = await selectOptionalUnsavedSubmissionForAssessment({
    unsaved_submission_id,
    assessment_id,
  });
  if (!draft) throw new HttpStatusError(404, 'Unsaved submission is no longer available');
  if (draft.revision !== revision) {
    throw new HttpStatusError(409, 'Unsaved work has changed. Preview it again before saving.');
  }
  if (draft.variant.broken_at !== null) {
    throw new HttpStatusError(400, 'This variant is broken. The draft has been kept.');
  }

  const { user_id, raw_submitted_answer, credit } = draft.unsaved_submission;
  const parsed = await parseSubmission(
    {
      variant_id: draft.variant.id,
      user_id,
      auth_user_id: authn_user_id,
      submitted_answer: raw_submitted_answer,
      credit,
    },
    draft.variant,
    draft.question,
    course,
  );
  if (parsed.workspaceFilesUnavailable || !parsed.gradable) {
    throw new HttpStatusError(
      400,
      'These answers could not be prepared for grading. The draft has been kept.',
    );
  }

  const { submission_id, variant } = await runInTransactionAsync(async () => {
    // Use the same lock order as a normal Save. A grade or capture may have arrived during parse.
    await lockVariant({ variant_id: draft.variant.id });
    if (!(await canGradeRecoveredVariant(draft.variant.id))) {
      throw new HttpStatusError(
        400,
        'This variant has been replaced or has no grading attempts left. The draft has been kept.',
      );
    }
    if (
      !(await deleteUnsavedSubmissionRevision({
        instance_question_id: draft.unsaved_submission.instance_question_id,
        user_id,
        variant_id: draft.variant.id,
        revision,
      }))
    ) {
      throw new HttpStatusError(
        409,
        'Unsaved work has changed or was discarded. Reload the page before saving.',
      );
    }
    return await insertParsedSubmission({
      ...parsed,
      instructorRecovery: { capturedAt: draft.unsaved_submission.updated_at },
    });
  });

  try {
    // External grading must be able to read the committed submission.
    await gradeVariant({
      variant,
      check_submission_id: submission_id,
      question: draft.question,
      variant_course: course,
      user_id,
      authn_user_id,
      ignoreGradeRateLimit: true,
      ignoreRealTimeGradingDisabled: true,
    });
    const gradingFailed = await queryScalar(
      sql.submission_grading_failed,
      { submission_id },
      z.boolean(),
    );
    return { submission_id, gradingFailed };
  } catch (err) {
    logger.error('Error grading a recovered submission', { submission_id, err });
    Sentry.captureException(err, { tags: { 'submission.id': submission_id } });
    return { submission_id, gradingFailed: true };
  }
}

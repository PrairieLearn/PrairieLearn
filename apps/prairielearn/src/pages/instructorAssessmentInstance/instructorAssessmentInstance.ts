import { pipeline } from 'node:stream/promises';

import { Router } from 'express';
import { z } from 'zod';

import { stringifyStream } from '@prairielearn/csv';
import { HttpStatusError } from '@prairielearn/error';
import { formatDateISO } from '@prairielearn/formatter';
import * as sqldb from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema, parseRequest } from '@prairielearn/zod';

import {
  type InstanceLogEntry,
  selectAssessmentInstanceLog,
  selectAssessmentInstanceLogCursor,
  setAssessmentInstancePoints,
  setAssessmentInstanceScore,
} from '../../lib/assessment.js';
import { extractPageContext } from '../../lib/client/page-context.js';
import { StaffUnsavedSubmissionMetadataSchema } from '../../lib/client/safe-db-types.js';
import { getAssessmentTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { features } from '../../lib/features/index.js';
import * as ltiOutcomes from '../../lib/ltiOutcomes.js';
import { updateInstanceQuestionScore } from '../../lib/manualGrading.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../lib/res-locals.js';
import { assessmentFilenamePrefix, sanitizeString } from '../../lib/sanitize-name.js';
import { renderUnsavedSubmissionPreview } from '../../lib/unsaved-submission-preview.js';
import { createAuthzMiddleware } from '../../middlewares/authzHelper.js';
import {
  selectOptionalUnsavedSubmissionForAssessment,
  selectUnsavedSubmissionsForAssessmentInstance,
} from '../../models/unsaved-submission.js';
import { resetVariantsForInstanceQuestion } from '../../models/variant.js';
import { getAssessmentInstanceTimeFields } from '../../trpc/assessment/assessment-instances.js';
import type { AssessmentInstanceActionRow } from '../instructorAssessmentInstances/instructorAssessmentInstances.types.js';

import {
  AssessmentInstanceStatsSchema,
  InstanceQuestionRowSchema,
  InstructorAssessmentInstance,
} from './instructorAssessmentInstance.html.js';

const router = Router();
const sql = sqldb.loadSqlEquiv(import.meta.url);
const PreviewRequestSchemas = {
  params: z.object({ unsaved_submission_id: IdSchema }),
  query: z.object({ revision: z.string().min(1) }),
};

function makeLogCsvFilename(locals: ResLocalsForPage<'assessment-instance'>) {
  return (
    assessmentFilenamePrefix(
      locals.assessment,
      locals.assessment_set,
      locals.course_instance,
      locals.course,
    ) +
    sanitizeString(locals.instance_group?.name ?? locals.instance_user?.uid ?? 'unknown') +
    '_' +
    locals.assessment_instance.number +
    '_' +
    'log.csv'
  );
}

router.get(
  '/',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_view'],
    unauthorizedUsers: 'block',
  }),
  typedAsyncHandler<'assessment-instance'>(async (req, res) => {
    const { assessment, authn_user, course_instance } = extractPageContext(res.locals, {
      pageType: 'assessment',
      accessType: 'instructor',
    });
    const logCsvFilename = makeLogCsvFilename(res.locals);
    const recoveryEnabled = await features.enabledFromLocals('unsaved-submissions-ui', res.locals);
    const canPromoteUnsavedSubmissions =
      recoveryEnabled &&
      res.locals.authz_data.has_course_instance_permission_edit &&
      (await features.enabledFromLocals('unsaved-submissions-instructor-promotion', res.locals));
    const [
      assessment_instance_stats,
      instance_questions,
      assessmentInstanceLog,
      unsavedSubmissions,
    ] = await Promise.all([
      sqldb.queryRows(
        sql.assessment_instance_stats,
        { assessment_instance_id: res.locals.assessment_instance.id },
        AssessmentInstanceStatsSchema,
      ),
      sqldb.queryRows(
        sql.select_instance_questions,
        { assessment_instance_id: res.locals.assessment_instance.id },
        InstanceQuestionRowSchema,
      ),
      selectAssessmentInstanceLog(res.locals.assessment_instance.id, false),
      recoveryEnabled
        ? selectUnsavedSubmissionsForAssessmentInstance({
            assessment_instance_id: res.locals.assessment_instance.id,
            assessment_id: assessment.id,
          }).then((drafts) =>
            drafts.map((draft) => StaffUnsavedSubmissionMetadataSchema.parse(draft)),
          )
        : null,
    ]);

    const actionRow: AssessmentInstanceActionRow = {
      assessment_instance: {
        id: res.locals.assessment_instance.id,
        open: res.locals.assessment_instance.open,
        date: res.locals.assessment_instance.date,
      },
      ...getAssessmentInstanceTimeFields(res.locals.assessment_instance),
    };
    const trpcCsrfToken = generatePrefixCsrfToken(
      {
        url: getAssessmentTrpcUrl({
          courseInstanceId: course_instance.id,
          assessmentId: assessment.id,
        }),
        authn_user_id: authn_user.id,
      },
      config.secretKey,
    );

    res.send(
      InstructorAssessmentInstance({
        resLocals: res.locals,
        logCsvFilename,
        assessment_instance_stats,
        instance_questions,
        assessmentInstanceLog,
        actionRow,
        trpcCsrfToken,
        unsavedSubmissions,
        canPromoteUnsavedSubmissions,
      }),
    );
  }),
);

router.get(
  '/unsaved_submission/:unsaved_submission_id',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_view'],
    unauthorizedUsers: 'block',
  }),
  typedAsyncHandler<'assessment-instance'>(async (req, res) => {
    const { params, query } = parseRequest(req, PreviewRequestSchemas);
    if (!(await features.enabledFromLocals('unsaved-submissions-ui', res.locals))) {
      throw new HttpStatusError(403, 'Unsaved submissions are not available');
    }
    const draftData = await selectOptionalUnsavedSubmissionForAssessment({
      unsaved_submission_id: params.unsaved_submission_id,
      assessment_id: res.locals.assessment.id,
    });
    if (!draftData || draftData.assessment_instance_id !== res.locals.assessment_instance.id) {
      throw new HttpStatusError(404, 'Unsaved submission is no longer available');
    }
    if (draftData.revision !== query.revision) {
      throw new HttpStatusError(
        409,
        'Unsaved work has changed. Reload drafts to review the latest work.',
      );
    }
    // Isolate question content even when this document is opened outside its preview frame.
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-downloads",
    );
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send((await renderUnsavedSubmissionPreview({ draftData, locals: res.locals })).toString());
  }),
);

router.get(
  '/:filename',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_view'],
    unauthorizedUsers: 'block',
  }),
  typedAsyncHandler<'assessment-instance'>(async (req, res) => {
    if (req.params.filename === makeLogCsvFilename(res.locals)) {
      const cursor = await selectAssessmentInstanceLogCursor(
        res.locals.assessment_instance.id,
        false,
      );
      const fingerprintNumbers = new Map();
      let i = 1;
      const stringifier = stringifyStream<InstanceLogEntry>({
        header: true,
        columns: [
          'Time',
          'Auth user',
          'Fingerprint',
          'IP Address',
          'Event',
          'Instructor question',
          'Student question',
          'Data',
        ],
        transform(record) {
          if (record.client_fingerprint) {
            if (!fingerprintNumbers.get(record.client_fingerprint.id)) {
              fingerprintNumbers.set(record.client_fingerprint.id, i);
              i++;
            }
          }
          return [
            formatDateISO(record.event_date, res.locals.course_instance.display_timezone),
            record.auth_user_uid,
            fingerprintNumbers.get(record.client_fingerprint?.id) ?? null,
            record.client_fingerprint?.ip_address ?? null,
            record.event_name,
            record.instructor_question_number == null
              ? null
              : 'I-' + record.instructor_question_number + ' (' + record.qid + ')',
            record.student_question_number == null
              ? null
              : 'S-' +
                record.student_question_number +
                (record.variant_number == null ? '' : '#' + record.variant_number),
            record.data == null ? null : JSON.stringify(record.data),
          ];
        },
      });

      res.attachment(req.params.filename);
      await pipeline(cursor.stream(1), stringifier, res);
    } else {
      throw new HttpStatusError(404, 'Unknown filename: ' + req.params.filename);
    }
  }),
);

router.post(
  '/',
  typedAsyncHandler<'assessment-instance'>(async (req, res) => {
    if (!res.locals.authz_data.has_course_instance_permission_edit) {
      throw new HttpStatusError(403, 'Access denied (must be a student data editor)');
    }
    // TODO: parse req.body with Zod

    if (req.body.__action === 'edit_total_points') {
      await setAssessmentInstancePoints(
        res.locals.assessment_instance.id,
        req.body.points,
        res.locals.authn_user.id,
      );
      await ltiOutcomes.updateScore(res.locals.assessment_instance.id);
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'edit_total_score_perc') {
      await setAssessmentInstanceScore(
        res.locals.assessment_instance.id,
        req.body.score_perc,
        res.locals.authn_user.id,
      );
      await ltiOutcomes.updateScore(res.locals.assessment_instance.id);
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'edit_question_points') {
      const { modified_at_conflict, grading_job_id } = await updateInstanceQuestionScore({
        assessment: res.locals.assessment,
        instance_question_id: req.body.instance_question_id,
        submission_id: null,
        check_modified_at: req.body.modified_at ? new Date(req.body.modified_at) : null,
        score: {
          points: req.body.points,
          manual_points: req.body.manual_points,
          auto_points: req.body.auto_points,
          score_perc: req.body.score_perc,
        },
        authn_user_id: res.locals.authn_user.id,
      });
      if (modified_at_conflict) {
        return res.redirect(
          `${res.locals.urlPrefix}/assessment/${res.locals.assessment.id}/manual_grading/instance_question/${req.body.instance_question_id}?conflict_grading_job_id=${grading_job_id}`,
        );
      }
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'reset_question_variants') {
      if (res.locals.assessment.type === 'Exam') {
        // See https://github.com/PrairieLearn/PrairieLearn/issues/12977
        throw new HttpStatusError(403, 'Cannot reset variants for Exam assessments');
      }

      await resetVariantsForInstanceQuestion({
        assessment_instance_id: res.locals.assessment_instance.id,
        unsafe_instance_question_id: req.body.unsafe_instance_question_id,
        authn_user_id: res.locals.authn_user.id,
      });
      res.redirect(req.originalUrl);
    } else {
      throw new HttpStatusError(400, `unknown __action: ${req.body.__action}`);
    }
  }),
);

export default router;

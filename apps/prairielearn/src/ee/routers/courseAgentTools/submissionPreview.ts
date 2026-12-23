import { Router } from 'express';
import { z } from 'zod';

import type { SubmissionPreviewResponse } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryOptionalRow, queryOptionalScalar } from '@prairielearn/postgres';
import {
  IdSchema,
  parseRequestBody,
  parseRequestParams,
  parseRequestQuery,
} from '@prairielearn/zod';

import {
  type CourseInstancePageAuthzData,
  CourseInstancePageAuthzDataSchema,
  hasRole,
} from '../../../lib/authz-data-lib.js';
import {
  AssessmentInstanceSchema,
  AssessmentQuestionSchema,
  AssessmentSchema,
  CourseInstanceSchema,
  InstanceQuestionSchema,
  QuestionSchema,
  type User,
} from '../../../lib/db-types.js';
import { getAndRenderVariant } from '../../../lib/question-render.js';
import { generateCsrfToken } from '../../../middlewares/csrfToken.js';
import { buildCourseAgentOwnerAuthz } from '../../lib/course-agent/access.js';

import { type CourseAgentToolsLocals, toolsAsyncHandler } from './async-handler.js';
import { CourseAgentPreview } from './preview.html.js';
import { mountQuestionFiles } from './question-files.js';

const sql = loadSqlEquiv(import.meta.url);

const RenderContextSchema = z.object({
  course_instance: CourseInstanceSchema,
  assessment: AssessmentSchema,
  assessment_instance: AssessmentInstanceSchema,
  assessment_question: AssessmentQuestionSchema,
  instance_question: InstanceQuestionSchema,
  question: QuestionSchema,
});

interface SubmissionPreviewLocals
  extends Omit<CourseAgentToolsLocals, 'authz_data'>, z.infer<typeof RenderContextSchema> {
  user: User;
  is_administrator: boolean;
  authz_data: CourseInstancePageAuthzData;
  urlPrefix: string;
  __csrf_token: string;
}

const PreviewSubmissionBodySchema = z.object({
  instance_question_id: IdSchema.optional(),
  submission_id: IdSchema.optional(),
});

const InstanceQuestionParamsSchema = z.object({
  course_id: IdSchema,
  instance_question_id: IdSchema,
});

const PreviewQuerySchema = z.object({ submission_id: IdSchema });

const SubmissionLocationSchema = z.object({ instance_question_id: IdSchema, variant_id: IdSchema });

async function selectOptionalSubmissionLocation(submission_id: string) {
  return await queryOptionalRow(
    sql.select_submission_location,
    { submission_id },
    SubmissionLocationSchema,
  );
}

/** Loads a student's question if `user` may see student data in its course instance. */
async function selectAndAuthzRenderContext({
  user,
  course_id,
  instance_question_id,
}: {
  user: User;
  course_id: string;
  instance_question_id: string;
}) {
  const context = await queryOptionalRow(
    sql.select_instance_question_render_context,
    { course_id, instance_question_id },
    RenderContextSchema,
  );
  if (!context) return null;
  const owner = await buildCourseAgentOwnerAuthz({
    user,
    course_id,
    course_instance_id: context.course_instance.id,
  });
  if (!owner) throw new HttpStatusError(403, 'You do not have access to this course.');
  const authz_data = CourseInstancePageAuthzDataSchema.parse(owner.authz_data);
  if (!hasRole(authz_data, ['Student Data Viewer'])) {
    throw new HttpStatusError(
      403,
      `Viewing student submissions requires Student Data Viewer access in "${context.course_instance.short_name}".`,
    );
  }
  return { ...context, authz_data };
}

const router = Router({ mergeParams: true });

router.post(
  '/preview_submission',
  toolsAsyncHandler(async (req, res) => {
    const body = parseRequestBody(req, PreviewSubmissionBodySchema);
    if ((body.instance_question_id === undefined) === (body.submission_id === undefined)) {
      throw new HttpStatusError(
        400,
        'Give either instance_question_id or submission_id, not both.',
      );
    }
    const instance_question_id =
      body.instance_question_id ??
      (body.submission_id
        ? (await selectOptionalSubmissionLocation(body.submission_id))?.instance_question_id
        : undefined);
    const context = instance_question_id
      ? await selectAndAuthzRenderContext({
          user: res.locals.authn_user,
          course_id: res.locals.course.id,
          instance_question_id,
        })
      : null;
    if (!context) {
      const target = body.submission_id
        ? `student submission with ID ${body.submission_id}`
        : `instance question with ID ${body.instance_question_id}`;
      throw new HttpStatusError(
        404,
        `This course has no ${target}, or its question or assessment was deleted.`,
      );
    }

    const submission_id =
      body.submission_id ??
      (await queryOptionalScalar(
        sql.select_latest_submission_id,
        { instance_question_id: context.instance_question.id },
        IdSchema,
      ));
    if (!submission_id) {
      throw new HttpStatusError(
        400,
        `Instance question ${context.instance_question.id} has no student submission to preview.`,
      );
    }

    const response: SubmissionPreviewResponse = {
      courseInstanceShortName: context.course_instance.short_name,
      assessmentTid: context.assessment.tid,
      qid: context.question.qid,
      title: context.question.title,
      instanceQuestionId: context.instance_question.id,
      submissionId: submission_id,
      previewPath: `/pl/course/${res.locals.course.id}/course_agent/tools/preview/instance_question/${context.instance_question.id}?submission_id=${submission_id}`,
    };
    res.json(response);
  }),
);

const instanceQuestionRouter = Router({ mergeParams: true });

instanceQuestionRouter.use(
  toolsAsyncHandler<SubmissionPreviewLocals>(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpStatusError(405, 'Student submission previews are read-only.');
    }
    const { course_id, instance_question_id } = parseRequestParams(
      req,
      InstanceQuestionParamsSchema,
    );
    const context = await selectAndAuthzRenderContext({
      user: res.locals.authn_user,
      course_id,
      instance_question_id,
    });
    if (!context) throw new HttpStatusError(404, 'Not found.');
    Object.assign(res.locals, context);
    res.locals.user = res.locals.authn_user;
    res.locals.is_administrator = false;
    res.locals.urlPrefix = `/pl/course/${res.locals.course.id}/course_agent/tools/preview`;
    res.locals.__csrf_token = generateCsrfToken({
      url: req.originalUrl,
      authnUserId: res.locals.authn_user.id,
    });
    next();
  }),
);

instanceQuestionRouter.get(
  '/',
  toolsAsyncHandler<SubmissionPreviewLocals>(async (req, res) => {
    const { submission_id } = parseRequestQuery(req, PreviewQuerySchema);
    const location = await selectOptionalSubmissionLocation(submission_id);
    if (location?.instance_question_id !== res.locals.instance_question.id) {
      throw new HttpStatusError(404, 'Submission not found for this instance question.');
    }
    await getAndRenderVariant(location.variant_id, null, res.locals, {
      questionRenderContext: 'manual_grading',
      onlySubmissionId: submission_id,
      hideIdentities: true,
    });
    res.send(
      CourseAgentPreview({
        resLocals: res.locals,
        pageTitle: 'Submission preview',
        questionContext: 'manual_grading',
      }),
    );
  }),
);

mountQuestionFiles(instanceQuestionRouter);

router.use('/preview/instance_question/:instance_question_id(\\d+)', instanceQuestionRouter);

export default router;

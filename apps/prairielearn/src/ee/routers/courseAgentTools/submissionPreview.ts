import { type RequestHandler, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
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
import { config } from '../../../lib/config.js';
import {
  type Assessment,
  type AssessmentInstance,
  AssessmentInstanceSchema,
  type AssessmentQuestion,
  AssessmentQuestionSchema,
  AssessmentSchema,
  type Course,
  type CourseInstance,
  CourseInstanceSchema,
  type InstanceQuestion,
  InstanceQuestionSchema,
  type Question,
  QuestionSchema,
  type User,
} from '../../../lib/db-types.js';
import { getAndRenderVariant, renderPanelsForSubmission } from '../../../lib/question-render.js';
import type { ResLocalsQuestionRenderAdded } from '../../../lib/question-render.types.js';
import { generateCsrfToken } from '../../../middlewares/csrfToken.js';
import { selectAndAuthzVariant } from '../../../models/variant.js';
import clientFilesCourse from '../../../pages/clientFilesCourse/clientFilesCourse.js';
import clientFilesQuestion from '../../../pages/clientFilesQuestion/clientFilesQuestion.js';
import generatedFilesQuestion from '../../../pages/generatedFilesQuestion/generatedFilesQuestion.js';
import legacyQuestionFile from '../../../pages/legacyQuestionFile/legacyQuestionFile.js';
import legacyQuestionText from '../../../pages/legacyQuestionText/legacyQuestionText.js';
import submissionFile from '../../../pages/submissionFile/submissionFile.js';
import { buildCourseAgentOwnerAuthz } from '../../lib/course-agent/access.js';

import { CourseAgentSubmissionPreview } from './submissionPreview.html.js';

const sql = loadSqlEquiv(import.meta.url);

interface SubmissionPreviewLocalsBase {
  authn_user: User;
  user: User;
  is_administrator: boolean;
  course: Course;
  course_instance: CourseInstance;
  assessment: Assessment;
  assessment_instance: AssessmentInstance;
  assessment_question: AssessmentQuestion;
  instance_question: InstanceQuestion;
  question: Question;
  authz_data: CourseInstancePageAuthzData;
  urlPrefix: string;
  __csrf_token: string;
}

type SubmissionPreviewLocals = SubmissionPreviewLocalsBase & Partial<ResLocalsQuestionRenderAdded>;

function stripRenderedStudentPii(locals: SubmissionPreviewLocals) {
  if (locals.issues) {
    locals.issues = locals.issues.map((issue) => ({
      ...issue,
      user_uid: null,
      user_name: null,
      user_email: null,
    }));
  }
  if (locals.submissions) {
    locals.submissions = locals.submissions.map((sub) => ({ ...sub, user_uid: null }));
  }
  if (locals.submission) {
    locals.submission = { ...locals.submission, user_uid: null };
  }
  if (locals.questionJsonBase64) {
    const parsed = JSON.parse(
      decodeURIComponent(Buffer.from(locals.questionJsonBase64, 'base64').toString('utf8')),
    ) as { submissions?: Record<string, unknown>[] | null };
    if (Array.isArray(parsed.submissions)) {
      parsed.submissions = parsed.submissions.map((sub) => ({ ...sub, user_uid: null }));
    }
    locals.questionJsonBase64 = Buffer.from(
      encodeURIComponent(JSON.stringify(parsed)),
      'utf8',
    ).toString('base64');
  }
}

function submissionPreviewAsyncHandler(
  handler: (
    ...args: Parameters<
      RequestHandler<core.ParamsDictionary, any, any, core.Query, SubmissionPreviewLocals>
    >
  ) => void | Promise<void>,
) {
  return asyncHandler(
    handler as RequestHandler<core.ParamsDictionary, any, any, core.Query, Record<string, any>>,
  );
}

const PreviewSubmissionBodySchema = z
  .strictObject({
    instance_question_id: IdSchema.optional(),
    submission_id: IdSchema.optional(),
  })
  .check((ctx) => {
    if (
      (ctx.value.instance_question_id !== undefined) ===
      (ctx.value.submission_id !== undefined)
    ) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['instance_question_id'],
        message: 'Provide either instance_question_id or submission_id, not both.',
      });
    }
  });

const SubmissionPreviewTargetRowSchema = z.object({
  course_instance_id: IdSchema,
  course_instance_short_name: z.string(),
  assessment_tid: z.string().nullable(),
  qid: z.string().nullable(),
  question_title: z.string().nullable(),
  instance_question_id: IdSchema,
  variant_id: IdSchema.nullable(),
  submission_id: IdSchema.nullable(),
});

const RenderContextRowSchema = z.object({
  course_instance: CourseInstanceSchema,
  assessment: AssessmentSchema,
  assessment_instance: AssessmentInstanceSchema,
  assessment_question: AssessmentQuestionSchema,
  instance_question: InstanceQuestionSchema,
  question: QuestionSchema,
});

const InstanceQuestionParamsSchema = z.object({
  course_id: IdSchema,
  instance_question_id: IdSchema,
});

const SubmissionPanelsParamsSchema = z.object({
  course_id: IdSchema,
  instance_question_id: IdSchema,
  unsafe_variant_id: IdSchema,
  unsafe_submission_id: IdSchema,
});

const SubmissionPreviewQuerySchema = z.object({
  variant_id: IdSchema.optional(),
  submission_id: IdSchema.optional(),
});

async function requireStudentDataViewerAuthz({
  user,
  course_id,
  course_instance_id,
  course_instance_short_name,
}: {
  user: User;
  course_id: string;
  course_instance_id: string;
  course_instance_short_name: string;
}): Promise<CourseInstancePageAuthzData> {
  const owner = await buildCourseAgentOwnerAuthz({ user, course_id, course_instance_id });
  if (!owner) throw new HttpStatusError(403, 'You do not have access to this course.');
  const authzData = CourseInstancePageAuthzDataSchema.parse(owner.authz_data);
  if (!hasRole(authzData, ['Student Data Viewer'])) {
    throw new HttpStatusError(
      403,
      `Viewing student submissions requires Student Data Viewer access in "${course_instance_short_name}".`,
    );
  }
  return authzData;
}

const router = Router({ mergeParams: true });

router.post(
  '/preview_submission',
  asyncHandler(async (req, res) => {
    const body = parseRequestBody(req, PreviewSubmissionBodySchema);
    const target = body.submission_id
      ? await queryOptionalRow(
          sql.select_submission_preview_by_submission_id,
          { course_id: res.locals.course.id, submission_id: body.submission_id },
          SubmissionPreviewTargetRowSchema,
        )
      : await queryOptionalRow(
          sql.select_submission_preview_by_instance_question_id,
          { course_id: res.locals.course.id, instance_question_id: body.instance_question_id },
          SubmissionPreviewTargetRowSchema,
        );

    if (!target) {
      throw new HttpStatusError(
        404,
        body.submission_id
          ? `This course has no student submission with ID ${body.submission_id}.`
          : `This course has no instance question with ID ${body.instance_question_id}.`,
      );
    }

    await requireStudentDataViewerAuthz({
      user: res.locals.authn_user,
      course_id: res.locals.course.id,
      course_instance_id: target.course_instance_id,
      course_instance_short_name: target.course_instance_short_name,
    });

    if (!target.variant_id || !target.submission_id) {
      throw new HttpStatusError(
        400,
        `Instance question ${target.instance_question_id} has no student submission to preview.`,
      );
    }

    const search = new URLSearchParams({
      variant_id: target.variant_id,
      submission_id: target.submission_id,
    });
    const response: SubmissionPreviewResponse = {
      courseInstanceShortName: target.course_instance_short_name,
      assessmentTid: target.assessment_tid,
      qid: target.qid,
      title: target.question_title,
      instanceQuestionId: target.instance_question_id,
      variantId: target.variant_id,
      submissionId: target.submission_id,
      previewPath: `/pl/course/${res.locals.course.id}/course_agent/tools/preview/instance_question/${target.instance_question_id}?${search.toString()}`,
      assetsPrefix: config.assetsPrefix,
    };
    res.json(response);
  }),
);

const instanceQuestionRouter = Router({ mergeParams: true });

instanceQuestionRouter.use(
  submissionPreviewAsyncHandler(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpStatusError(405, 'Student submission previews are read-only.');
    }
    const { course_id, instance_question_id } = parseRequestParams(
      req,
      InstanceQuestionParamsSchema,
    );
    const context = await queryOptionalRow(
      sql.select_instance_question_render_context,
      { course_id, instance_question_id },
      RenderContextRowSchema,
    );
    if (!context) throw new HttpStatusError(404, 'Not found.');

    const authzData = await requireStudentDataViewerAuthz({
      user: res.locals.authn_user,
      course_id,
      course_instance_id: context.course_instance.id,
      course_instance_short_name: context.course_instance.short_name,
    });

    res.locals.course_instance = context.course_instance;
    res.locals.assessment = context.assessment;
    res.locals.assessment_instance = context.assessment_instance;
    res.locals.assessment_question = context.assessment_question;
    res.locals.instance_question = context.instance_question;
    res.locals.question = context.question;
    res.locals.authz_data = authzData;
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
  submissionPreviewAsyncHandler(async (req, res) => {
    const query = parseRequestQuery(req, SubmissionPreviewQuerySchema);
    const variantId = runVariantLookup();
    async function runVariantLookup() {
      if (query.submission_id) {
        const matched = await queryOptionalScalar(
          sql.select_variant_for_instance_question_submission,
          {
            instance_question_id: res.locals.instance_question.id,
            submission_id: query.submission_id,
          },
          IdSchema,
        );
        if (!matched) {
          throw new HttpStatusError(404, 'Submission not found for this instance question.');
        }
        return matched;
      }
      if (query.variant_id) return query.variant_id;
      const latest = await queryOptionalScalar(
        sql.select_variant_for_instance_question_submission,
        {
          instance_question_id: res.locals.instance_question.id,
          submission_id: null,
        },
        IdSchema,
      );
      if (!latest) {
        throw new HttpStatusError(404, 'Instance question does not have a gradable submission.');
      }
      return latest;
    }

    await getAndRenderVariant(await variantId, null, res.locals, {
      questionRenderContext: 'manual_grading',
    });
    stripRenderedStudentPii(res.locals);
    res.send(
      CourseAgentSubmissionPreview({
        resLocals: res.locals,
        targetSubmissionId: query.submission_id ?? null,
      }),
    );
  }),
);

const renderSubmissionPanelsHandler = submissionPreviewAsyncHandler(async (req, res) => {
  const params = parseRequestParams(req, SubmissionPanelsParamsSchema);
  const variant = await selectAndAuthzVariant({
    unsafe_variant_id: params.unsafe_variant_id,
    variant_course: res.locals.course,
    question_id: res.locals.question.id,
    course_instance_id: res.locals.course_instance.id,
    instance_question_id: res.locals.instance_question.id,
    authz_data: res.locals.authz_data,
    authn_user: res.locals.authn_user,
    user: res.locals.user,
    is_administrator: false,
  });
  const panels = await renderPanelsForSubmission({
    unsafe_submission_id: params.unsafe_submission_id,
    course: res.locals.course,
    question: res.locals.question,
    instance_question: res.locals.instance_question,
    variant,
    user: res.locals.user,
    authn_user: res.locals.authn_user,
    urlPrefix: res.locals.urlPrefix,
    questionContext: 'manual_grading',
    questionRenderContext: 'manual_grading',
    authorizedEdit: false,
    renderScorePanels: false,
    groupRolePermissions: null,
  });
  res.json(panels);
});

instanceQuestionRouter.get(
  '/variant/:unsafe_variant_id(\\d+)/submission/:unsafe_submission_id(\\d+)',
  renderSubmissionPanelsHandler,
);
instanceQuestionRouter.use('/clientFilesCourse', clientFilesCourse);
instanceQuestionRouter.use('/clientFilesQuestion', clientFilesQuestion());
instanceQuestionRouter.use('/generatedFilesQuestion', generatedFilesQuestion());
instanceQuestionRouter.use('/submission/:unsafe_submission_id(\\d+)/file', submissionFile());
instanceQuestionRouter.use('/file', legacyQuestionFile);
instanceQuestionRouter.use('/text', legacyQuestionText);

router.use('/preview/instance_question/:instance_question_id(\\d+)', instanceQuestionRouter);
router.use(
  '/preview/assessment/:assessment_id(\\d+)/manual_grading/instance_question/:instance_question_id(\\d+)',
  instanceQuestionRouter,
);

export default router;

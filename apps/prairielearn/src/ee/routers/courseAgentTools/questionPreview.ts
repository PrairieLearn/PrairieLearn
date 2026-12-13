import * as path from 'node:path';

import { type Request, type RequestHandler, type Response, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
import fs from 'fs-extra';
import { z } from 'zod';

import {
  type QuestionPreviewResponse,
  normalizeQuestionQid,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import {
  IdSchema,
  parseRequestBody,
  parseRequestParams,
  parseRequestQuery,
} from '@prairielearn/zod';

import type { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import { ensureChunksForCourseAsync, getRuntimeDirectoryForCourse } from '../../../lib/chunks.js';
import { config } from '../../../lib/config.js';
import type { Course, Question, Topic, User, Variant } from '../../../lib/db-types.js';
import { idsEqual } from '../../../lib/id.js';
import { lintQuestionHtml } from '../../../lib/question-html-linter.js';
import { getAndRenderVariant, renderPanelsForSubmission } from '../../../lib/question-render.js';
import { processSubmission } from '../../../lib/question-submission.js';
import { generateCsrfToken } from '../../../middlewares/csrfToken.js';
import { selectAndAuthzInstructorQuestion } from '../../../middlewares/selectAndAuthzInstructorQuestion.js';
import { selectOptionalQuestionByQid } from '../../../models/question.js';
import { selectOptionalSubmissionById } from '../../../models/submission.js';
import { selectAndAuthzVariant } from '../../../models/variant.js';
import clientFilesCourse from '../../../pages/clientFilesCourse/clientFilesCourse.js';
import clientFilesQuestion from '../../../pages/clientFilesQuestion/clientFilesQuestion.js';
import elementExtensionFiles from '../../../pages/elementExtensionFiles/elementExtensionFiles.js';
import elementFiles from '../../../pages/elementFiles/elementFiles.js';
import generatedFilesQuestion from '../../../pages/generatedFilesQuestion/generatedFilesQuestion.js';
import legacyQuestionFile from '../../../pages/legacyQuestionFile/legacyQuestionFile.js';
import legacyQuestionText from '../../../pages/legacyQuestionText/legacyQuestionText.js';
import submissionFile from '../../../pages/submissionFile/submissionFile.js';

import { CourseAgentQuestionPreview } from './questionPreview.html.js';

interface QuestionPreviewLocals {
  authn_user: User;
  user: User;
  is_administrator: boolean;
  course: Course;
  authz_data: z.infer<typeof CoursePageAuthzDataSchema>;
  question: Question;
  topic: Topic;
  open_issue_count: number;
  urlPrefix: string;
  __csrf_token: string;
}

function previewAsyncHandler(
  handler: (
    ...args: Parameters<
      RequestHandler<core.ParamsDictionary, any, any, core.Query, QuestionPreviewLocals>
    >
  ) => void | Promise<void>,
) {
  return asyncHandler(
    handler as RequestHandler<core.ParamsDictionary, any, any, core.Query, Record<string, any>>,
  );
}

const router = Router({ mergeParams: true });

const PreviewQuestionBodySchema = z.object({
  question: z.string().trim().min(1).max(500),
});

const QuestionParamsSchema = z.object({
  course_id: IdSchema,
  question_id: IdSchema,
});

const VariantRouteParamsSchema = z.object({
  course_id: IdSchema,
  question_id: IdSchema,
  unsafe_variant_id: IdSchema,
});

const SubmissionRouteParamsSchema = z.object({
  course_id: IdSchema,
  question_id: IdSchema,
  unsafe_submission_id: IdSchema,
});

const SubmissionPanelsParamsSchema = z.object({
  course_id: IdSchema,
  question_id: IdSchema,
  unsafe_variant_id: IdSchema,
  unsafe_submission_id: IdSchema,
});

const PreviewQuerySchema = z.object({
  variant_id: IdSchema.optional(),
  variant_seed: z.string().optional(),
});

const PreviewPostBodySchema = z.looseObject({
  __action: z.enum(['grade', 'save']),
});

const CalculationPostDataSchema = z.object({
  variant: z.object({ id: IdSchema }),
});

/** Restricts preview routes to standalone instructor preview variants owned by `authn_user`. */
async function selectAndAuthzAgentPreviewVariant(
  res: Response<any, QuestionPreviewLocals>,
  unsafeVariantId: string,
): Promise<Variant> {
  const variant = await selectAndAuthzVariant({
    unsafe_variant_id: unsafeVariantId,
    variant_course: res.locals.course,
    question_id: res.locals.question.id,
    authz_data: res.locals.authz_data,
    authn_user: res.locals.authn_user,
    user: res.locals.user,
    is_administrator: false,
  });
  if (
    variant.instance_question_id != null ||
    variant.course_instance_id != null ||
    variant.user_id == null ||
    !idsEqual(variant.user_id, res.locals.authn_user.id)
  ) {
    throw new HttpStatusError(403, 'Access denied.');
  }
  return variant;
}

function extractSubmittedVariantId(req: Request, questionType: Question['type']): string {
  if (questionType === 'Freeform') {
    const parsed = IdSchema.safeParse(req.body?.__variant_id);
    if (!parsed.success) throw new HttpStatusError(400, 'Missing or invalid __variant_id.');
    return parsed.data;
  }
  if (typeof req.body?.postData !== 'string') {
    throw new HttpStatusError(400, 'No postData');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(req.body.postData);
  } catch {
    throw new HttpStatusError(400, 'JSON parse failed on body.postData');
  }
  const parsed = CalculationPostDataSchema.safeParse(raw);
  if (!parsed.success) throw new HttpStatusError(400, 'Missing or invalid variant ID in postData.');
  return parsed.data.variant.id;
}

router.post(
  '/preview_question',
  asyncHandler(async (req, res) => {
    const body = parseRequestBody(req, PreviewQuestionBodySchema);
    const qid = normalizeQuestionQid(body.question);
    if (!qid) {
      throw new HttpStatusError(400, 'Provide a question directory path under questions/.');
    }

    const question = await selectOptionalQuestionByQid({
      qid,
      course_id: res.locals.course.id,
    });
    if (!question?.qid) {
      throw new HttpStatusError(
        404,
        `This course has no synced question named "${qid}". If you just created it, save and sync the changes first.`,
      );
    }

    const diagnostics: QuestionPreviewResponse['diagnostics'] = [];
    if (question.type === 'Freeform' && question.directory) {
      await ensureChunksForCourseAsync(res.locals.course.id, {
        type: 'question',
        questionId: question.id,
      });
      const htmlPath = path.join(
        getRuntimeDirectoryForCourse(res.locals.course),
        'questions',
        question.directory,
        'question.html',
      );
      if (await fs.pathExists(htmlPath)) {
        const questionHtml = await fs.readFile(htmlPath, 'utf8');
        for (const d of await lintQuestionHtml(questionHtml)) {
          diagnostics.push({
            line: d.line,
            column: d.column,
            severity: d.severity,
            message: d.message,
          });
        }
      }
    }

    const response: QuestionPreviewResponse = {
      questionId: question.id,
      qid: question.qid,
      title: question.title,
      previewPath: `/pl/course/${res.locals.course.id}/course_agent/tools/question/${question.id}/preview`,
      assetsPrefix: config.assetsPrefix,
      commitHash: res.locals.course.commit_hash,
      syncErrors: question.sync_errors,
      syncWarnings: question.sync_warnings,
      diagnostics,
    };
    res.json(response);
  }),
);

router.use(
  '/sharedElements/course/:producing_course_id(\\d+)/cacheableElements/:cachebuster',
  elementFiles(),
);
router.use('/sharedElements/course/:producing_course_id(\\d+)/elements', elementFiles());
router.use('/cacheableElements/:cachebuster', elementFiles());
router.use('/cacheableElementExtensions/:cachebuster', elementExtensionFiles);
router.use('/elements', elementFiles());
router.use('/elementExtensions', elementExtensionFiles);
router.use('/clientFilesCourse', clientFilesCourse);

const questionRouter = Router({ mergeParams: true });

questionRouter.use(
  asyncHandler(async (req, res, next) => {
    parseRequestParams(req, QuestionParamsSchema);
    res.locals.user = res.locals.authn_user;
    res.locals.is_administrator = false;
    res.locals.urlPrefix = `/pl/course/${res.locals.course.id}/course_agent/tools`;
    res.locals.__csrf_token = generateCsrfToken({
      url: req.originalUrl,
      authnUserId: res.locals.authn_user.id,
    });
    await selectAndAuthzInstructorQuestion(req, res);
    if (!idsEqual(res.locals.question.course_id, res.locals.course.id)) {
      throw new HttpStatusError(404, 'Not found.');
    }
    next();
  }),
);

questionRouter.get(
  '/preview',
  previewAsyncHandler(async (req, res) => {
    const query = parseRequestQuery(req, PreviewQuerySchema);
    if (query.variant_id) {
      await selectAndAuthzAgentPreviewVariant(res, query.variant_id);
    }
    await getAndRenderVariant(query.variant_id ?? null, query.variant_seed ?? null, res.locals);
    res.send(CourseAgentQuestionPreview({ resLocals: res.locals }));
  }),
);

questionRouter.post(
  '/preview',
  previewAsyncHandler(async (req, res) => {
    parseRequestBody(req, PreviewPostBodySchema);
    const unsafeVariantId = extractSubmittedVariantId(req, res.locals.question.type);
    await selectAndAuthzAgentPreviewVariant(res, unsafeVariantId);
    const variantId = await processSubmission(req, res);
    res.redirect(
      `${res.locals.urlPrefix}/question/${res.locals.question.id}/preview?variant_id=${variantId}`,
    );
  }),
);

questionRouter.get(
  '/preview/variant/:unsafe_variant_id(\\d+)/submission/:unsafe_submission_id(\\d+)',
  previewAsyncHandler(async (req, res) => {
    const params = parseRequestParams(req, SubmissionPanelsParamsSchema);
    const variant = await selectAndAuthzAgentPreviewVariant(res, params.unsafe_variant_id);
    const panels = await renderPanelsForSubmission({
      unsafe_submission_id: params.unsafe_submission_id,
      course: res.locals.course,
      question: res.locals.question,
      instance_question: null,
      variant,
      user: res.locals.user,
      authn_user: res.locals.authn_user,
      urlPrefix: res.locals.urlPrefix,
      questionContext: 'instructor',
      authorizedEdit: false,
      renderScorePanels: false,
      groupRolePermissions: null,
    });
    res.json(panels);
  }),
);

const requireAgentVariantParam = previewAsyncHandler(async (req, res, next) => {
  const params = parseRequestParams(req, VariantRouteParamsSchema);
  await selectAndAuthzAgentPreviewVariant(res, params.unsafe_variant_id);
  next();
});

const requireAgentSubmissionParam = previewAsyncHandler(async (req, res, next) => {
  const params = parseRequestParams(req, SubmissionRouteParamsSchema);
  const submission = await selectOptionalSubmissionById({
    submission_id: params.unsafe_submission_id,
  });
  if (!submission) throw new HttpStatusError(404, 'Not found.');
  await selectAndAuthzAgentPreviewVariant(res, submission.variant_id);
  next();
});

questionRouter.use('/clientFilesCourse', clientFilesCourse);
questionRouter.use('/clientFilesQuestion', clientFilesQuestion());
questionRouter.use(
  '/generatedFilesQuestion/variant/:unsafe_variant_id(\\d+)',
  requireAgentVariantParam,
);
questionRouter.use(
  '/generatedFilesQuestion/submission/:unsafe_submission_id(\\d+)',
  requireAgentSubmissionParam,
);
questionRouter.use('/generatedFilesQuestion', generatedFilesQuestion());
questionRouter.use(
  '/submission/:unsafe_submission_id(\\d+)/file',
  requireAgentSubmissionParam,
  submissionFile(),
);
questionRouter.use('/file', legacyQuestionFile);
questionRouter.use('/preview/file', legacyQuestionFile);
questionRouter.use('/text', legacyQuestionText);
questionRouter.use('/preview/text', legacyQuestionText);

router.use('/question/:question_id(\\d+)', questionRouter);

export default router;

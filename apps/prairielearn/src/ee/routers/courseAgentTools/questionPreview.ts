import * as path from 'node:path';

import { type RequestHandler, Router } from 'express';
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
import type { Course, Question, User } from '../../../lib/db-types.js';
import { lintQuestionHtml } from '../../../lib/question-html-linter.js';
import {
  getAndRenderVariant,
  renderPreviewSubmissionPanels,
} from '../../../lib/question-render.js';
import { processSubmission } from '../../../lib/question-submission.js';
import { generateCsrfToken } from '../../../middlewares/csrfToken.js';
import {
  selectLiveQuestionsByIdsAndCourseId,
  selectOptionalQuestionByQid,
} from '../../../models/question.js';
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
      previewPath: `/pl/course/${res.locals.course.id}/course_agent/tools/preview/question/${question.id}/preview`,
      assetsPrefix: config.assetsPrefix,
      syncErrors: question.sync_errors,
      syncWarnings: question.sync_warnings,
      diagnostics,
    };
    res.json(response);
  }),
);

const preview = Router({ mergeParams: true });
router.use('/preview', preview);
preview.use(
  '/sharedElements/course/:producing_course_id(\\d+)/cacheableElements/:cachebuster',
  elementFiles(),
);
preview.use('/sharedElements/course/:producing_course_id(\\d+)/elements', elementFiles());
preview.use('/cacheableElements/:cachebuster', elementFiles());
preview.use('/cacheableElementExtensions/:cachebuster', elementExtensionFiles);
preview.use('/elements', elementFiles());
preview.use('/elementExtensions', elementExtensionFiles);
preview.use('/clientFilesCourse', clientFilesCourse);

const questionRouter = Router({ mergeParams: true });

questionRouter.use(
  previewAsyncHandler(async (req, res, next) => {
    const { course_id, question_id } = parseRequestParams(req, QuestionParamsSchema);
    const question = (
      await selectLiveQuestionsByIdsAndCourseId({ course_id, question_ids: [question_id] })
    ).at(0);
    if (!question) throw new HttpStatusError(404, 'Not found.');
    res.locals.question = question;
    res.locals.authz_data.variant_access = 'own_standalone';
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

questionRouter.get(
  '/preview',
  previewAsyncHandler(async (req, res) => {
    const query = parseRequestQuery(req, PreviewQuerySchema);
    await getAndRenderVariant(query.variant_id ?? null, query.variant_seed ?? null, res.locals);
    res.send(CourseAgentQuestionPreview({ resLocals: res.locals }));
  }),
);

questionRouter.post(
  '/preview',
  previewAsyncHandler(async (req, res) => {
    parseRequestBody(req, PreviewPostBodySchema);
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
    const panels = await renderPreviewSubmissionPanels(
      res.locals,
      params.unsafe_variant_id,
      params.unsafe_submission_id,
    );
    res.json(panels);
  }),
);

questionRouter.use('/clientFilesCourse', clientFilesCourse);
questionRouter.use('/clientFilesQuestion', clientFilesQuestion());
questionRouter.use('/generatedFilesQuestion', generatedFilesQuestion());
questionRouter.use(
  '/submission/:unsafe_submission_id(\\d+)/file',

  submissionFile(),
);
questionRouter.use('/file', legacyQuestionFile);
questionRouter.use('/preview/file', legacyQuestionFile);
questionRouter.use('/text', legacyQuestionText);
questionRouter.use('/preview/text', legacyQuestionText);

preview.use('/question/:question_id(\\d+)', questionRouter);

export default router;

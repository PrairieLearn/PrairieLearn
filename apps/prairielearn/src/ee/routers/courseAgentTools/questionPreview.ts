import * as path from 'node:path';

import { Router } from 'express';
import { z } from 'zod';

import type { QuestionPreviewResponse } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { FileAccessError } from '@prairielearn/path-utils';
import {
  IdSchema,
  parseRequestBody,
  parseRequestParams,
  parseRequestQuery,
} from '@prairielearn/zod';

import { ensureChunksForCourseAsync, getRuntimeDirectoryForCourse } from '../../../lib/chunks.js';
import { readCourseFile } from '../../../lib/course-files.js';
import type { Course, Question, User } from '../../../lib/db-types.js';
import { lintQuestionHtml } from '../../../lib/question-html-linter.js';
import {
  getAndRenderVariant,
  renderPreviewSubmissionPanels,
} from '../../../lib/question-render.js';
import { processSubmission } from '../../../lib/question-submission.js';
import { generateCsrfToken } from '../../../middlewares/csrfToken.js';
import { limitQuestionRenders } from '../../../middlewares/limitQuestionRenders.js';
import { logPageView } from '../../../middlewares/logPageView.js';
import { selectAndAuthzInstructorQuestion } from '../../../middlewares/selectAndAuthzInstructorQuestion.js';
import { selectOptionalQuestionByQid } from '../../../models/question.js';
import clientFilesCourse from '../../../pages/clientFilesCourse/clientFilesCourse.js';
import clientFilesQuestion from '../../../pages/clientFilesQuestion/clientFilesQuestion.js';
import elementExtensionFiles from '../../../pages/elementExtensionFiles/elementExtensionFiles.js';
import elementFiles from '../../../pages/elementFiles/elementFiles.js';
import generatedFilesQuestion from '../../../pages/generatedFilesQuestion/generatedFilesQuestion.js';
import legacyQuestionFile from '../../../pages/legacyQuestionFile/legacyQuestionFile.js';
import legacyQuestionText from '../../../pages/legacyQuestionText/legacyQuestionText.js';
import submissionFile from '../../../pages/submissionFile/submissionFile.js';
import { PREVIEW_COOKIE, generatePreviewCookie } from '../../lib/course-agent/authn.js';

import { type CourseAgentToolsLocals, toolsAsyncHandler } from './async-handler.js';
import { CourseAgentPreview } from './preview.html.js';

interface QuestionPreviewLocals extends CourseAgentToolsLocals {
  user: User;
  is_administrator: boolean;
  /** The only question that the browser's cookie opens. */
  preview_question_id: string;
  question: Question;
  urlPrefix: string;
  __csrf_token: string;
}

const router = Router({ mergeParams: true });

const PreviewQuestionBodySchema = z.object({
  question: z.string().min(1).max(500),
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

async function lintQuestion(course: Course, question: Question) {
  if (question.type !== 'Freeform' || !question.directory) return [];
  await ensureChunksForCourseAsync(course.id, { type: 'question', questionId: question.id });
  try {
    const html = await readCourseFile(
      getRuntimeDirectoryForCourse(course),
      path.join('questions', question.directory, 'question.html'),
    );
    return await lintQuestionHtml(html);
  } catch (err: any) {
    // The preview itself shows that the file could not be read.
    if (err?.code === 'ENOENT' || err instanceof FileAccessError) return [];
    throw err;
  }
}

router.post(
  '/preview_question',
  toolsAsyncHandler(async (req, res) => {
    const { question: qid } = parseRequestBody(req, PreviewQuestionBodySchema);
    const question = await selectOptionalQuestionByQid({ qid, course_id: res.locals.course.id });
    if (!question?.qid) {
      throw new HttpStatusError(
        404,
        `This course has no synced question named "${qid}". Give its path under questions/. If you just created it, save and sync the changes first. Questions shared from another course can't be previewed.`,
      );
    }

    const previewPrefix = `/pl/course/${res.locals.course.id}/course_agent/tools/preview`;
    const response: QuestionPreviewResponse = {
      qid: question.qid,
      title: question.title,
      previewPath: `${previewPrefix}/question/${question.id}/preview`,
      previewCookie: {
        name: PREVIEW_COOKIE,
        value: generatePreviewCookie(req.header('X-Course-Agent-Conversation')!, question.id),
        path: previewPrefix,
      },
      syncErrors: question.sync_errors,
      syncWarnings: question.sync_warnings,
      diagnostics: await lintQuestion(res.locals.course, question),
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
  toolsAsyncHandler<QuestionPreviewLocals>(async (req, res, next) => {
    if (req.params.question_id !== res.locals.preview_question_id) {
      throw new HttpStatusError(403, 'This preview is for another question. Open this one first.');
    }
    await selectAndAuthzInstructorQuestion(req, res);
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
  limitQuestionRenders('course-agent'),
  toolsAsyncHandler<QuestionPreviewLocals>(async (req, res) => {
    const query = parseRequestQuery(req, PreviewQuerySchema);
    await getAndRenderVariant(query.variant_id ?? null, query.variant_seed ?? null, res.locals);
    await logPageView('instructorQuestionPreview', req, res);
    res.send(CourseAgentPreview({ resLocals: res.locals }));
  }),
);

questionRouter.post(
  '/preview',
  limitQuestionRenders('course-agent'),
  toolsAsyncHandler<QuestionPreviewLocals>(async (req, res) => {
    // Accept answers only to the user's own variants, as on the public preview, and never to an
    // assessment, where they would count toward a grade.
    const variantId = await processSubmission(req, res, {
      publicQuestionPreview: true,
      refuseAssessmentVariants: true,
    });
    res.redirect(
      `${res.locals.urlPrefix}/question/${res.locals.question.id}/preview?variant_id=${variantId}`,
    );
  }),
);

questionRouter.get(
  '/preview/variant/:unsafe_variant_id(\\d+)/submission/:unsafe_submission_id(\\d+)',
  limitQuestionRenders('course-agent'),
  toolsAsyncHandler<QuestionPreviewLocals>(async (req, res) => {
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
questionRouter.use('/submission/:unsafe_submission_id(\\d+)/file', submissionFile());
questionRouter.use('/file', legacyQuestionFile);
questionRouter.use('/preview/file', legacyQuestionFile);
questionRouter.use('/text', legacyQuestionText);
questionRouter.use('/preview/text', legacyQuestionText);

preview.use('/question/:question_id(\\d+)', questionRouter);

export default router;

import { Router } from 'express';
import { z } from 'zod';

import * as error from '@prairielearn/error';
import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';
import { IdSchema, parseRequestBody } from '@prairielearn/zod';

import { canLinkPublicQuestion, copyQuestionBetweenCourses } from '../../lib/copy-content.js';
import { CourseSchema, QuestionSchema } from '../../lib/db-types.js';
import { features } from '../../lib/features/index.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { createAuthzMiddleware } from '../../middlewares/authzHelper.js';

const QuestionBodySchema = z.object({ course_id: IdSchema, question_id: IdSchema });
const PostBodySchema = z.discriminatedUnion('__action', [
  QuestionBodySchema.extend({ __action: z.literal('copy_question').optional() }),
  QuestionBodySchema.extend({ __action: z.literal('link_question') }),
]);

const router = Router();
const sql = loadSqlEquiv(import.meta.url);

router.post(
  '/',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_permission_edit'],
    unauthorizedUsers: 'block',
  }),
  typedAsyncHandler<'course'>(async (req, res) => {
    const body = parseRequestBody(req, PostBodySchema);
    const result = await queryOptionalRow(
      sql.select_question,
      { question_id: body.question_id, course_id: body.course_id },
      z.object({
        question: QuestionSchema,
        course: CourseSchema,
      }),
    );

    if (!result) throw new error.HttpStatusError(404, 'Question not found');

    if (body.__action === 'link_question') {
      if (!(await features.enabled('prairiehub', { user_id: res.locals.authn_user.id }))) {
        throw new error.HttpStatusError(404, 'Not found');
      }
      const { course, question } = result;
      const context = { course_id: course.id, institution_id: course.institution_id };
      if (
        res.locals.course.example_course ||
        res.locals.course.id === course.id ||
        !canLinkPublicQuestion(course, question) ||
        !(await features.enabled('question-sharing', context)) ||
        (question.workspace_image && (await features.enabled('disable-public-workspaces', context)))
      ) {
        throw new error.HttpStatusError(403, 'This question cannot be linked to this course.');
      }
      await execute(sql.link_question, {
        course_id: res.locals.course.id,
        question_id: question.id,
      });
      res.redirect(`/pl/course/${res.locals.course.id}/course_admin/questions`);
      return;
    }

    if (!result.course.template_course && !result.question.share_source_publicly) {
      throw new error.HttpStatusError(400, 'Copying this question is not permitted');
    }

    await copyQuestionBetweenCourses(res, {
      fromCourse: result.course,
      toCourseId: res.locals.course.id,
      question: result.question,
    });
  }),
);

export default router;

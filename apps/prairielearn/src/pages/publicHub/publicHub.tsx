import * as async from 'async';
import { Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { IdSchema, parseRequestQuery } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { PublicTopicSchema } from '../../lib/client/safe-db-types.js';
import { features } from '../../lib/features/index.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';

import { PublicHub } from './publicHub.html.js';

const sql = loadSqlEquiv(import.meta.url);
const router = Router();
const PAGE_SIZE = 24;

const QuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  page: z.string().transform(Number).pipe(z.int32().positive()).default(1),
});

const SourceCourseSchema = z.object({ course_id: IdSchema, institution_id: IdSchema });
const HubQuestionSchema = z.object({
  id: IdSchema,
  course_id: IdSchema,
  title: z.string(),
  course_short_name: z.string(),
  institution_name: z.string(),
  topic: PublicTopicSchema.nullable(),
});
export type HubQuestion = z.infer<typeof HubQuestionSchema>;

router.get(
  '/',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { q, page } = parseRequestQuery(req, QuerySchema);
    if (!(await features.enabledFromLocals('prairiehub', res.locals))) {
      throw new HttpStatusError(404, 'Not Found');
    }

    // Resolve the same source-course features as the public preview before paginating.
    const courses = await queryRows(sql.select_source_courses, {}, SourceCourseSchema);
    const courseIds: string[] = [];
    const workspaceCourseIds: string[] = [];
    await async.eachLimit(courses, 4, async (course: z.infer<typeof SourceCourseSchema>) => {
      if (await features.enabled('question-sharing', course)) {
        courseIds.push(course.course_id);
        if (!(await features.enabled('disable-public-workspaces', course))) {
          workspaceCourseIds.push(course.course_id);
        }
      }
    });

    const questions = await queryRows(
      sql.select_questions,
      {
        course_ids: courseIds,
        workspace_course_ids: workspaceCourseIds,
        search: q,
        limit: PAGE_SIZE + 1,
        offset: (page - 1) * PAGE_SIZE,
      },
      HubQuestionSchema,
    );

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Content Hub',
        navContext: { type: 'plain', page: 'public_hub' },
        content: (
          <PublicHub
            questions={questions.slice(0, PAGE_SIZE)}
            search={q}
            page={page}
            hasNextPage={questions.length > PAGE_SIZE}
          />
        ),
      }),
    );
  }),
);

export default router;

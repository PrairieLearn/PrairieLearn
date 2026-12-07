import * as async from 'async';
import { Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryRow, queryRows } from '@prairielearn/postgres';
import { IdSchema, parseRequestQuery } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { features } from '../../lib/features/index.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { selectQuestionCopyAdoption } from '../../models/question.js';

import { PublicHub } from './publicHub.html.js';
import { HubResultsSchema, HubTypeFilterSchema, publicHubUrl } from './publicHub.types.js';

const sql = loadSqlEquiv(import.meta.url);
const router = Router();
const PAGE_SIZE = 24;

const QuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  course: z
    .union([
      z.literal('').transform(() => undefined),
      IdSchema.transform((id) => BigInt(id).toString()),
    ])
    .optional(),
  type: HubTypeFilterSchema.default('all'),
  page: z.string().transform(Number).pipe(z.int32().positive()).default(1),
});

const SourceCourseSchema = z.object({
  course_id: IdSchema,
  institution_id: IdSchema,
  course_name: z.string(),
  has_workspace_questions: z.boolean(),
  has_other_questions: z.boolean(),
});

router.get(
  '/',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { q, course, type, page } = parseRequestQuery(req, QuerySchema);
    if (!(await features.enabledFromLocals('prairiehub', res.locals))) {
      throw new HttpStatusError(404, 'Not Found');
    }

    // Resolve the same source-course features as the public preview before paginating.
    const sourceCourses = await queryRows(sql.select_source_courses, {}, SourceCourseSchema);
    const resolvedCourses = await async.mapLimit(
      sourceCourses,
      4,
      async (source: z.infer<typeof SourceCourseSchema>) => {
        const context = { course_id: source.course_id, institution_id: source.institution_id };
        if (!(await features.enabled('question-sharing', context))) return null;
        const allowWorkspaces =
          source.has_workspace_questions &&
          !(await features.enabled('disable-public-workspaces', context));
        if (!allowWorkspaces && !source.has_other_questions) return null;
        return { id: source.course_id, name: source.course_name, allowWorkspaces };
      },
    );
    const courses = resolvedCourses.filter((source) => source != null);

    const results = await queryRow(
      sql.select_questions,
      {
        course_ids: courses.map((source) => source.id),
        workspace_course_ids: courses
          .filter((source) => source.allowWorkspaces)
          .map((source) => source.id),
        course_id: course ?? null,
        search: q,
        type,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      },
      HubResultsSchema,
    );
    const pageCount = Math.max(1, Math.ceil(results.counts[type] / PAGE_SIZE));
    if (page > pageCount) {
      res.redirect(publicHubUrl({ q, course, type, page: pageCount }));
      return;
    }

    const adoption = results.questions.length
      ? await selectQuestionCopyAdoption(results.questions.map((question) => question.id))
      : [];
    const institutionCounts = new Map(
      adoption.map(({ question_id, downstream_institution_count }) => [
        question_id,
        downstream_institution_count,
      ]),
    );

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Content Hub',
        navContext: { type: 'plain', page: 'public_hub' },
        content: (
          <PublicHub
            results={results}
            institutionCounts={institutionCounts}
            courses={courses}
            filters={{ q, course, type }}
            page={page}
            pageCount={pageCount}
          />
        ),
      }),
    );
  }),
);

export default router;

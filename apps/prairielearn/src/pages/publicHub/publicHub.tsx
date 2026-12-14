import { Router } from 'express';
import type { ReactElement } from 'react';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryRow, queryRows, queryScalars } from '@prairielearn/postgres';
import { IdSchema, parseRequestQuery } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { features } from '../../lib/features/index.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../lib/res-locals.js';
import { selectQuestionCopyAdoption } from '../../models/question.js';

import { PublicHubCollections } from './PublicHubCollections.js';
import { PublicHub } from './publicHub.html.js';
import {
  HubCollectionResultsSchema,
  HubResultsSchema,
  HubReuseFilterSchema,
  HubTypeFilterSchema,
  hubCollectionSections,
  publicHubCollectionUrl,
  publicHubUrl,
} from './publicHub.types.js';

const sql = loadSqlEquiv(import.meta.url);
const router = Router();
const PAGE_SIZE = 24;

const OptionalFilterIdSchema = z
  .union([
    z.literal('').transform(() => undefined),
    IdSchema.transform((id) => BigInt(id).toString()),
  ])
  .optional();
const QuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  topic: z.string().trim().default(''),
  reuse: HubReuseFilterSchema.default('all'),
  course: OptionalFilterIdSchema,
  institution: OptionalFilterIdSchema,
  type: HubTypeFilterSchema.default('all'),
  page: z.string().transform(Number).pipe(z.int32().positive()).default(1),
});
const CollectionQuerySchema = QuerySchema.pick({ q: true, page: true });

const SourceCourseSchema = z.object({
  course_id: IdSchema,
  institution_id: IdSchema,
  institution_name: z.string(),
  course_name: z.string(),
  has_workspace_questions: z.boolean(),
  has_other_questions: z.boolean(),
});

function renderHubPage(resLocals: ResLocalsForPage<'plain'>, content: ReactElement) {
  return PageLayout({
    resLocals,
    pageTitle: 'Content Hub',
    navContext: { type: 'plain', page: 'public_hub' },
    headContent: compiledScriptTag('publicHubClient.ts'),
    content,
  });
}

router.use(
  typedAsyncHandler<'plain'>(async (_req, res, next) => {
    if (!(await features.enabledFromLocals('prairiehub', res.locals))) {
      throw new HttpStatusError(404, 'Not Found');
    }
    next();
  }),
);

router.get(
  '/',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { page, ...filters } = parseRequestQuery(req, QuerySchema);

    // Resolve the same source-course features as the public preview before paginating.
    const sourceCourses = await queryRows(sql.select_source_courses, {}, SourceCourseSchema);
    const [sharingCourses, disabledWorkspaceCourses] = await Promise.all([
      features.enabledCourseIds(
        'question-sharing',
        sourceCourses.map((course) => course.course_id),
      ),
      features.enabledCourseIds(
        'disable-public-workspaces',
        sourceCourses
          .filter((course) => course.has_workspace_questions)
          .map((course) => course.course_id),
      ),
    ]);
    const courses = sourceCourses.flatMap((source) => {
      const allowWorkspaces =
        source.has_workspace_questions && !disabledWorkspaceCourses.has(source.course_id);
      if (
        !sharingCourses.has(source.course_id) ||
        !(source.has_other_questions || allowWorkspaces)
      ) {
        return [];
      }
      return [
        {
          id: source.course_id,
          name: source.course_name,
          institutionId: source.institution_id,
          institutionName: source.institution_name,
          allowWorkspaces,
        },
      ];
    });

    const results = await queryRow(
      sql.select_questions,
      {
        course_ids: courses.map((source) => source.id),
        workspace_course_ids: courses
          .filter((source) => source.allowWorkspaces)
          .map((source) => source.id),
        course_id: filters.course ?? null,
        institution_id: filters.institution ?? null,
        search: filters.q,
        topic: filters.topic,
        reuse: filters.reuse,
        type: filters.type,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      },
      HubResultsSchema,
    );
    const pageCount = Math.max(1, Math.ceil(results.counts[filters.type] / PAGE_SIZE));
    if (page > pageCount) {
      res.redirect(publicHubUrl({ ...filters, page: pageCount }));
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
      renderHubPage(
        res.locals,
        <PublicHub
          results={results}
          institutionCounts={institutionCounts}
          courses={courses}
          filters={filters}
          page={page}
          pageCount={pageCount}
        />,
      ),
    );
  }),
);

for (const section of hubCollectionSections) {
  router.get(
    `/${section}`,
    typedAsyncHandler<'plain'>(async (req, res) => {
      const { q, page } = parseRequestQuery(req, CollectionQuerySchema);
      const sources = await queryScalars(sql.select_collection_course_ids, { section }, IdSchema);
      const sharingCourses = await features.enabledCourseIds('question-sharing', sources);
      const { entries, total } = await queryRow(
        sql.select_collections,
        {
          section,
          course_ids: [...sharingCourses],
          search: q,
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        },
        HubCollectionResultsSchema,
      );
      const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (page > pageCount) {
        res.redirect(publicHubCollectionUrl(section, q, pageCount));
        return;
      }
      res.send(
        renderHubPage(
          res.locals,
          <PublicHubCollections
            section={section}
            search={q}
            results={entries}
            total={total}
            page={page}
            pageCount={pageCount}
          />,
        ),
      );
    }),
  );
}

export default router;

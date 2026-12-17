import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type ErrorRequestHandler, type RequestHandler, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema, parseRequestBody, parseRequestParams } from '@prairielearn/zod';

import { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import type { Course, User } from '../../../lib/db-types.js';
import type { currentScoutAccess } from '../../lib/course-agent/access.js';
import {
  courseActionCatalog,
  resolveCourseAction,
  runCourseAction,
} from '../../lib/course-agent/actions/index.js';
import { parseAndMigrateAllowAccess } from '../../lib/course-agent/allow-access-migration.js';
import { openCourseDatasetRows } from '../../lib/course-agent/course-data.js';
import { courseDataSchema } from '../../lib/course-agent/course-data/datasets.js';

interface CourseAgentToolsLocals {
  authn_user: User;
  scoutAccess: NonNullable<Awaited<ReturnType<typeof currentScoutAccess>>>;
  course: Course;
  authz_data: z.infer<typeof CoursePageAuthzDataSchema>;
}

function toolsAsyncHandler(
  handler: (
    ...args: Parameters<
      RequestHandler<core.ParamsDictionary, any, any, core.Query, CourseAgentToolsLocals>
    >
  ) => void | Promise<void>,
) {
  return asyncHandler(
    handler as RequestHandler<core.ParamsDictionary, any, any, core.Query, Record<string, any>>,
  );
}

const router = Router({ mergeParams: true });

const ActionParamsSchema = z.object({ course_id: IdSchema, action: z.string().min(1) });
const RunActionBodySchema = z.object({ input: z.unknown() });

router.use(
  toolsAsyncHandler(async (_req, res, next) => {
    const owner = res.locals.scoutAccess;

    res.locals.course = owner.course;
    res.locals.authz_data = CoursePageAuthzDataSchema.parse(owner.authz_data);
    next();
  }),
);

router.get(
  '/list_course_datasets',
  toolsAsyncHandler(async (_req, res) => {
    const { authz_data, scoutAccess } = res.locals;
    res.json(courseDataSchema(authz_data, scoutAccess.instances.length > 0));
  }),
);

// Converts the rules in the request; course files are unchanged.
router.post(
  '/migrate_assessment_allow_access',
  toolsAsyncHandler(async (req, res) => {
    if (!res.locals.authz_data.has_course_permission_edit) {
      throw new HttpStatusError(403, 'Course Editor access required.');
    }
    res.json(parseAndMigrateAllowAccess(req.body));
  }),
);

// A POST because the request is a JSON document; it only reads data.
router.post(
  '/get_course_data/:dataset',
  toolsAsyncHandler(async (req, res) => {
    const { notes, rows, timeout, close } = await openCourseDatasetRows({
      course: res.locals.course,
      authzData: res.locals.authz_data,
      dataset: req.params.dataset,
      request: req.body,
    });
    if (notes.length > 0) {
      // The course agent shows these to the model with the rows, which go to a file on their own.
      res.set('X-Course-Data-Notes', encodeURIComponent(JSON.stringify(notes)));
    }
    if (res.locals.scoutAccess.instances.length) res.set('X-Scout-Student-Data', '1');
    res.type('application/x-ndjson');
    try {
      await pipeline(
        // One row per chunk, so the stream's read-ahead buffer holds a few rows, not batches.
        Readable.from(
          (async function* () {
            for await (const row of rows) yield `${JSON.stringify(row)}\n`;
          })(),
        ),
        res,
        // A client that stops reading would otherwise hold the cursor between reads, where the
        // query timeout can't reach it. Aborting the pipeline closes the cursor.
        { signal: timeout },
      );
    } finally {
      await close();
    }
  }),
);

router.get(
  '/actions',
  toolsAsyncHandler(async (_req, res) => {
    res.json(courseActionCatalog());
  }),
);

// Check the same input and target before offering a review and again on execution.
router.post(
  '/actions/:action/check',
  toolsAsyncHandler(async (req, res) => {
    const { course_id, action } = parseRequestParams(req, ActionParamsSchema);
    const { input } = parseRequestBody(req, RunActionBodySchema);
    const tool = resolveCourseAction(action);
    if (!tool) throw new HttpStatusError(404, 'Unknown course action.');
    await tool.check(res.locals.authn_user, course_id, input, res.locals.scoutAccess.administrator);
    res.sendStatus(204);
  }),
);

// PrairieLearn keeps no approval state: the course agent service runs an action only once the
// instructor has approved it.
router.post(
  '/actions/:action',
  toolsAsyncHandler(async (req, res) => {
    const { course_id, action } = parseRequestParams(req, ActionParamsSchema);
    const { input } = parseRequestBody(req, RunActionBodySchema);
    res.json(
      await runCourseAction(action, {
        user: res.locals.authn_user,
        administrator: res.locals.scoutAccess.administrator,
        course_id,
        input,
      }),
    );
  }),
);

router.use((_req, _res, next) => {
  next(new HttpStatusError(404, 'Not found.'));
});

/**
 * The course agent shows error messages to the model, so client errors we raise are sent as JSON:
 * their messages explain how to fix the request. Other errors may expose internals, so they go to
 * the default error handler.
 */
router.use(((err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof HttpStatusError && err.status < 500) {
    res.status(err.status).json({ message: err.message });
    return;
  }
  next(err);
}) satisfies ErrorRequestHandler);

export default router;

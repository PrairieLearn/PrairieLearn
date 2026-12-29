import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type ErrorRequestHandler, type RequestHandler, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema, parseRequestBody, parseRequestParams } from '@prairielearn/zod';

import { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import { config } from '../../../lib/config.js';
import type { Course, User } from '../../../lib/db-types.js';
import { buildCourseAgentOwnerAuthz, courseAgentEnabled } from '../../lib/course-agent/access.js';
import { courseActionCatalog, runCourseAction } from '../../lib/course-agent/actions/index.js';
import { parseAndMigrateAllowAccess } from '../../lib/course-agent/allow-access-migration.js';
import { openCourseDatasetRows } from '../../lib/course-agent/course-data.js';
import { courseDataSchema } from '../../lib/course-agent/course-data/datasets.js';
import {
  COURSE_ACTIONS_PER_MINUTE,
  COURSE_DATA_PER_MINUTE,
  makeToolLimiter,
} from '../../lib/tool-limiter.js';

interface CourseAgentToolsLocals {
  authn_user: User;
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

const courseDataLimiter = makeToolLimiter('course-agent-course-data');
const courseActionsLimiter = makeToolLimiter('course-agent-course-actions');

const SCHEMA = courseDataSchema();
const ACTIONS_CATALOG = courseActionCatalog();

const CourseParamsSchema = z.object({ course_id: IdSchema });
const ActionParamsSchema = z.object({ course_id: IdSchema, action: z.string().min(1) });
const RunActionBodySchema = z.object({ input: z.unknown() });

/** Whether sync accepts an `allowAccess` rule date. The converter throws on some it rejects. */
router.use(
  toolsAsyncHandler(async (req, res, next) => {
    const { course_id } = parseRequestParams(req, CourseParamsSchema);
    const owner = await buildCourseAgentOwnerAuthz({ user: res.locals.authn_user, course_id });
    if (
      !owner ||
      !(await courseAgentEnabled({
        course: owner.course,
        institution: owner.institution,
        authn_user: res.locals.authn_user,
        authn_is_administrator: false,
        authz_data: owner.authz_data,
      }))
    ) {
      throw new HttpStatusError(403, 'The course agent is not enabled for this course and user.');
    }
    res.locals.course = owner.course;
    res.locals.authz_data = CoursePageAuthzDataSchema.parse(owner.authz_data);
    next();
  }),
);

router.get('/list_course_datasets', (_req, res) => {
  res.json(SCHEMA);
});

// Converts the rules in the request; course files are unchanged.
router.post(
  '/migrate_assessment_allow_access',
  toolsAsyncHandler(async (req, res) => {
    res.json(parseAndMigrateAllowAccess(req.body));
  }),
);

// A POST because the request is a JSON document; it only reads data.
router.post(
  '/get_course_data/:dataset',
  toolsAsyncHandler(async (req, res) => {
    if (config.nonVolatileRedisUrl) {
      const used = await courseDataLimiter.addToIntervalUsage(res.locals.authn_user.id, 1);
      if (used > COURSE_DATA_PER_MINUTE) {
        throw new HttpStatusError(
          429,
          'Too many course data queries in the last minute. Wait a minute before querying again.',
        );
      }
    }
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

router.get('/actions', (_req, res) => {
  res.json(ACTIONS_CATALOG);
});

// PrairieLearn keeps no approval state: the course agent service runs an action only once the
// instructor has approved it, or chose to approve every action in the conversation.
router.post(
  '/actions/:action',
  toolsAsyncHandler(async (req, res) => {
    const { course_id, action } = parseRequestParams(req, ActionParamsSchema);
    const { input } = parseRequestBody(req, RunActionBodySchema);
    if (config.nonVolatileRedisUrl) {
      const used = await courseActionsLimiter.addToIntervalUsage(res.locals.authn_user.id, 1);
      if (used > COURSE_ACTIONS_PER_MINUTE) {
        throw new HttpStatusError(
          429,
          'Too many course data modifications in the last minute. Wait a minute before trying again.',
        );
      }
    }
    res.json(
      await runCourseAction(action, {
        user: res.locals.authn_user,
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

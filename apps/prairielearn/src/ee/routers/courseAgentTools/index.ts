import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type ErrorRequestHandler, type RequestHandler, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
import { z } from 'zod';

import type { AllowAccessMigrationResult } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import {
  DatetimeLocalStringSchema,
  IdSchema,
  parseRequestBody,
  parseRequestParams,
} from '@prairielearn/zod';

import { migrateAllowAccessList } from '../../../lib/assessment-access-control/migration.js';
import { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import type { Course, User } from '../../../lib/db-types.js';
import { parseLocalDateTime } from '../../../lib/timezones.js';
import {
  type AssessmentAccessRuleJson,
  AssessmentAccessRuleJsonSchema,
} from '../../../schemas/infoAssessment.js';
import { parseJsonDate } from '../../../sync/course-db.js';
import { buildCourseAgentOwnerAuthz, courseAgentEnabled } from '../../lib/course-agent/access.js';
import { courseActionCatalog, runCourseAction } from '../../lib/course-agent/actions/index.js';
import { openCourseDatasetRows } from '../../lib/course-agent/course-data.js';
import { courseDataSchema } from '../../lib/course-agent/course-data/datasets.js';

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

const SCHEMA = courseDataSchema();
const ACTIONS_CATALOG = courseActionCatalog();

const CourseParamsSchema = z.object({ course_id: IdSchema });
const ActionParamsSchema = z.object({ course_id: IdSchema, action: z.string().min(1) });
const RunActionBodySchema = z.object({ input: z.unknown() });

/** Whether sync accepts an `allowAccess` rule date. The converter throws on some it rejects. */
function isValidRuleDate(date: string) {
  if (!parseJsonDate(date)) return false;
  try {
    // Sync parses in the course timezone; any zone rejects the same strings, such as hour 24.
    parseLocalDateTime(date, 'UTC');
    return true;
  } catch {
    return false;
  }
}

const MigrationPostBodySchema = z.strictObject({
  allowAccess: z.array(
    AssessmentAccessRuleJsonSchema.superRefine((rule, ctx) => {
      for (const key of ['startDate', 'endDate'] as const) {
        const date = rule[key];
        if (date && !isValidRuleDate(date)) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'must be a valid YYYY-MM-DDTHH:MM:SS date',
          });
        }
      }
    }),
  ),
  fallbackReleaseDate: DatetimeLocalStringSchema.refine(
    isValidRuleDate,
    'must be a valid YYYY-MM-DDTHH:MM:SS date',
  ),
});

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
    // Unlike parseRequestBody's generic message, Zod's says which rule or field is wrong, so the
    // agent can correct its request.
    const body = MigrationPostBodySchema.safeParse(req.body);
    if (!body.success) throw new HttpStatusError(400, z.prettifyError(body.error));
    // The converter gets the rules as sent, as the access page's migrate button does: the
    // schema's defaults would change how some rules convert.
    const allowAccess: AssessmentAccessRuleJson[] = req.body.allowAccess;
    res.json(
      migrateAllowAccessList(
        allowAccess,
        body.data.fallbackReleaseDate,
      ) satisfies AllowAccessMigrationResult,
    );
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

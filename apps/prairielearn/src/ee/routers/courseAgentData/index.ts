import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type ErrorRequestHandler, Router } from 'express';

import { HttpStatusError } from '@prairielearn/error';

import { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import { courseAgentEnabled } from '../../lib/course-agent/access.js';
import {
  describeCourseInstances,
  openCourseDatasetRows,
} from '../../lib/course-agent/course-data.js';

import { courseDataSchema } from './datasets.js';

const router = Router({ mergeParams: true });

const SCHEMA = courseDataSchema();

router.use(
  typedAsyncHandler<'course'>(async (req, res, next) => {
    if (!(await courseAgentEnabled(res.locals))) {
      throw new HttpStatusError(403, 'The course agent is not enabled for this course and user');
    }
    next();
  }),
);

router.get('/', (req, res) => {
  res.send(SCHEMA);
});

// A POST because the request is a JSON document; it only reads data.
router.post(
  '/:dataset',
  typedAsyncHandler<'course'>(async (req, res) => {
    const result = await openCourseDatasetRows({
      course: res.locals.course,
      authzData: CoursePageAuthzDataSchema.parse(res.locals.authz_data),
      dataset: req.params.dataset,
      request: req.body,
    });
    try {
      if (result.courseInstances) {
        // Rows from other course instances are left out, so the course agent is told which it got.
        res.set(
          'X-Course-Agent-Course-Instances',
          encodeURIComponent(describeCourseInstances(result.courseInstances)),
        );
      }
      res.type('application/x-ndjson');
      await pipeline(
        // One row per chunk, so the stream's read-ahead buffer holds a few rows, not batches.
        Readable.from(
          (async function* () {
            for await (const row of result.rows) yield `${JSON.stringify(row)}\n`;
          })(),
        ),
        res,
        // A client that stops reading would otherwise hold the cursor between reads, where the
        // query timeout can't reach it. Aborting the pipeline closes the cursor.
        { signal: result.timeout },
      );
    } finally {
      await result.close();
    }
  }),
);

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
    res.status(err.status).send({ message: err.message });
    return;
  }
  next(err);
}) satisfies ErrorRequestHandler);

export default router;

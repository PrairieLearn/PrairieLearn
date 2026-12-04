import { type ErrorRequestHandler, Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { parseRequestBody } from '@prairielearn/zod';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import { courseAgentEnabled } from '../lib/course-agent/access.js';
import { CourseActionError } from '../lib/course-agent/actions/action.js';
import {
  courseActionCatalog,
  runCourseAction,
  selectCourseAction,
} from '../lib/course-agent/actions/index.js';

/**
 * The actions the course agent can take. PrairieLearn keeps no approval state: the course agent
 * service runs an action only once the instructor has approved it, or chose to approve every
 * action in the conversation.
 */
const router = Router({ mergeParams: true });

const CATALOG = courseActionCatalog();

router.use(
  typedAsyncHandler<'course'>(async (req, res, next) => {
    if (!(await courseAgentEnabled(res.locals))) {
      throw new HttpStatusError(403, 'The course agent is not enabled for this course and user');
    }
    next();
  }),
);

router.get('/', (req, res) => {
  res.send(CATALOG);
});

const RunActionBodySchema = z.strictObject({ input: z.unknown() });

// The service checks a request before it asks the instructor, so a bad one is refused at once.
router.post(
  '/:action/check',
  typedAsyncHandler<'course'>(async (req, res) => {
    const { input } = parseRequestBody(req, RunActionBodySchema);
    // The conversation's owner, without administrator access, as authentication set it.
    await selectCourseAction(req.params.action).check(
      res.locals.authn_user,
      res.locals.course.id,
      input,
    );
    res.send({});
  }),
);

router.post(
  '/:action',
  typedAsyncHandler<'course'>(async (req, res) => {
    const { input } = parseRequestBody(req, RunActionBodySchema);
    res.send(
      await runCourseAction(req.params.action, {
        user: res.locals.authn_user,
        course_id: res.locals.course.id,
        input,
      }),
    );
  }),
);

/**
 * The course agent shows these messages to the model, so they say what to change; other errors
 * may expose internals, so they go to the default error handler.
 */
router.use(((err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof CourseActionError) {
    res.status(400).send({ message: err.message });
    return;
  }
  if (err instanceof HttpStatusError && err.status < 500) {
    res.status(err.status).send({ message: err.message });
    return;
  }
  next(err);
}) satisfies ErrorRequestHandler);

export default router;

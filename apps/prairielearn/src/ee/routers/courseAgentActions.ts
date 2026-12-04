import { type ErrorRequestHandler, Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { runInTransactionAsync } from '@prairielearn/postgres';
import { parseRequestBody } from '@prairielearn/zod';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import { courseAgentEnabled } from '../lib/course-agent/access.js';
import { CourseActionError } from '../lib/course-agent/actions/action.js';
import { courseActionCatalog, selectCourseAction } from '../lib/course-agent/actions/index.js';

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

router.post(
  '/:action',
  typedAsyncHandler<'course'>(async (req, res) => {
    const { input } = parseRequestBody(req, RunActionBodySchema);
    const action = selectCourseAction(req.params.action);
    // The conversation's owner, without administrator access, as authentication set it.
    const user = res.locals.authn_user;
    const course_id = res.locals.course.id;
    res.send(await runInTransactionAsync(() => action.run(user, course_id, input)));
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

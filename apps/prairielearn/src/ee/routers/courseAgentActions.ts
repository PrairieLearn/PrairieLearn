import { Router } from 'express';

import { HttpStatusError } from '@prairielearn/error';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import { courseAgentEnabled } from '../lib/course-agent/access.js';
import { courseActionCatalog } from '../lib/course-agent/actions/index.js';

/**
 * The actions the course agent can ask for. Nothing here runs one: an action runs only when an
 * instructor's decision on its request approves it.
 */
const router = Router({ mergeParams: true });

const CATALOG = courseActionCatalog();

router.get(
  '/',
  typedAsyncHandler<'course'>(async (req, res) => {
    if (!(await courseAgentEnabled(res.locals))) {
      throw new HttpStatusError(403, 'The course agent is not enabled for this course and user');
    }
    res.send(CATALOG);
  }),
);

export default router;

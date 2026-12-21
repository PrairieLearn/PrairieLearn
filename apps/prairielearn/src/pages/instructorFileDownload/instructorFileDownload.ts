import { Router } from 'express';
import asyncHandler from 'express-async-handler';

import { HttpStatusError } from '@prairielearn/error';

import { sendCourseDownload } from '../../lib/express/send-file.js';
import { getPaths } from '../../lib/instructorFiles.js';

const router = Router();

router.get(
  '/*',
  asyncHandler(async (req, res) => {
    if (!res.locals.authz_data.has_course_permission_view) {
      throw new HttpStatusError(403, 'Access denied (must be course viewer)');
    }
    await sendCourseDownload(res, {
      getPaths: () => getPaths(req.params[0], res.locals),
      kind: 'instructor',
    });
  }),
);

export default router;

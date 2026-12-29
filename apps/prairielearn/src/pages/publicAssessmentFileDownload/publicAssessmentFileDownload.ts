import { Router } from 'express';
import asyncHandler from 'express-async-handler';

import { sendCourseDownload } from '../../lib/express/send-file.js';
import { getPaths } from '../../lib/instructorFiles.js';

const router = Router({ mergeParams: true });

router.get(
  '/*',
  asyncHandler(async (req, res) => {
    await sendCourseDownload(res, {
      getPaths: () => getPaths(req.params[0], res.locals),
      kind: 'public',
    });
  }),
);

export default router;

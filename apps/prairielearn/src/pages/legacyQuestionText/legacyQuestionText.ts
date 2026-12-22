import { Router } from 'express';
import asyncHandler from 'express-async-handler';

import { sendLegacyQuestionFile } from '../../lib/file-paths.js';

const router = Router();

router.get(
  '/:filename',
  asyncHandler(async (req, res) => {
    const filename = 'text/' + req.params.filename;
    await sendLegacyQuestionFile(res, filename);
  }),
);

export default router;

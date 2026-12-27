import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import z from 'zod';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';

import { sendLegacyQuestionFile } from '../../lib/file-paths.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);
const router = Router();

router.get(
  '/:filename',
  asyncHandler(async (req, res) => {
    const question = res.locals.question;
    // Freeform questions use clientFilesQuestion for static assets.
    if (question.type === 'Freeform') {
      throw new error.HttpStatusError(403, 'Access denied');
    }

    const filename = req.params.filename;
    const access_allowed = await sqldb.queryScalar(
      sql.check_client_files,
      {
        question_id: question.id,
        filename,
      },
      z.boolean(),
    );
    if (!access_allowed) {
      throw new error.HttpStatusError(403, 'Access denied');
    }

    await sendLegacyQuestionFile(res, filename);
  }),
);

export default router;

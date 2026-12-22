import path from 'node:path';

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { parseRequestParams } from '@prairielearn/zod';

import { ensureChunksForCourseAsync, getRuntimeDirectoryForCourse } from '../../lib/chunks.js';
import { sendCourseDownload } from '../../lib/express/send-file.js';
import { sendLegacyQuestionFile } from '../../lib/file-paths.js';
import { getQuestionCourse } from '../../lib/question-variant.js';

const router = Router();
const ParamsSchema = z.object({
  filename: z
    .string()
    .regex(/^[^/\\]+$/)
    .refine((name) => name !== '.' && name !== '..'),
});

router.get(
  '/:filename',
  asyncHandler(async (req, res) => {
    const { filename } = parseRequestParams(req, ParamsSchema);
    const { question, course } = res.locals;
    if (question.type !== 'Freeform') {
      await sendLegacyQuestionFile(res, 'text/' + filename);
      return;
    }

    // PrairieDraw still loads pre-rendered LaTeX labels from text/<SHA-1>.png.
    if (!/^[0-9a-f]{40}\.png$/.test(filename)) {
      throw new HttpStatusError(403, 'Access denied');
    }

    const questionCourse = await getQuestionCourse(question, course);
    await ensureChunksForCourseAsync(questionCourse.id, {
      type: 'question',
      questionId: question.id,
    });
    const coursePath = getRuntimeDirectoryForCourse(questionCourse);
    const rootPath = path.join(coursePath, 'questions', question.directory, 'text');
    await sendCourseDownload(res, {
      getPaths: () => ({ coursePath, rootPath, workingPath: path.join(rootPath, filename) }),
      kind: 'client',
    });
  }),
);

export default router;

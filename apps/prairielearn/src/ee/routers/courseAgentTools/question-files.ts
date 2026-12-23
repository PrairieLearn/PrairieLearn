import type { Router } from 'express';

import clientFilesCourse from '../../../pages/clientFilesCourse/clientFilesCourse.js';
import clientFilesQuestion from '../../../pages/clientFilesQuestion/clientFilesQuestion.js';
import generatedFilesQuestion from '../../../pages/generatedFilesQuestion/generatedFilesQuestion.js';
import legacyQuestionFile from '../../../pages/legacyQuestionFile/legacyQuestionFile.js';
import legacyQuestionText from '../../../pages/legacyQuestionText/legacyQuestionText.js';
import submissionFile from '../../../pages/submissionFile/submissionFile.js';

/** Serves the files that a rendered question links to, such as images and submitted files. */
export function mountQuestionFiles(router: Router) {
  router.use('/clientFilesCourse', clientFilesCourse);
  router.use('/clientFilesQuestion', clientFilesQuestion());
  router.use('/generatedFilesQuestion', generatedFilesQuestion());
  router.use('/submission/:unsafe_submission_id(\\d+)/file', submissionFile());
  router.use('/file', legacyQuestionFile);
  router.use('/text', legacyQuestionText);
}

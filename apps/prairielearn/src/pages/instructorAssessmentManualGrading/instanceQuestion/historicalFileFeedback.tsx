import { Router } from 'express';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { compiledScriptModuleTag } from '@prairielearn/compiled-assets';
import { HttpStatusError } from '@prairielearn/error';
import { html } from '@prairielearn/html';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { PageLayout } from '../../../components/PageLayout.js';
import {
  publishedFileFeedback,
  publishedPdfSource,
} from '../../../components/submission-file-annotations/published-feedback.js';
import { mathjaxTags } from '../../../lib/assets.js';
import { getAssessmentManualGradingUrl } from '../../../lib/client/url.js';
import { features } from '../../../lib/features/index.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../../lib/res-locals.js';
import { sendAnnotationPdf } from '../../../lib/send-annotation-pdf.js';
import { createAuthzMiddleware } from '../../../middlewares/authzHelper.js';
import {
  selectOptionalPublishedFileAnnotation,
  selectOptionalPublishedFileAnnotationPdf,
} from '../../../models/submission-file-annotation-revision.js';

const ParamsSchema = z.object({
  unsafe_submission_id: IdSchema,
  unsafe_grading_job_id: IdSchema,
  unsafe_revision_id: IdSchema,
});

async function historicalFileScope(
  locals: ResLocalsForPage<'instructor-instance-question'>,
  params: z.infer<typeof ParamsSchema>,
) {
  if (
    !(await features.enabledFromLocals('manual-grading-drafts', locals)) ||
    !(await features.enabledFromLocals('submission-file-annotations', locals))
  ) {
    throw new HttpStatusError(404, 'Feedback not found');
  }
  return {
    view: 'history' as const,
    instanceQuestionId: locals.instance_question.id,
    submissionId: params.unsafe_submission_id,
    gradingJobId: params.unsafe_grading_job_id,
    revisionId: params.unsafe_revision_id,
  };
}

const router = Router({ mergeParams: true });

router.use(
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_view'],
    unauthorizedUsers: 'block',
  }),
);

router.get(
  '/',
  typedAsyncHandler<'instructor-instance-question'>(async (req, res) => {
    const params = parseRequestParams(req, ParamsSchema);
    const scope = await historicalFileScope(res.locals, params);
    const file = await selectOptionalPublishedFileAnnotation(scope);
    if (!file) throw new HttpStatusError(404, 'Feedback not found');

    res.set('Cache-Control', 'private, no-store');
    const pdfUrl = `${req.baseUrl}/pdf`;
    if (!file.presentation) {
      // The retained PDF and the marks are separate. Flatten this revision in the
      // browser so the native PDF viewer opens the annotated copy.
      const source = publishedPdfSource(pdfUrl, file.document);
      res.send(
        html`<!doctype html>
          <html lang="en">
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1" />
              <title>${source.name}</title>
              ${mathjaxTags()} ${compiledScriptModuleTag('esm-bundles/historicalAnnotationPdf.ts')}
            </head>
            <body>
              <main aria-live="polite">Preparing marked-up PDF…</main>
              ${EncodedData(source, 'annotated-pdf')}
            </body>
          </html>`.toString(),
      );
      return;
    }

    const gradingUrl = getAssessmentManualGradingUrl({
      courseInstanceId: res.locals.course_instance.id,
      assessmentId: res.locals.assessment.id,
    });
    const historyUrl = `${gradingUrl}/instance_question/${scope.instanceQuestionId}/grading_history`;
    res.send(
      PageLayout({
        resLocals: { ...res.locals, instance_question_info: undefined },
        navContext: { type: 'instructor', page: 'assessment', subPage: 'manual_grading' },
        ...publishedFileFeedback({
          file,
          pdfUrl,
          backLink: (
            <a href={`${historyUrl}#publication-${scope.gradingJobId}`}>Back to grading history</a>
          ),
        }),
      }),
    );
  }),
);

router.get(
  '/pdf',
  typedAsyncHandler<'instructor-instance-question'>(async (req, res) => {
    const params = parseRequestParams(req, ParamsSchema);
    const scope = await historicalFileScope(res.locals, params);
    const file = await selectOptionalPublishedFileAnnotationPdf(scope);
    if (!file) throw new HttpStatusError(404, 'Feedback not found');

    await sendAnnotationPdf(res, file);
  }),
);

export default router;

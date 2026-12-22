import { Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { publishedFileFeedback } from '../../components/submission-file-annotations/published-feedback.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../lib/res-locals.js';
import { sendAnnotationPdf } from '../../lib/send-annotation-pdf.js';
import {
  selectOptionalPublishedFileAnnotation,
  selectOptionalPublishedFileAnnotationPdf,
} from '../../models/submission-file-annotation-revision.js';
import { selectAndAuthzVariant } from '../../models/variant.js';

import { canViewFileFeedback } from './file-feedback.js';

const ParamsSchema = z.object({
  unsafe_variant_id: IdSchema,
  unsafe_submission_id: IdSchema,
  unsafe_revision_id: IdSchema,
});

async function authorize(
  locals: ResLocalsForPage<'instance-question'>,
  params: z.infer<typeof ParamsSchema>,
) {
  if (!(await canViewFileFeedback(locals))) throw new HttpStatusError(404, 'Feedback not found');
  const variant = await selectAndAuthzVariant({
    unsafe_variant_id: params.unsafe_variant_id,
    variant_course: locals.course,
    question_id: locals.question.id,
    course_instance_id: locals.course_instance.id,
    instance_question_id: locals.instance_question.id,
    authz_data: locals.authz_data,
    authn_user: locals.authn_user,
    user: locals.user,
    is_administrator: locals.is_administrator,
  });
  return {
    view: 'student' as const,
    instanceQuestionId: locals.instance_question.id,
    variantId: variant.id,
    submissionId: params.unsafe_submission_id,
    revisionId: params.unsafe_revision_id,
  };
}

const router = Router({ mergeParams: true });

router.get(
  '/',
  typedAsyncHandler<'instance-question'>(async (req, res) => {
    const params = parseRequestParams(req, ParamsSchema);
    const scope = await authorize(res.locals, params);
    const file = await selectOptionalPublishedFileAnnotation(scope);
    if (!file || file.presentation) throw new HttpStatusError(404, 'Feedback not found');

    const questionUrl = `${res.locals.urlPrefix}/instance_question/${scope.instanceQuestionId}`;
    res.set('Cache-Control', 'private, no-store');
    res.send(
      PageLayout({
        resLocals: res.locals,
        navContext: { type: 'student', page: 'assessment_instance' },
        ...publishedFileFeedback({
          file,
          pdfUrl: `${req.baseUrl}/pdf`,
          backLink: (
            <a
              href={`${questionUrl}?variant_id=${scope.variantId}#submission-${scope.submissionId}`}
            >
              Back to submission feedback
            </a>
          ),
          originalUrl: `${questionUrl}/submission/${scope.submissionId}/file/${encodeURIComponent(file.file_name)}`,
        }),
      }),
    );
  }),
);

router.get(
  '/pdf',
  typedAsyncHandler<'instance-question'>(async (req, res) => {
    const params = parseRequestParams(req, ParamsSchema);
    const scope = await authorize(res.locals, params);
    const file = await selectOptionalPublishedFileAnnotationPdf(scope);
    if (!file) throw new HttpStatusError(404, 'Feedback not found');

    await sendAnnotationPdf(res, file);
  }),
);

export default router;

import { Router } from 'express';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { HttpStatusError } from '@prairielearn/error';
import { html } from '@prairielearn/html';
import {
  IdSchema,
  JsonFromStringSchema,
  parseRequest,
  parseRequestParams,
} from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { getStudentAssessmentInstanceUrl } from '../../lib/client/submission-grace.js';
import { isEnterprise } from '../../lib/license.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import {
  canUseOrdinaryExamOverview,
  isSubmissionGraceEnabled,
} from '../../lib/submission-grace-context.js';
import {
  finishSubmissionGracePeriod,
  requireSubmissionGraceAccess,
  saveSubmissionDuringGracePeriod,
} from '../../lib/submission-grace.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate, getRequestReceivedDate } from '../../middlewares/date.js';
import { selectOptionalAuthorizedAssessmentInstance } from '../../middlewares/selectAndAuthzAssessmentInstance.js';

const router = Router({ mergeParams: true });
const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

const PostRequestSchemas = {
  params: ParamsSchema,
  body: z.discriminatedUnion('__action', [
    z.object({
      __action: z.literal('save'),
      deadline: z.iso.datetime(),
      variantId: IdSchema,
      saveId: z.uuid(),
      formData: JsonFromStringSchema.pipe(
        // A workspace tab has no question form. Preserve the latest submitted form answer.
        z.record(z.string(), z.union([z.string(), z.array(z.string())])).nullable(),
      ),
    }),
    z.object({ __action: z.literal('finish') }),
  ]),
};

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res, next) => {
    const params = parseRequestParams(req, ParamsSchema);
    if (!(await isSubmissionGraceEnabled(res.locals))) return next();
    const overviewUrl = getStudentAssessmentInstanceUrl({
      courseInstanceId: res.locals.course_instance.id,
      assessmentInstanceId: params.assessment_instance_id,
    });
    const instance = await selectOptionalAuthorizedAssessmentInstance(req, res);
    if (instance?.assessment_instance.open && canUseOrdinaryExamOverview(instance)) {
      res.redirect(overviewUrl);
      return;
    }
    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Exam saving period',
        navContext: { type: 'plain', page: 'assessment_instance' },
        options: { enableNavbar: false, showFooter: false },
        headContent: html`
          ${compiledScriptTag('submissionGraceOverviewClient.ts')}
          ${EncodedData(
            { overviewUrl, csrfToken: res.locals.__csrf_token },
            'submission-grace-overview-data',
          )}
        `,
        content: html`
          <div class="card mx-auto mt-5" style="max-width: 42rem;">
            <div class="card-body p-4 text-center">
              <h1 class="h3" id="submission-grace-heading">Exam time limit expired</h1>
              <p id="submission-grace-message" role="status">Checking your saving period…</p>
              <div
                class="display-6 mb-3"
                id="submission-grace-countdown"
                role="timer"
                aria-label="Saving time remaining"
              ></div>
              <button type="button" class="btn btn-primary d-none" id="submission-grace-retry">
                Try again
              </button>
            </div>
          </div>
        `,
      }),
    );
  }),
);

router.post(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    const { params, body } = parseRequest(req, PostRequestSchemas);
    const grace = await requireSubmissionGraceAccess(
      req,
      res.locals,
      params.assessment_instance_id,
      body.__action,
    );
    switch (body.__action) {
      case 'save': {
        if (grace.deadline === null || body.deadline !== grace.deadline.toISOString()) {
          throw new HttpStatusError(403, 'The exam deadline has changed');
        }
        const saved = await saveSubmissionDuringGracePeriod({
          context: {
            ...grace,
            hasQuestionPlanGrants: async (question) =>
              !isEnterprise() || (await checkPlanGrantsForQuestion(res.locals, question)),
          },
          variantId: body.variantId,
          gracePeriodSaveUuid: body.saveId,
          formData: body.formData,
          requestStartedAt: getRequestReceivedDate(res.locals),
          bodyParsedAt: res.locals.req_date,
          clientFingerprintId: await getClientFingerprintId(req, res),
          course: res.locals.course,
        });
        res.json(saved);
        return;
      }
      case 'finish': {
        if (grace.deadline === null) {
          res.json({ status: 'untimed' });
          return;
        }
        const result = await finishSubmissionGracePeriod({
          context: grace,
          now: () => getCurrentRequestDate(res.locals),
          clientFingerprintId: await getClientFingerprintId(req, res),
        });
        res.json(result);
        return;
      }
    }
  }),
);

export default router;

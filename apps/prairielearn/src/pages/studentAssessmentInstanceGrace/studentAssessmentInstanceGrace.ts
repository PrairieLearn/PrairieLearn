import { Router } from 'express';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { getAssessmentInstanceTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { canUseOrdinaryExamOverview } from '../../lib/exam-grace-context.js';
import { features } from '../../lib/features/index.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { selectOptionalAuthorizedAssessmentInstance } from '../../middlewares/selectAndAuthzAssessmentInstance.js';

const router = Router({ mergeParams: true });
const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res, next) => {
    const params = parseRequestParams(req, ParamsSchema);
    if (!(await features.enabledFromLocals('exam-grace-period', res.locals))) return next();
    const ids = {
      courseInstanceId: res.locals.course_instance.id,
      assessmentInstanceId: params.assessment_instance_id,
    };
    const instance = await selectOptionalAuthorizedAssessmentInstance(req, res);
    if (instance?.assessment_instance.open && canUseOrdinaryExamOverview(instance)) {
      res.redirect(`${res.locals.urlPrefix}/assessment_instance/${ids.assessmentInstanceId}`);
      return;
    }
    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Exam saving period',
        navContext: { type: 'plain', page: 'assessment_instance' },
        options: { enableNavbar: false, showFooter: false },
        headContent: html`
          ${compiledScriptTag('examGraceOverviewClient.ts')}
          ${EncodedData(
            {
              ...ids,
              csrfToken: generatePrefixCsrfToken(
                {
                  url: getAssessmentInstanceTrpcUrl(ids),
                  authn_user_id: res.locals.authn_user.id,
                },
                config.secretKey,
              ),
            },
            'exam-grace-overview-data',
          )}
        `,
        content: html`
          <div class="card mx-auto mt-5" style="max-width: 42rem;">
            <div class="card-body p-4 text-center">
              <h1 class="h3" id="exam-grace-heading">Exam time limit expired</h1>
              <p id="exam-grace-message" role="status">Checking your saving period…</p>
              <div
                class="display-6 mb-3"
                id="exam-grace-countdown"
                role="timer"
                aria-label="Saving time remaining"
              ></div>
              <button type="button" class="btn btn-primary d-none" id="exam-grace-retry">
                Try again
              </button>
            </div>
          </div>
        `,
      }),
    );
  }),
);

export default router;

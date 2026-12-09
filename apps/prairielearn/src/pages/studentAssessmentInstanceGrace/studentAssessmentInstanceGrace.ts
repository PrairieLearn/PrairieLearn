import { Router } from 'express';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { getStudentAssessmentInstanceUrl } from '../../lib/client/submission-grace.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import {
  canUseOrdinaryExamOverview,
  isSubmissionGraceEnabled,
} from '../../lib/submission-grace-context.js';
import { selectOptionalAuthorizedAssessmentInstance } from '../../middlewares/selectAndAuthzAssessmentInstance.js';

const router = Router({ mergeParams: true });
const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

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

export default router;

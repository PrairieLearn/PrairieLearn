import { Router } from 'express';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { HttpStatusError } from '@prairielearn/error';
import { html } from '@prairielearn/html';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { ExamGraceStatus } from '../../components/ExamGraceStatus.js';
import { PageLayout } from '../../components/PageLayout.js';
import { assessmentInstanceLabel } from '../../lib/assessment.shared.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { getAssessmentInstanceTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { selectOptionalExamGraceInstance } from '../../lib/exam-grace-context.js';
import { features } from '../../lib/features/index.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { selectAssessmentSetById } from '../../models/assessment-set.js';

const router = Router({ mergeParams: true });
const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res, next) => {
    const params = parseRequestParams(req, ParamsSchema);
    if (!(await features.enabledFromLocals('exam-grace-period', res.locals))) return next();
    // Ordinary exam access may have ended; this lookup still enforces ownership.
    const current = await selectOptionalExamGraceInstance({
      assessmentInstanceId: params.assessment_instance_id,
      courseId: res.locals.course.id,
      courseInstanceId: res.locals.course_instance.id,
      userId: res.locals.user.id,
    });
    if (current?.assessment.type !== 'Exam' || current.assessment.assessment_set_id === null) {
      throw new HttpStatusError(403, 'Access denied');
    }
    const assessmentSet = await selectAssessmentSetById(current.assessment.assessment_set_id);
    const instanceLabel = assessmentInstanceLabel(
      current.assessment_instance,
      current.assessment,
      assessmentSet,
    );
    const ids = {
      courseInstanceId: res.locals.course_instance.id,
      assessmentInstanceId: params.assessment_instance_id,
    };
    res.send(
      PageLayout({
        resLocals: {
          ...res.locals,
          ...current,
          assessment_set: assessmentSet,
          assessment_instance_label: instanceLabel,
        },
        pageTitle: 'Exam saving period',
        navContext: { type: 'student', page: 'assessment_instance' },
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
          <div class="card mb-4">
            <div class="card-header bg-primary text-white">
              <h1>${instanceLabel}: ${current.assessment.title}</h1>
            </div>
            <div class="card-body">
              <h2 class="h3" id="exam-grace-heading">Time limit expired</h2>
              ${ExamGraceStatus()}
            </div>
          </div>
        `,
      }),
    );
  }),
);

export default router;

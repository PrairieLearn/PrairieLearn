import { Router } from 'express';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import selectAndAuthzAssessmentInstance from '../../middlewares/selectAndAuthzAssessmentInstance.js';
import studentAssessmentAccess from '../../middlewares/studentAssessmentAccess.js';

const router = Router({ mergeParams: true });

router.use(selectAndAuthzAssessmentInstance);
router.use(studentAssessmentAccess);

router.get(
  '/',
  typedAsyncHandler<'assessment-instance'>(async (_req, res, next) => {
    if (res.locals.assessment.type !== 'Exam') return next();

    res.set('Cache-Control', 'private, no-store');
    res.send(
      JSON.stringify({
        serverNow: res.locals.req_date.toISOString(),
        serverRemainingMS: res.locals.assessment_instance_remaining_ms,
        serverTimeLimitMS: res.locals.assessment_instance_time_limit_ms,
        untimed:
          res.locals.assessment_instance_remaining_ms === null &&
          res.locals.assessment_instance.open &&
          res.locals.authz_result.active &&
          res.locals.authz_result.authorized_edit,
      }),
    );
  }),
);

export default router;

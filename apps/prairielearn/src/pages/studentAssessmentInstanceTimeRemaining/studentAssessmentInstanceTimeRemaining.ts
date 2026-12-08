import { Router } from 'express';

import { createExamGraceContext } from '../../lib/exam-grace-context.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import selectAndAuthzAssessmentInstance from '../../middlewares/selectAndAuthzAssessmentInstance.js';
import studentAssessmentAccess from '../../middlewares/studentAssessmentAccess.js';

const router = Router({ mergeParams: true });

router.use(selectAndAuthzAssessmentInstance);
router.use(studentAssessmentAccess);

router.get(
  '/',
  typedAsyncHandler<'assessment-instance'>(async (req, res, next) => {
    if (res.locals.assessment.type !== 'Exam') return next();

    // Deliver the grant and its timer together, even for extensions shorter than one polling interval.
    const includeGrant = req.get('X-Exam-Grace') === '1';
    if (includeGrant) res.set('Cache-Control', 'private, no-store');
    const context = includeGrant ? await createExamGraceContext(res.locals) : null;
    res.send(
      JSON.stringify({
        ...(includeGrant
          ? {
              examGrace: context === 'untimed' ? null : context,
              serverNow: res.locals.req_date.toISOString(),
            }
          : {}),
        serverRemainingMS: res.locals.assessment_instance_remaining_ms,
        serverTimeLimitMS: res.locals.assessment_instance_time_limit_ms,
      }),
    );
  }),
);

export default router;

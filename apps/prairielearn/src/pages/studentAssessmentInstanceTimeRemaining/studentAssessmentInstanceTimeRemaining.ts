import { Router } from 'express';
import { z } from 'zod';

import { IdSchema, parseRequest } from '@prairielearn/zod';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import {
  getSubmissionGraceStatus,
  requireSubmissionGraceAccess,
} from '../../lib/submission-grace.js';
import { getCurrentRequestDate } from '../../middlewares/date.js';
import selectAndAuthzAssessmentInstance from '../../middlewares/selectAndAuthzAssessmentInstance.js';
import studentAssessmentAccess from '../../middlewares/studentAssessmentAccess.js';

const router = Router({ mergeParams: true });

const GetRequestSchemas = {
  params: z.object({ assessment_instance_id: IdSchema }),
  query: z.object({ grace: z.literal('1').optional() }),
};

// A PrairieTest reservation can end before the saving window closes. Check grace
// access before the ordinary timer's current-access middleware.
router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res, next) => {
    const { params, query } = parseRequest(req, GetRequestSchemas);
    if (!query.grace) return next();

    res.set('Cache-Control', 'private, no-store');
    const grace = await requireSubmissionGraceAccess(
      req,
      res.locals,
      params.assessment_instance_id,
      'status',
    );
    res.json(
      grace.deadline === null
        ? { phase: 'untimed' }
        : getSubmissionGraceStatus(grace, getCurrentRequestDate(res.locals)),
    );
  }),
);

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

import { Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema, JsonFromStringSchema, parseRequest } from '@prairielearn/zod';

import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { isEnterprise } from '../../lib/license.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import {
  finishSubmissionGracePeriod,
  requireSubmissionGraceAccess,
  saveSubmissionDuringGracePeriod,
} from '../../lib/submission-grace.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate, getRequestReceivedDate } from '../../middlewares/date.js';

const router = Router({ mergeParams: true });

const PostRequestSchemas = {
  params: z.object({ assessment_instance_id: IdSchema }),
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

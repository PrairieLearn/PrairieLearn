import { Router } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { assertNever } from '@prairielearn/utils';
import { IdSchema, JsonFromStringSchema, parseRequest } from '@prairielearn/zod';

import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { isEnterprise } from '../../lib/license.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import {
  finishSubmissionGracePeriod,
  getSubmissionGracePeriodStatus,
  requireSubmissionGracePeriodAccess,
  saveSubmissionDuringGracePeriod,
} from '../../lib/submission-grace-period.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate } from '../../middlewares/date.js';

const router = Router({ mergeParams: true });

const GetRequestSchemas = {
  params: z.object({ assessment_instance_id: IdSchema }),
};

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

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    const { params } = parseRequest(req, GetRequestSchemas);
    res.set('Cache-Control', 'private, no-store');
    const gracePeriod = await requireSubmissionGracePeriodAccess(
      req,
      res.locals,
      params.assessment_instance_id,
      'status',
    );
    res.json(
      gracePeriod.deadline === null
        ? { phase: 'untimed' }
        : getSubmissionGracePeriodStatus(gracePeriod, getCurrentRequestDate(res.locals)),
    );
  }),
);

router.post(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    const { params, body } = parseRequest(req, PostRequestSchemas);
    switch (body.__action) {
      case 'save': {
        const gracePeriod = await requireSubmissionGracePeriodAccess(
          req,
          res.locals,
          params.assessment_instance_id,
          'save',
        );
        // Reject saves initiated against a stale deadline (for example, if a proctor
        // extended the exam time limit or reservation since the client fetched status).
        if (Date.parse(body.deadline) !== gracePeriod.deadline.getTime()) {
          throw new HttpStatusError(403, 'The exam deadline has changed');
        }
        const saved = await saveSubmissionDuringGracePeriod({
          context: {
            ...gracePeriod,
            hasQuestionPlanGrants: async (question) =>
              !isEnterprise() || (await checkPlanGrantsForQuestion(res.locals, question)),
          },
          variantId: body.variantId,
          gracePeriodSaveUuid: body.saveId,
          formData: body.formData,
          requestDate: res.locals.req_date,
          getClientFingerprintId: () => getClientFingerprintId(req, res),
          course: res.locals.course,
        });
        res.json(saved);
        return;
      }
      case 'finish': {
        const gracePeriod = await requireSubmissionGracePeriodAccess(
          req,
          res.locals,
          params.assessment_instance_id,
          'finish',
        );
        if (gracePeriod.deadline === null) {
          res.json({ status: 'untimed' });
          return;
        }
        const result = await finishSubmissionGracePeriod({
          context: gracePeriod,
          now: () => getCurrentRequestDate(res.locals),
          getClientFingerprintId: () => getClientFingerprintId(req, res),
        });
        res.json(result);
        return;
      }
      default:
        assertNever(body);
    }
  }),
);

export default router;

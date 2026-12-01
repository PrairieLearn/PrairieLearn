import { timingSafeEqual } from 'node:crypto';

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { z } from 'zod';

import { UsageReportSchema } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { parseRequest, parseRequestParams } from '@prairielearn/zod';

import { config } from '../../lib/config.js';
import { autoApproveReview } from '../lib/course-agent/apply-changes.js';
import { recordCourseAgentUsageReport } from '../lib/course-agent/usage.js';

/** Requests from the course agent service, which authenticates with its service token. */
const router = Router();

router.use((req, _res, next) => {
  const supplied = Buffer.from(req.headers.authorization ?? '');
  // Accept every configured token so the Worker's secret can rotate before or after PL's.
  const authorized = (config.courseAgentServiceToken ?? []).some((token) => {
    const expected = Buffer.from(`Bearer ${token}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
  if (!authorized) throw new HttpStatusError(401, 'Unauthorized');
  next();
});

const UsageRequestSchemas = {
  params: z.strictObject({ agentId: z.uuid() }),
  body: UsageReportSchema,
};

router.post(
  '/conversations/:agentId/usage',
  asyncHandler(async (req, res) => {
    const { params, body } = parseRequest(req, UsageRequestSchemas);
    // Denials are decisions, not errors: the Worker reads them from a 200 response.
    res.json(await recordCourseAgentUsageReport(params.agentId, body));
  }),
);

const AutoApproveParamsSchema = z.strictObject({ agentId: z.uuid(), reviewId: z.uuid() });

router.post(
  '/conversations/:agentId/reviews/:reviewId/request-auto-approval',
  asyncHandler(async (req, res) => {
    const params = parseRequestParams(req, AutoApproveParamsSchema);
    res.json(await autoApproveReview(params.agentId, params.reviewId));
  }),
);

export default router;

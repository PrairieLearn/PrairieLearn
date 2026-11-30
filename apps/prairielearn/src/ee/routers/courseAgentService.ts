import { timingSafeEqual } from 'node:crypto';

import { type ErrorRequestHandler, Router } from 'express';
import { z } from 'zod';

import { AutoApproveRequestSchema, UsageReportSchema } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { parseRequest } from '@prairielearn/zod';

import { config } from '../../lib/config.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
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
  query: z.strictObject({}),
  body: UsageReportSchema,
};

router.post(
  '/conversations/:agentId/usage',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { params, body } = parseRequest(req, UsageRequestSchemas);
    // Denials are decisions, not errors: the Worker reads them from a 200 response.
    res.json(await recordCourseAgentUsageReport(params.agentId, body));
  }),
);

const AutoApproveRequestSchemas = {
  params: z.strictObject({ agentId: z.uuid(), reviewId: z.uuid() }),
  query: z.strictObject({}),
  body: AutoApproveRequestSchema,
};

router.post(
  '/conversations/:agentId/reviews/:reviewId/request-auto-approval',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { params, body } = parseRequest(req, AutoApproveRequestSchemas);
    res.json(await autoApproveReview(params.agentId, params.reviewId, body.kind));
  }),
);

// The service shows a refusal's message to the agent, so client errors are sent as JSON.
router.use(((err, req, res, next) => {
  if (err instanceof HttpStatusError && err.status < 500 && !res.headersSent) {
    res.status(err.status).send({ message: err.message });
    return;
  }
  next(err);
}) satisfies ErrorRequestHandler);

export default router;

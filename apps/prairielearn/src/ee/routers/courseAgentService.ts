import { timingSafeEqual } from 'node:crypto';

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { z } from 'zod';

import { ApplyChangesInput, UsageReportSchema } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { IdSchema, parseRequest, parseRequestParams } from '@prairielearn/zod';

import { config } from '../../lib/config.js';
import { currentScoutAccess } from '../lib/course-agent/access.js';
import { applyReviewedChanges, getAppliedChanges } from '../lib/course-agent/apply-changes.js';
import { recordCourseAgentUsageReport } from '../lib/course-agent/usage.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../models/course-agent-conversation.js';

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

const AccessParamsSchema = z.strictObject({ agentId: z.uuid() });
router.get(
  '/conversations/:agentId/access',
  asyncHandler(async (req, res) => {
    const { agentId } = parseRequestParams(req, AccessParamsSchema);
    const conversation = await selectOptionalCourseAgentConversationByAgentId(agentId);
    if (!conversation || !(await currentScoutAccess(conversation))) {
      throw new HttpStatusError(403, 'Scout permissions changed.');
    }
    res.sendStatus(204);
  }),
);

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

const ApplyChangesRequestSchemas = {
  params: z.strictObject({ agentId: z.uuid() }),
  body: ApplyChangesInput,
};

router.post(
  '/conversations/:agentId/changes',
  asyncHandler(async (req, res) => {
    const { params, body } = parseRequest(req, ApplyChangesRequestSchemas);
    // A refusal is an answer, not an error: the Worker reads it from a 200 response.
    res.json(await applyReviewedChanges(params.agentId, body.reviewId));
  }),
);

const AppliedChangesRequestSchemas = {
  params: z.strictObject({ agentId: z.uuid(), jobSequenceId: IdSchema }),
  query: z.object({ type: z.enum(['local', 'github']) }),
};

router.get(
  '/conversations/:agentId/changes/:jobSequenceId',
  asyncHandler(async (req, res) => {
    const { params, query } = parseRequest(req, AppliedChangesRequestSchemas);
    res.json(await getAppliedChanges(params.agentId, params.jobSequenceId, query.type));
  }),
);

export default router;

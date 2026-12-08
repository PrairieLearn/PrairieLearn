import { TRPCClientError } from '@trpc/client';

import {
  type ExamGraceClientContext,
  rememberExamGraceToken,
} from '../../../src/lib/client/exam-grace.js';
import type { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';

const requestOptions = () => ({ signal: AbortSignal.timeout(5_000) });

export function createExamGraceStatusRequests(
  client: ReturnType<typeof createAssessmentInstanceTrpcClient>,
  initialToken: string | null,
) {
  let token = initialToken;
  const refreshContext = async () => {
    const context = await client.examGrace.context.query(undefined, requestOptions());
    token = context.token;
    rememberExamGraceToken(context);
    return context;
  };
  const readStatus = async (token: string, context?: ExamGraceClientContext) => {
    const startedAt = performance.now();
    const status = await client.examGrace.status.query({ token }, requestOptions());
    return { status, startedAt, context };
  };
  const loadFresh = async () => {
    const context = await refreshContext();
    return await readStatus(context.token, context);
  };
  const load = async () => {
    if (token) {
      try {
        return await readStatus(token);
      } catch (error) {
        if (!(error instanceof TRPCClientError) || error.data?.code !== 'FORBIDDEN') throw error;
        // A proctor may have restored access by extending the exam deadline.
      }
    }
    return await loadFresh();
  };
  const finish = async () => {
    const finishToken = token ?? (await refreshContext()).token;
    return await client.examGrace.finish.mutate({ token: finishToken }, requestOptions());
  };
  return { load, refreshContext, finish };
}

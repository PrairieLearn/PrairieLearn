import { TRPCClientError } from '@trpc/client';

import { rememberExamGraceToken } from '../../../src/lib/client/exam-grace.js';
import type { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';

export function examGraceRequestOptions(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(5_000);
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

export function isExamGraceForbidden(error: unknown) {
  return error instanceof TRPCClientError && error.data?.code === 'FORBIDDEN';
}

export function createExamGraceStatusRequests(
  client: ReturnType<typeof createAssessmentInstanceTrpcClient>,
  initialToken: string | null,
) {
  let token = initialToken;
  const refreshContext = async () => {
    const context = await client.examGrace.context.query(undefined, examGraceRequestOptions());
    token = context?.token ?? null;
    if (context) rememberExamGraceToken(context);
    return context;
  };
  const readStatus = async (token: string) => {
    const startedAt = performance.now();
    const status = await client.examGrace.status.query({ token }, examGraceRequestOptions());
    return { status, startedAt };
  };
  const loadFresh = async () => {
    const context = await refreshContext();
    return context
      ? await readStatus(context.token)
      : { status: { phase: 'untimed' as const }, startedAt: performance.now() };
  };
  const load = async () => {
    if (token) {
      try {
        return await readStatus(token);
      } catch (error) {
        if (!isExamGraceForbidden(error)) throw error;
        // A proctor may have restored access by extending the exam deadline.
      }
    }
    return await loadFresh();
  };
  const finish = async () => {
    const finishToken = token ?? (await refreshContext())?.token;
    if (!finishToken) return { status: 'untimed' as const };
    try {
      return await client.examGrace.finish.mutate(
        { token: finishToken },
        examGraceRequestOptions(),
      );
    } catch (error) {
      if (!isExamGraceForbidden(error)) throw error;
      // A proctor can extend the exam between the finishing status and this mutation.
      const current = await loadFresh();
      if (current.status.phase === 'untimed') return { status: 'untimed' as const };
      if (current.status.phase === 'grace' || current.status.phase === 'finishing') {
        return { status: 'waiting' as const };
      }
      if (current.status.phase !== 'active') throw error;
      return { status: 'active' as const };
    }
  };
  return { load, finish };
}

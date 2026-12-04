import { createTRPCClient, httpLink } from '@trpc/client';
import superjson from 'superjson';

import { getAssessmentInstanceTrpcUrl } from '../../lib/client/url.js';

import type { AssessmentInstanceRouter } from './trpc.js';

export interface AssessmentInstanceTrpcClientOptions {
  csrfToken: string;
  courseInstanceId: string;
  assessmentInstanceId: string;
  urlBase?: string;
}

export function createAssessmentInstanceTrpcClient({
  csrfToken,
  urlBase = '',
  ...ids
}: AssessmentInstanceTrpcClientOptions) {
  return createTRPCClient<AssessmentInstanceRouter>({
    links: [
      httpLink({
        url: `${urlBase}${getAssessmentInstanceTrpcUrl(ids)}`,
        transformer: superjson,
        headers: { 'X-TRPC': 'true', 'X-CSRF-Token': csrfToken },
      }),
    ],
  });
}

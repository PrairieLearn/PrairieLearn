import { TRPCClientError, createTRPCClient, httpLink } from '@trpc/client';
import superjson from 'superjson';

import type { InstanceQuestionRouter } from './trpc.js';

export interface InstanceQuestionTrpcClientOptions {
  csrfToken: string;
  url: string;
}

export function createInstanceQuestionTrpcClient({
  csrfToken,
  url,
}: InstanceQuestionTrpcClientOptions) {
  return createTRPCClient<InstanceQuestionRouter>({
    links: [
      httpLink({
        url,
        async fetch(input, init) {
          const response = await fetch(input, init);
          // Proxies can return plain text for a large request before it reaches tRPC.
          if (!response.ok && !response.headers.get('content-type')?.includes('application/json')) {
            throw new TRPCClientError(response.statusText, { meta: { response } });
          }
          return response;
        },
        headers: { 'X-TRPC': 'true', 'X-CSRF-Token': csrfToken },
        transformer: superjson,
      }),
    ],
  });
}

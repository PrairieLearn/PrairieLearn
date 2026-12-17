import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';

import { createCourseTrpcClient } from '../../../trpc/course/client.js';
import { TRPCProvider } from '../../../trpc/course/context.js';

import { Conversations } from './Conversations.js';

export function CourseAgentChat({
  courseId,
  courseInstanceId,
  courseShortName,
  authnUserId,
  trpcCsrfToken,
  chatCsrfToken,
  active,
  showConversationStats,
  onClose,
}: {
  courseId: string;
  courseInstanceId?: string;
  courseShortName: string | null;
  authnUserId: string;
  trpcCsrfToken: string;
  chatCsrfToken: string;
  active: boolean;
  showConversationStats: boolean;
  onClose: () => void;
}) {
  const [queryClient] = useState(() => new QueryClient());
  const [trpcClient] = useState(() =>
    createCourseTrpcClient({ courseId, courseInstanceId, csrfToken: trpcCsrfToken }),
  );
  return (
    <QueryClientProviderDebug client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <Conversations
          courseId={courseId}
          courseInstanceId={courseInstanceId}
          courseShortName={courseShortName}
          authnUserId={authnUserId}
          chatCsrfToken={chatCsrfToken}
          active={active}
          showConversationStats={showConversationStats}
          onClose={onClose}
        />
      </TRPCProvider>
    </QueryClientProviderDebug>
  );
}

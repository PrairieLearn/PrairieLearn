import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';

import { createCourseTrpcClient } from '../../../trpc/course/client.js';
import { TRPCProvider } from '../../../trpc/course/context.js';

import { Conversations } from './Conversations.js';

export function CourseAgentChat({
  courseId,
  courseShortName,
  authnUserId,
  trpcCsrfToken,
  chatCsrfToken,
  active,
  showConversationStats,
  headerTitleContainer,
  headerActionsContainer,
}: {
  courseId: string;
  courseShortName: string | null;
  authnUserId: string;
  trpcCsrfToken: string;
  chatCsrfToken: string;
  active: boolean;
  showConversationStats: boolean;
  headerTitleContainer: HTMLDivElement | null;
  headerActionsContainer: HTMLDivElement | null;
}) {
  const [queryClient] = useState(() => new QueryClient());
  const [trpcClient] = useState(() =>
    createCourseTrpcClient({ courseId, csrfToken: trpcCsrfToken }),
  );
  return (
    <QueryClientProviderDebug client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <Conversations
          courseId={courseId}
          courseShortName={courseShortName}
          authnUserId={authnUserId}
          chatCsrfToken={chatCsrfToken}
          active={active}
          showConversationStats={showConversationStats}
          headerTitleContainer={headerTitleContainer}
          headerActionsContainer={headerActionsContainer}
        />
      </TRPCProvider>
    </QueryClientProviderDebug>
  );
}

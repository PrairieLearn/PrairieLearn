import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';

import { createCourseTrpcClient } from '../../../trpc/course/client.js';
import { TRPCProvider as CourseTRPCProvider } from '../../../trpc/course/context.js';
import { createUserTrpcClient } from '../../../trpc/user/client.js';
import { TRPCProvider as UserTRPCProvider } from '../../../trpc/user/context.js';

import { Conversations } from './Conversations.js';

export function CourseAgentChat({
  courseId,
  courseShortName,
  authnUserId,
  timezone,
  trpcCsrfToken,
  userTrpcCsrfToken,
  chatCsrfToken,
  billingEnabled,
  active,
  showConversationStats,
  onClose,
}: {
  courseId: string;
  courseShortName: string | null;
  authnUserId: string;
  timezone: string;
  trpcCsrfToken: string;
  userTrpcCsrfToken: string;
  chatCsrfToken: string;
  billingEnabled: boolean;
  active: boolean;
  showConversationStats: boolean;
  onClose: () => void;
}) {
  const [queryClient] = useState(() => new QueryClient());
  const [courseTrpcClient] = useState(() =>
    createCourseTrpcClient({ courseId, csrfToken: trpcCsrfToken }),
  );
  const [userTrpcClient] = useState(() => createUserTrpcClient({ csrfToken: userTrpcCsrfToken }));
  return (
    <QueryClientProviderDebug client={queryClient}>
      <UserTRPCProvider trpcClient={userTrpcClient} queryClient={queryClient}>
        <CourseTRPCProvider trpcClient={courseTrpcClient} queryClient={queryClient}>
          <Conversations
            courseId={courseId}
            courseShortName={courseShortName}
            authnUserId={authnUserId}
            timezone={timezone}
            chatCsrfToken={chatCsrfToken}
            billingEnabled={billingEnabled}
            active={active}
            showConversationStats={showConversationStats}
            onClose={onClose}
          />
        </CourseTRPCProvider>
      </UserTRPCProvider>
    </QueryClientProviderDebug>
  );
}

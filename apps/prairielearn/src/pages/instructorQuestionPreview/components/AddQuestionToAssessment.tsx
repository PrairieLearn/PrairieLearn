import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Alert, Button } from 'react-bootstrap';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';

import type { PublicCourseInstance } from '../../../lib/client/safe-db-types.js';
import { createCourseTrpcClient } from '../../../trpc/course/client.js';
import { TRPCProvider } from '../../../trpc/course/context.js';
import { AssessmentMembershipModal } from '../../instructorQuestions/components/AssessmentMembershipModal.js';
import type { SelectedQuestion } from '../../instructorQuestions/components/SelectedQuestionList.js';

export interface AddQuestionToAssessmentProps {
  question: SelectedQuestion;
  courseInstances: PublicCourseInstance[];
  courseId: string;
  courseInstanceId?: string;
  urlPrefix: string;
  trpcCsrfToken: string;
}

export function AddQuestionToAssessment({
  question,
  courseInstances,
  courseId,
  courseInstanceId,
  urlPrefix,
  trpcCsrfToken,
}: AddQuestionToAssessmentProps) {
  const [queryClient] = useState(() => new QueryClient());
  const [trpcClient] = useState(() =>
    createCourseTrpcClient({ csrfToken: trpcCsrfToken, courseId, courseInstanceId }),
  );
  const [show, setShow] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  return (
    <>
      <Button variant="outline-primary" size="sm" onClick={() => setShow(true)}>
        Add to assessments
      </Button>
      {successMessage && (
        <Alert
          variant="success"
          className="mt-2 mb-0"
          dismissible
          onClose={() => setSuccessMessage(null)}
        >
          {successMessage}
        </Alert>
      )}
      <QueryClientProviderDebug client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <AssessmentMembershipModal
            mode="add"
            show={show}
            selectedQuestions={[question]}
            showSelectedQuestions={false}
            courseInstances={courseInstances}
            currentCourseInstanceId={courseInstanceId}
            urlPrefix={urlPrefix}
            onActionSuccess={setSuccessMessage}
            onHide={() => setShow(false)}
          />
        </TRPCProvider>
      </QueryClientProviderDebug>
    </>
  );
}

AddQuestionToAssessment.displayName = 'AddQuestionToAssessment';

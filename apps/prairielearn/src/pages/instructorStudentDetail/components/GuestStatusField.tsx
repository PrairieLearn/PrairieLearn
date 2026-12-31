import { useMutation } from '@tanstack/react-query';
import { Form } from 'react-bootstrap';

import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { useTRPC } from '../../../trpc/courseInstance/context.js';
import type { EnrollmentsError } from '../../../trpc/courseInstance/enrollments.js';

export function GuestStatusField({
  enrollmentId,
  isGuest,
  onChange,
}: {
  enrollmentId: string;
  isGuest: boolean;
  onChange: (isGuest: boolean) => void;
}) {
  const trpc = useTRPC();
  const mutation = useMutation(
    trpc.enrollments.setGuest.mutationOptions({
      onSuccess: (_result, variables) => onChange(variables.isGuest),
    }),
  );

  return (
    <div className="mt-3">
      <Form.Check
        type="switch"
        id="guest-status"
        label="Guest"
        checked={isGuest}
        disabled={mutation.isPending}
        aria-describedby="guest-status-help"
        onChange={(e) =>
          mutation.mutate({ enrollmentIds: [enrollmentId], isGuest: e.currentTarget.checked })
        }
      />
      <div className="form-text" id="guest-status-help">
        Guests are managed by hand: synchronizing the student list never adds, changes, or removes
        them. This doesn't affect access or grading.
      </div>
      <AppErrorAlert
        error={getAppError<EnrollmentsError['SetGuest']>(mutation.error)}
        render={{ UNKNOWN: ({ message }) => message }}
        onDismiss={() => mutation.reset()}
      />
    </div>
  );
}

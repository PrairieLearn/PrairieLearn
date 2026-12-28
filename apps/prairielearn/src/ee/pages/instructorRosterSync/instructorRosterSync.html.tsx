import { QueryClient, useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Alert, Button, Form, Spinner } from 'react-bootstrap';

import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert, QueryClientProviderDebug } from '@prairielearn/trpc/react';

import { FriendlyDate } from '../../../components/FriendlyDate.js';
import { getCourseInstanceRosterSyncUrl } from '../../../lib/client/url.js';
import { createCourseInstanceTrpcClient } from '../../../trpc/courseInstance/client.js';
import { TRPCProvider, useTRPC } from '../../../trpc/courseInstance/context.js';
import type { RosterSyncRouterError } from '../../../trpc/courseInstance/roster-sync.js';

export interface RosterSyncLink {
  id: string;
  name: string;
  lastSyncedAt: Date | null;
  /** Why this LMS course can't be synced, or null if it can. */
  problem: string | null;
}

function RosterSyncStartCard({
  courseInstanceId,
  links,
  timezone,
}: {
  courseInstanceId: string;
  links: RosterSyncLink[];
  timezone: string;
}) {
  const trpc = useTRPC();
  const [selectedLinkId, setSelectedLinkId] = useState(
    () => links.find((link) => link.problem === null)?.id ?? null,
  );
  const fetchMutation = useMutation(
    trpc.rosterSync.fetch.mutationOptions({
      onSuccess: ({ operationId }) => {
        window.location.href = getCourseInstanceRosterSyncUrl(courseInstanceId, operationId);
      },
    }),
  );
  // Stay busy after a successful fetch until the browser has left this page.
  const isFetching = fetchMutation.isPending || fetchMutation.isSuccess;

  return (
    <div className="card mb-4">
      <div className="card-header bg-primary text-white">
        <h1>Sync students from your LMS</h1>
      </div>
      <div className="card-body">
        <p>
          PrairieLearn will fetch the roster and show you what would change.{' '}
          <strong>Nothing changes until you review it.</strong>
        </p>

        <AppErrorAlert
          error={getAppError<RosterSyncRouterError['Fetch']>(fetchMutation.error)}
          render={{ UNKNOWN: ({ message }) => message }}
          onDismiss={() => fetchMutation.reset()}
        />

        {links.length === 0 ? (
          <Alert variant="info" className="mb-0">
            This course instance isn't connected to an LMS course.{' '}
            <a
              href="https://docs.prairielearn.com/lmsIntegrationInstructor/"
              target="_blank"
              rel="noreferrer"
            >
              Learn how to connect one
            </a>
            .
          </Alert>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (selectedLinkId) fetchMutation.mutate({ lti13CourseInstanceId: selectedLinkId });
            }}
          >
            <fieldset className="mb-3" disabled={isFetching}>
              <legend className="form-label fs-6">LMS course</legend>
              {links.map((link) => (
                <Form.Check key={link.id} type="radio" id={`lms-course-${link.id}`}>
                  <Form.Check.Input
                    type="radio"
                    name="lms-course"
                    checked={selectedLinkId === link.id}
                    disabled={link.problem !== null}
                    aria-describedby={`lms-course-${link.id}-help`}
                    onChange={() => setSelectedLinkId(link.id)}
                  />
                  <Form.Check.Label>{link.name}</Form.Check.Label>
                  <div id={`lms-course-${link.id}-help`} className="form-text mt-0">
                    {link.problem ??
                      (link.lastSyncedAt ? (
                        <>
                          Last synced <FriendlyDate date={link.lastSyncedAt} timezone={timezone} />
                        </>
                      ) : (
                        'Never synced'
                      ))}
                  </div>
                </Form.Check>
              ))}
            </fieldset>
            <Button type="submit" disabled={selectedLinkId === null || isFetching}>
              {isFetching ? (
                <>
                  <Spinner size="sm" className="me-2" aria-hidden="true" />
                  Fetching roster...
                </>
              ) : (
                'Fetch roster'
              )}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

export function InstructorRosterSync({
  trpcCsrfToken,
  ...props
}: {
  courseInstanceId: string;
  links: RosterSyncLink[];
  timezone: string;
  trpcCsrfToken: string;
}) {
  const [queryClient] = useState(() => new QueryClient());
  const [trpcClient] = useState(() =>
    createCourseInstanceTrpcClient({
      csrfToken: trpcCsrfToken,
      courseInstanceId: props.courseInstanceId,
    }),
  );
  return (
    <QueryClientProviderDebug client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <RosterSyncStartCard {...props} />
      </TRPCProvider>
    </QueryClientProviderDebug>
  );
}
InstructorRosterSync.displayName = 'InstructorRosterSync';

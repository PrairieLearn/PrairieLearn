import { QueryClient, useMutation } from '@tanstack/react-query';
import clsx from 'clsx';
import { type ReactNode, useState } from 'react';
import { Alert, Button } from 'react-bootstrap';

import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert, QueryClientProviderDebug } from '@prairielearn/trpc/react';
import { IndeterminateCheckbox } from '@prairielearn/ui';

import { EnrollmentStatusIcon } from '../../../../components/EnrollmentStatusIcon.js';
import { FriendlyDate } from '../../../../components/FriendlyDate.js';
import {
  getCourseInstanceRosterSyncUrl,
  getCourseInstanceStudentsUrl,
  getStudentEnrollmentUrl,
} from '../../../../lib/client/url.js';
import { createCourseInstanceTrpcClient } from '../../../../trpc/courseInstance/client.js';
import { TRPCProvider, useTRPC } from '../../../../trpc/courseInstance/context.js';
import type { RosterSyncRouterError } from '../../../../trpc/courseInstance/roster-sync.js';
import type {
  RosterSyncPreview,
  RosterSyncPreviewItem,
} from '../../../lib/lti13-roster-sync-preview.js';
import type { RosterSyncReviewedChange } from '../../../lib/lti13-roster-sync-snapshot.js';

function pluralizeStudents(count: number): string {
  return `${count} student${count === 1 ? '' : 's'}`;
}

function StudentName({
  item,
  courseInstanceId,
}: {
  item: RosterSyncPreviewItem;
  courseInstanceId: string;
}) {
  const primary = item.name ?? item.uid ?? item.uin;
  return (
    <span className="d-flex flex-column text-break">
      {item.enrollmentId ? (
        // Open a new tab so that the instructor doesn't lose their selections.
        <a
          href={getStudentEnrollmentUrl(courseInstanceId, item.enrollmentId)}
          target="_blank"
          rel="noreferrer"
        >
          {primary}
        </a>
      ) : (
        <span>{primary}</span>
      )}
      {item.name && item.uid && <span className="text-muted small">{item.uid}</span>}
    </span>
  );
}

function CurrentStatus({ item }: { item: RosterSyncPreviewItem }) {
  return item.currentStatus ? (
    <EnrollmentStatusIcon type="text" status={item.currentStatus} />
  ) : (
    <span className="text-muted">Not enrolled</span>
  );
}

function ChangeSection({
  id,
  title,
  description,
  icon,
  iconClassName,
  items,
  selectedKeys,
  getResult,
  courseInstanceId,
  onSelectionChange,
}: {
  id: string;
  title: string;
  description: ReactNode;
  icon: string;
  iconClassName: string;
  items: RosterSyncPreviewItem[];
  selectedKeys: ReadonlySet<string>;
  /** What happens to the student if they're selected. */
  getResult: (item: RosterSyncPreviewItem) => string;
  courseInstanceId: string;
  onSelectionChange: (keys: string[], selected: boolean) => void;
}) {
  if (items.length === 0) return null;
  const selectedCount = items.filter((item) => selectedKeys.has(item.key)).length;

  return (
    <section className="mb-4" aria-labelledby={`${id}-title`}>
      <div className="d-flex flex-wrap flex-sm-nowrap align-items-center gap-3 mb-2">
        <div
          className={clsx(
            'rounded d-flex align-items-center justify-content-center flex-shrink-0',
            iconClassName,
          )}
          style={{ width: '2.5rem', height: '2.5rem' }}
        >
          <i className={clsx('bi fs-5', icon)} aria-hidden="true" />
        </div>
        <div>
          <h2 className="h5 mb-0" id={`${id}-title`}>
            {title}
          </h2>
          <div className="text-muted small">{description}</div>
        </div>
        <span className="ms-auto text-nowrap small text-muted">
          {selectedCount} of {items.length} selected
        </span>
      </div>
      <div className="border rounded overflow-auto" style={{ maxHeight: '28rem' }}>
        <table
          className="table table-sm table-hover align-middle mb-0"
          aria-labelledby={`${id}-title`}
          style={{ tableLayout: 'fixed', minWidth: '36rem' }}
        >
          <thead className="sticky-top">
            <tr>
              <th scope="col" className="ps-3" style={{ width: '3rem' }}>
                <IndeterminateCheckbox
                  checked={selectedCount === items.length}
                  indeterminate={selectedCount > 0 && selectedCount < items.length}
                  aria-label={`Select all: ${title}`}
                  onChange={() =>
                    onSelectionChange(
                      items.map((item) => item.key),
                      selectedCount < items.length,
                    )
                  }
                />
              </th>
              <th scope="col">Student</th>
              <th scope="col" style={{ width: '20%' }}>
                UIN
              </th>
              <th scope="col" style={{ width: '20%' }}>
                Now
              </th>
              <th scope="col" style={{ width: '20%' }}>
                After sync
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const isSelected = selectedKeys.has(item.key);
              return (
                <tr key={item.key}>
                  <td className="ps-3">
                    <input
                      type="checkbox"
                      className="form-check-input"
                      checked={isSelected}
                      aria-label={`Select ${item.name ?? item.uid ?? item.uin}`}
                      onChange={() => onSelectionChange([item.key], !isSelected)}
                    />
                  </td>
                  <td>
                    <StudentName item={item} courseInstanceId={courseInstanceId} />
                  </td>
                  <td>{item.uin ?? '—'}</td>
                  <td>
                    <CurrentStatus item={item} />
                  </td>
                  <td>
                    {isSelected ? (
                      <span className="fw-medium">{getResult(item)}</span>
                    ) : (
                      <span className="text-muted">No change</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

interface RosterSyncReviewProps {
  courseInstanceId: string;
  operationId: string;
  selfEnrollmentEnabled: boolean;
  linkName: string;
  fetchedAt: Date;
  timezone: string;
  preview: RosterSyncPreview;
}

function RosterSyncResult({
  courseInstanceId,
  invitedCount,
  removedCount,
  deletedInvitationCount,
  staleItems,
}: {
  courseInstanceId: string;
  invitedCount: number;
  removedCount: number;
  deletedInvitationCount: number;
  staleItems: RosterSyncPreviewItem[];
}) {
  return (
    <div className="card mb-4">
      <div className="card-header bg-primary text-white">
        <h1>Sync complete</h1>
      </div>
      <div className="card-body">
        <ul className="mb-0">
          <li>{pluralizeStudents(invitedCount)} invited</li>
          <li>{pluralizeStudents(removedCount)} removed</li>
          <li>
            {deletedInvitationCount} {deletedInvitationCount === 1 ? 'invitation' : 'invitations'}{' '}
            deleted
          </li>
        </ul>
        {staleItems.length > 0 && (
          <Alert variant="warning" className="mt-3 mb-0">
            <p className="mb-2">
              These students' enrollments changed after you opened the review, so they were left
              alone. To review them again,{' '}
              <a href={getCourseInstanceRosterSyncUrl(courseInstanceId)}>fetch the roster again</a>.
            </p>
            <ul className="mb-0">
              {staleItems.map((item) => (
                <li key={item.key}>{item.name ?? item.uid ?? item.uin}</li>
              ))}
            </ul>
          </Alert>
        )}
      </div>
      <div className="card-footer d-flex">
        <a
          className="btn btn-primary ms-auto"
          href={getCourseInstanceStudentsUrl(courseInstanceId)}
        >
          View students
        </a>
      </div>
    </div>
  );
}

function RosterSyncReviewCard({
  courseInstanceId,
  operationId,
  selfEnrollmentEnabled,
  linkName,
  fetchedAt,
  timezone,
  preview,
}: RosterSyncReviewProps) {
  const trpc = useTRPC();
  const applyMutation = useMutation(trpc.rosterSync.applyReview.mutationOptions());
  const { toInvite, toReinvite, toCancelInvitation, toRemove, keptOut, skippedStaff } = preview;
  const removals = [...toRemove, ...toCancelInvitation];
  // Only invitations start selected. Students who rejected an invitation said no, and
  // instructors often want to keep students who aren't on the roster, so both must be chosen.
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(
    () => new Set(toInvite.map((item) => item.key)),
  );

  const handleSelectionChange = (keys: string[], selected: boolean) => {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      for (const key of keys) {
        if (selected) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  const countSelected = (items: RosterSyncPreviewItem[]) =>
    items.filter((item) => selectedKeys.has(item.key)).length;
  const inviteCount = countSelected([...toInvite, ...toReinvite]);
  const removeCount = countSelected(removals);
  const hasChanges = toInvite.length + toReinvite.length + removals.length > 0;
  const handleApply = () => {
    const reviewItems = (
      action: RosterSyncReviewedChange['action'],
      items: RosterSyncPreviewItem[],
    ): RosterSyncReviewedChange[] =>
      items.map((item) => ({
        action,
        sub: item.sub,
        enrollment:
          item.enrollmentId && item.currentStatus
            ? { id: item.enrollmentId, status: item.currentStatus }
            : null,
        approved: selectedKeys.has(item.key),
      }));
    applyMutation.mutate({
      operationId,
      reviewedChanges: [
        ...reviewItems('invite', toInvite),
        ...reviewItems('offer_reinvite', toReinvite),
        ...reviewItems('cancel_invitation', toCancelInvitation),
        ...reviewItems('remove', toRemove),
      ],
    });
  };

  if (applyMutation.isSuccess) {
    const staleKeys = new Set(applyMutation.data.staleKeys);
    return (
      <RosterSyncResult
        courseInstanceId={courseInstanceId}
        invitedCount={applyMutation.data.invitedCount}
        removedCount={applyMutation.data.removedCount}
        deletedInvitationCount={applyMutation.data.deletedInvitationCount}
        staleItems={[...toInvite, ...toReinvite, ...removals].filter((item) =>
          staleKeys.has(item.key),
        )}
      />
    );
  }

  const sectionProps = {
    selectedKeys,
    courseInstanceId,
    onSelectionChange: handleSelectionChange,
  };

  return (
    <div className="card mb-4">
      <div className="card-header bg-primary text-white">
        <h1>Review LMS roster</h1>
      </div>
      <div className="card-body">
        <p>
          <strong>{linkName}</strong> has {pluralizeStudents(preview.rosterCount)}
          {preview.unchangedCount > 0 &&
            `, including ${preview.unchangedCount} who ${preview.unchangedCount === 1 ? "doesn't" : "don't"} need any changes`}
          . Roster fetched <FriendlyDate date={fetchedAt} timezone={timezone} />.{' '}
          <a href={getCourseInstanceRosterSyncUrl(courseInstanceId)}>Fetch it again</a>
        </p>

        {removals.length > preview.removableCount / 2 && (
          <Alert variant="warning">
            <strong>
              {removals.length} of the {preview.removableCount} students who are invited or joined{' '}
              {removals.length === 1 ? "isn't" : "aren't"} on this roster.
            </strong>{' '}
            Check that you chose the right LMS course and that its roster is complete.
          </Alert>
        )}

        {!hasChanges && (
          <div className="text-center py-4">
            <i
              className="bi bi-check-circle-fill text-success d-block mb-3"
              style={{ fontSize: '3rem' }}
              aria-hidden="true"
            />
            <p className="h4 mb-2">Nothing to change</p>
            <p className="text-muted mb-0">Your students already match the LMS roster.</p>
          </div>
        )}

        <ChangeSection
          {...sectionProps}
          id="roster-sync-invite"
          title="Students to invite"
          description="They're on the LMS roster. They aren't notified about the invitation, so tell them to open the course."
          icon="bi-person-plus"
          iconClassName="bg-success-subtle text-success"
          items={toInvite}
          getResult={() => 'Invited'}
        />
        <ChangeSection
          {...sectionProps}
          id="roster-sync-reinvite"
          title="Students who rejected an invitation"
          description="They're on the LMS roster, but they won't be invited again unless you select them."
          icon="bi-person-x"
          iconClassName="bg-warning-subtle text-warning-emphasis"
          items={toReinvite}
          getResult={() => 'Invited'}
        />
        <ChangeSection
          {...sectionProps}
          id="roster-sync-remove"
          title="Students who aren't on the roster"
          description={
            <>
              They'll stay in the course unless you select them. Removed students keep their past
              work
              {selfEnrollmentEnabled &&
                ', and may be able to rejoin because self-enrollment is enabled'}
              . Deleting an invitation also deletes any labels, extensions, or access rules assigned
              to it.
            </>
          }
          icon="bi-person-dash"
          iconClassName="bg-danger-subtle text-danger"
          items={removals}
          getResult={(item) => (item.hasUser ? 'Removed' : 'Invitation deleted')}
        />

        {keptOut.length > 0 && (
          <Alert variant="info">
            <p className="mb-2">
              These students are on the LMS roster, but an instructor removed or blocked them, so
              they stay out. To let one back in, open their page and click "Re-enroll student".
            </p>
            <ul className="mb-0">
              {keptOut.map((item) => (
                <li key={item.key}>
                  <StudentName item={item} courseInstanceId={courseInstanceId} />
                </li>
              ))}
            </ul>
          </Alert>
        )}

        {skippedStaff.length > 0 && (
          <Alert variant="info">
            <p className="mb-2">
              These people are on the LMS roster, but they're course staff, so they aren't invited
              as students.
            </p>
            <ul className="mb-0">
              {skippedStaff.map((item) => (
                <li key={item.key}>
                  <StudentName item={item} courseInstanceId={courseInstanceId} />
                </li>
              ))}
            </ul>
          </Alert>
        )}
      </div>
      <div className="card-footer d-flex flex-wrap align-items-center gap-2">
        <AppErrorAlert
          error={getAppError<RosterSyncRouterError['ApplyReview']>(applyMutation.error)}
          render={{ UNKNOWN: ({ message }) => message }}
          className="w-100 mb-0"
          onDismiss={() => applyMutation.reset()}
        />
        {hasChanges ? (
          <>
            <span className="me-auto" aria-live="polite">
              {inviteCount} to invite, {removeCount} to remove
            </span>
            <a className="btn btn-secondary" href={getCourseInstanceStudentsUrl(courseInstanceId)}>
              Cancel
            </a>
            <Button
              disabled={inviteCount + removeCount === 0 || applyMutation.isPending}
              onClick={handleApply}
            >
              {applyMutation.isPending ? 'Applying...' : 'Apply changes'}
            </Button>
          </>
        ) : (
          <a
            className="btn btn-primary ms-auto"
            href={getCourseInstanceStudentsUrl(courseInstanceId)}
          >
            Done
          </a>
        )}
      </div>
    </div>
  );
}
export function RosterSyncReview({
  trpcCsrfToken,
  ...props
}: RosterSyncReviewProps & { trpcCsrfToken: string }) {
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
        <RosterSyncReviewCard {...props} />
      </TRPCProvider>
    </QueryClientProviderDebug>
  );
}
RosterSyncReview.displayName = 'RosterSyncReview';

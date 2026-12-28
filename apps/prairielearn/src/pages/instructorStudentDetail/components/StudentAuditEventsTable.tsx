import { FriendlyDate } from '../../../components/FriendlyDate.js';
import { type StaffAuditEvent } from '../../../lib/client/safe-db-types.js';
import { type SupportedActionsForTable } from '../../../models/audit-event.types.js';

interface StudentAuditEventsTableProps {
  events: StaffAuditEvent[];
}

function renderEnrollmentEventText(event: StaffAuditEvent): string {
  const { action_detail } = event;

  if (!action_detail) {
    return 'Enrollment event';
  }

  const detailMap: Record<SupportedActionsForTable<'enrollments'>, string> = {
    implicit_joined: 'Enrolled in course',
    explicit_joined: 'Enrolled in course',
    invited: 'Invited to course',
    invited_by_manual_sync: 'Invited to course (manual student list sync)',
    invited_by_lti13_roster_sync: 'Invited to course (LMS roster sync)',
    invitation_accepted: 'Accepted invitation',
    invitation_rejected: 'Rejected invitation',
    identity_merged: 'Enrollment identity merged',
    blocked: 'Blocked from course',
    unblocked: 'Reenrolled in course (unblocked)',
    unblocked_by_manual_sync: 'Unblocked and reenrolled (manual student list sync)',
    unblocked_to_removed: 'Unblocked (not reenrolled)',
    left: 'Student left course',
    removed: 'Removed from course by instructor',
    removed_by_manual_sync: 'Removed from course (manual student list sync)',
    removed_by_lti13_roster_sync: 'Removed from course (LMS roster sync)',
    reenrolled_by_manual_sync: 'Reenrolled (manual student list sync)',
    reenrolled_by_instructor: 'Reenrolled in course by instructor',

    // You can never actually see these states since canceling an invitation
    // hard-deletes the enrollment.
    invitation_deleted: 'Invitation cancelled',
    invitation_deleted_by_manual_sync: 'Invitation cancelled (manual student list sync)',
    invitation_deleted_by_lti13_roster_sync: 'Invitation cancelled (LMS roster sync)',
  };

  const detail = detailMap[action_detail as SupportedActionsForTable<'enrollments'>];
  if (!detail) {
    throw new Error(`Unknown action detail: ${action_detail}`);
  }
  return detail;
}

function renderLabelEventText(event: StaffAuditEvent): string {
  const { action_detail, context } = event;
  const labelName = String(
    (context as Record<string, unknown> | null)?.label_name ?? 'Unknown label',
  );

  if (!action_detail) {
    return 'Label event';
  }

  const detailMap: Record<SupportedActionsForTable<'student_label_enrollments'>, string> = {
    enrollment_added: `Label "${labelName}" added`,
    enrollment_removed: `Label "${labelName}" removed`,
  };

  const detail = detailMap[action_detail as SupportedActionsForTable<'student_label_enrollments'>];
  if (!detail) {
    throw new Error(`Unknown action detail: ${action_detail}`);
  }
  return detail;
}

function renderEventText(event: StaffAuditEvent): string {
  if (event.table_name === 'enrollments') {
    return renderEnrollmentEventText(event);
  }
  if (event.table_name === 'student_label_enrollments') {
    return renderLabelEventText(event);
  }
  return 'Unknown event';
}

export function StudentAuditEventsTable({ events }: StudentAuditEventsTableProps) {
  if (events.length === 0) {
    return (
      <>
        <div className="card-body">
          <div className="text-muted">No audit events found.</div>
        </div>
        <div className="card-footer text-muted small">
          Missing events? Enrollment events were not logged before October 2025.
        </div>
      </>
    );
  }

  // TODO: if/when we add more audit events to this table, consider adding
  // search/filter functionality to help the user find specific events.
  return (
    <>
      <table className="table table-sm table-hover" aria-label="Student audit events">
        <thead>
          <tr>
            <th>Date</th>
            <th>Event</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id}>
              <td className="align-middle">
                <FriendlyDate date={e.date} />
              </td>
              <td className="align-middle">{renderEventText(e)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="card-footer text-muted small">
        Missing events? Enrollment events were not logged before October 2025.
      </div>
    </>
  );
}

import { z } from 'zod';

import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { assertNever } from '@prairielearn/utils';

import type { StaffEnrollment } from '../../lib/client/safe-db-types.js';
import { type CourseInstance, type Enrollment, type User, UserSchema } from '../../lib/db-types.js';
import { getRosterSyncAction } from '../../lib/enrollment/roster-sync-rules.js';
import { selectUsersAndEnrollmentsForCourseInstance } from '../../models/enrollment.js';

import type { RosterSyncSnapshot } from './lti13-roster-sync-snapshot.js';
import type { Lti13CombinedInstance } from './lti13.js';

const sql = loadSqlEquiv(import.meta.url);

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

export interface RosterSyncPreviewItem {
  /** Identifies this student within one preview. */
  key: string;
  /** Null if the student has no enrollment yet. */
  enrollmentId: string | null;
  currentStatus: StaffEnrollment['status'] | null;
  /** Whether the enrollment belongs to a user, so removing the student keeps their record. */
  hasUser: boolean;
  name: string | null;
  /** The student's UID, or their email in the LMS if we don't know their UID. */
  uid: string | null;
  uin: string | null;
}

export interface RosterSyncPreview {
  toInvite: RosterSyncPreviewItem[];
  /** Students on the roster who rejected an invitation. Only re-invite them if the instructor asks. */
  toReinvite: RosterSyncPreviewItem[];
  toCancelInvitation: RosterSyncPreviewItem[];
  toRemove: RosterSyncPreviewItem[];
  /** Students on the roster who stay out because an instructor removed or blocked them. */
  keptOut: RosterSyncPreviewItem[];
  /** Course staff on the roster, who would otherwise be invited as students. */
  skippedStaff: RosterSyncPreviewItem[];
  /** Students on the roster whom this sync doesn't change. */
  unchangedCount: number;
  rosterCount: number;
  /** How many joined and invited students this sync could remove, including those on the roster. */
  removableCount: number;
}

interface RosterMemberIdentity {
  member: RosterMember;
  /** The existing user that the LMS account or UIN belongs to. */
  user: Pick<User, 'id' | 'name' | 'uid'> | null;
  emailIsValidUid: boolean;
  isStaff: boolean;
}

interface EnrollmentWithUser {
  enrollment: Enrollment;
  user: Pick<User, 'id' | 'name' | 'uid' | 'uin'> | null;
}

/**
 * Finds every enrollment that belongs to each roster member. A member can have several, such as
 * a UID invitation and a UIN invitation, which are merged when the student joins.
 */
function matchEnrollmentsToRoster({
  identities,
  enrollments,
  lti13CourseInstanceId,
}: {
  identities: RosterMemberIdentity[];
  enrollments: EnrollmentWithUser[];
  lti13CourseInstanceId: string;
}): Map<RosterMemberIdentity, EnrollmentWithUser[]> {
  const byUserId = new Map<string, EnrollmentWithUser>();
  const bySub = new Map<string, EnrollmentWithUser>();
  const byUin = new Map<string, EnrollmentWithUser>();
  const byUid = new Map<string, EnrollmentWithUser>();
  for (const row of enrollments) {
    const { user_id, pending_lti13_sub, pending_uin, pending_uid, lti13_course_instance_id } =
      row.enrollment;
    if (user_id) byUserId.set(user_id, row);
    if (pending_lti13_sub && lti13_course_instance_id === lti13CourseInstanceId) {
      bySub.set(pending_lti13_sub, row);
    }
    if (pending_uin) byUin.set(pending_uin, row);
    if (pending_uid) byUid.set(pending_uid, row);
  }

  const emailCounts = new Map<string, number>();
  for (const { member } of identities) {
    if (member.email) emailCounts.set(member.email, (emailCounts.get(member.email) ?? 0) + 1);
  }

  return new Map(
    identities.map((identity) => {
      const { member, user, emailIsValidUid } = identity;
      // The LMS controls the email, so only treat it as a UID if it can't mean anyone else.
      const emailUid =
        member.email && emailIsValidUid && emailCounts.get(member.email) === 1
          ? member.email
          : null;
      const matches = [
        user && byUserId.get(user.id),
        bySub.get(member.sub),
        byUin.get(member.uin),
        user && byUid.get(user.uid),
        emailUid && byUid.get(emailUid),
      ].filter((row) => !!row);
      return [identity, [...new Set(matches)]];
    }),
  );
}

/**
 * Picks the enrollment that decides what happens to a student who has several. A guest is never
 * changed by a sync, and a user's own enrollment is the one kept when enrollments are merged.
 */
function selectDecidingEnrollment(rows: EnrollmentWithUser[]): EnrollmentWithUser | null {
  return (
    rows.find((row) => row.enrollment.is_guest) ??
    rows.find((row) => row.enrollment.user_id !== null) ??
    rows.find((row) => row.enrollment.status === 'invited') ??
    rows.at(0) ??
    null
  );
}

function makeItem(
  row: EnrollmentWithUser | null,
  identity: RosterMemberIdentity | null,
): RosterSyncPreviewItem {
  const user = row?.user ?? identity?.user ?? null;
  return {
    key: identity ? `member-${identity.member.sub}` : `enrollment-${row?.enrollment.id}`,
    enrollmentId: row?.enrollment.id ?? null,
    currentStatus: row?.enrollment.status ?? null,
    hasUser: row !== null && row.enrollment.user_id !== null,
    name: user?.name ?? identity?.member.name ?? row?.enrollment.pending_name ?? null,
    uid:
      user?.uid ??
      row?.enrollment.pending_uid ??
      identity?.member.email ??
      row?.enrollment.pending_email ??
      null,
    uin: identity?.member.uin ?? row?.user?.uin ?? row?.enrollment.pending_uin ?? null,
  };
}

/** Works out what a sync would do to each student, using the rules in `getRosterSyncAction`. */
function computeRosterSyncPreview({
  identities,
  enrollments,
  lti13CourseInstanceId,
}: {
  identities: RosterMemberIdentity[];
  enrollments: EnrollmentWithUser[];
  lti13CourseInstanceId: string;
}): RosterSyncPreview {
  const preview: RosterSyncPreview = {
    toInvite: [],
    toReinvite: [],
    toCancelInvitation: [],
    toRemove: [],
    keptOut: [],
    skippedStaff: [],
    unchangedCount: 0,
    rosterCount: identities.length,
    removableCount: enrollments.filter(
      ({ enrollment }) => !enrollment.is_guest && ['invited', 'joined'].includes(enrollment.status),
    ).length,
  };

  const addItem = (row: EnrollmentWithUser | null, identity: RosterMemberIdentity | null) => {
    const onRoster = identity !== null;
    const action = getRosterSyncAction({ enrollment: row?.enrollment ?? null, onRoster });
    if (identity?.isStaff && (action === 'invite' || action === 'offer_reinvite')) {
      preview.skippedStaff.push(makeItem(row, identity));
      return;
    }
    switch (action) {
      case 'invite':
        preview.toInvite.push(makeItem(row, identity));
        break;
      case 'offer_reinvite':
        preview.toReinvite.push(makeItem(row, identity));
        break;
      case 'keep_out':
        preview.keptOut.push(makeItem(row, identity));
        break;
      case 'cancel_invitation':
        preview.toCancelInvitation.push(makeItem(row, identity));
        break;
      case 'remove':
        preview.toRemove.push(makeItem(row, identity));
        break;
      case 'none':
        if (onRoster) preview.unchangedCount++;
        break;
      default:
        assertNever(action);
    }
  };

  const matches = matchEnrollmentsToRoster({ identities, enrollments, lti13CourseInstanceId });
  const onRoster = new Set([...matches.values()].flat());
  for (const [identity, rows] of matches) {
    addItem(selectDecidingEnrollment(rows), identity);
  }
  for (const row of enrollments) {
    if (!onRoster.has(row)) addItem(row, null);
  }

  return preview;
}

/** Compares a stored roster with the current enrollments. This doesn't change anything. */
export async function selectRosterSyncPreview({
  courseInstance,
  instance: { lti13_course_instance, lti13_instance },
  snapshot,
}: {
  courseInstance: CourseInstance;
  instance: Lti13CombinedInstance;
  snapshot: RosterSyncSnapshot;
}): Promise<RosterSyncPreview> {
  const { members } = snapshot.roster;
  const membersBySub = new Map(members.map((member) => [member.sub, member]));
  const identities = await queryRows(
    sql.select_roster_member_identities,
    {
      lti13_instance_id: lti13_instance.id,
      institution_id: lti13_instance.institution_id,
      course_instance_id: courseInstance.id,
      subs: members.map((member) => member.sub),
      uins: members.map((member) => member.uin),
      emails: members.map((member) => member.email),
      names: members.map((member) => member.name),
    },
    z.object({
      sub: z.string(),
      user: UserSchema.nullable(),
      email_is_valid_uid: z.boolean(),
      is_staff: z.boolean(),
    }),
  );

  return computeRosterSyncPreview({
    identities: identities.map(({ sub, user, email_is_valid_uid, is_staff }) => ({
      member: membersBySub.get(sub)!,
      user,
      emailIsValidUid: email_is_valid_uid,
      isStaff: is_staff,
    })),
    enrollments: await selectUsersAndEnrollmentsForCourseInstance(courseInstance),
    lti13CourseInstanceId: lti13_course_instance.id,
  });
}

import { z } from 'zod';

import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { run } from '@prairielearn/run';

import type { StaffEnrollment } from '../../lib/client/safe-db-types.js';
import { type Enrollment, EnrollmentSchema, type User, UserSchema } from '../../lib/db-types.js';
import {
  type RosterSyncAction,
  getRosterSyncAction,
} from '../../lib/enrollment/roster-sync-rules.js';

import type { RosterSyncSnapshot } from './lti13-roster-sync-snapshot.js';
import type { Lti13CombinedInstance } from './lti13.js';

const sql = loadSqlEquiv(import.meta.url);

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

export interface RosterSyncPreviewItem {
  /** Identifies this student within one preview. */
  key: string;
  /** The student's LTI account ID. Null if they aren't on the roster. */
  sub: string | null;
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
 * a UID invitation and a UIN invitation. If an enrollment matches several members, only the
 * strongest match counts.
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

  // Strongest match first.
  const matchers: ((identity: RosterMemberIdentity) => EnrollmentWithUser | undefined)[] = [
    ({ user }) => (user ? byUserId.get(user.id) : undefined),
    ({ member }) => bySub.get(member.sub),
    ({ member }) => byUin.get(member.uin),
    ({ user }) => (user ? byUid.get(user.uid) : undefined),
    // The LMS controls the email, so only treat it as a UID if it can't mean anyone else.
    ({ member, emailIsValidUid }) =>
      member.email && emailIsValidUid && emailCounts.get(member.email) === 1
        ? byUid.get(member.email)
        : undefined,
  ];
  const matches = new Map(
    identities.map((identity): [RosterMemberIdentity, EnrollmentWithUser[]] => [identity, []]),
  );
  const matched = new Set<EnrollmentWithUser>();
  for (const matcher of matchers) {
    for (const [identity, rows] of matches) {
      const row = matcher(identity);
      if (!row || matched.has(row)) continue;
      matched.add(row);
      rows.push(row);
    }
  }
  return matches;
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

type RosterSyncChangeAction = RosterSyncAction | 'skip_staff';

/** What a sync would do to one student, whether or not that changes anything. */
export interface RosterSyncChange {
  /** Identifies this student within one roster sync. */
  key: string;
  /** `skip_staff` is for course staff on the roster, who would otherwise be invited as students. */
  action: RosterSyncChangeAction;
  /** The enrollment that the action applies to. Null if the student has none yet. */
  current: EnrollmentWithUser | null;
  /** The student's other enrollments. */
  others: Enrollment[];
  /** Null if the student isn't on the roster. */
  identity: RosterMemberIdentity | null;
}

export function getRosterSyncChangeKey({
  sub,
  enrollmentId,
}: {
  sub: string | null;
  enrollmentId: string | null;
}): string {
  return sub === null ? `enrollment-${enrollmentId}` : `member-${sub}`;
}

function makeItem({ key, current, identity }: RosterSyncChange): RosterSyncPreviewItem {
  const user = current?.user ?? identity?.user ?? null;
  return {
    key,
    sub: identity?.member.sub ?? null,
    enrollmentId: current?.enrollment.id ?? null,
    currentStatus: current?.enrollment.status ?? null,
    hasUser: current !== null && current.enrollment.user_id !== null,
    name: user?.name ?? identity?.member.name ?? current?.enrollment.pending_name ?? null,
    uid:
      user?.uid ??
      current?.enrollment.pending_uid ??
      identity?.member.email ??
      current?.enrollment.pending_email ??
      null,
    uin: identity?.member.uin ?? current?.user?.uin ?? current?.enrollment.pending_uin ?? null,
  };
}

/** Works out what a sync would do to each student, using the rules in `getRosterSyncAction`. */
function computeRosterSyncChanges({
  identities,
  enrollments,
  lti13CourseInstanceId,
}: {
  identities: RosterMemberIdentity[];
  enrollments: EnrollmentWithUser[];
  lti13CourseInstanceId: string;
}): RosterSyncChange[] {
  const makeChange = (
    identity: RosterMemberIdentity | null,
    rows: EnrollmentWithUser[],
  ): RosterSyncChange => {
    const current = selectDecidingEnrollment(rows);
    const enrollment = current?.enrollment ?? null;
    const others = rows.filter((row) => row !== current).map((row) => row.enrollment);
    const action = getRosterSyncAction({ enrollment, onRoster: identity !== null });
    return {
      key: getRosterSyncChangeKey({
        sub: identity?.member.sub ?? null,
        enrollmentId: enrollment?.id ?? null,
      }),
      action: run(() => {
        if (identity?.isStaff && (action === 'invite' || action === 'offer_reinvite')) {
          return 'skip_staff';
        }
        // A student who rejected any of their invitations should only be invited if an instructor
        // explicitly chooses to.
        if (action === 'invite' && others.some(({ status }) => status === 'rejected')) {
          return 'offer_reinvite';
        }
        return action;
      }),
      current,
      others,
      identity,
    };
  };

  const matches = matchEnrollmentsToRoster({ identities, enrollments, lti13CourseInstanceId });
  const onRoster = new Set([...matches.values()].flat());
  return [
    ...[...matches].map(([identity, rows]) => makeChange(identity, rows)),
    ...enrollments.filter((row) => !onRoster.has(row)).map((row) => makeChange(null, [row])),
  ];
}

/** Compares a stored roster with the current enrollments. This doesn't change anything. */
export async function selectRosterSyncChanges({
  course_instance_id,
  instance: { lti13_course_instance, lti13_instance },
  snapshot,
}: {
  course_instance_id: string;
  instance: Lti13CombinedInstance;
  snapshot: RosterSyncSnapshot;
}): Promise<RosterSyncChange[]> {
  const { members } = snapshot.roster;
  const membersBySub = new Map(members.map((member) => [member.sub, member]));
  const identities = await queryRows(
    sql.select_roster_member_identities,
    {
      lti13_instance_id: lti13_instance.id,
      institution_id: lti13_instance.institution_id,
      course_instance_id,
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

  return computeRosterSyncChanges({
    identities: identities.map(({ sub, user, email_is_valid_uid, is_staff }) => ({
      member: membersBySub.get(sub)!,
      user,
      emailIsValidUid: email_is_valid_uid,
      isStaff: is_staff,
    })),
    enrollments: await queryRows(
      sql.select_enrollments_with_users,
      { course_instance_id },
      z.object({ enrollment: EnrollmentSchema, user: UserSchema.nullable() }),
    ),
    lti13CourseInstanceId: lti13_course_instance.id,
  });
}

/** Sorts the changes for an instructor to review. */
export function makeRosterSyncPreview(changes: RosterSyncChange[]): RosterSyncPreview {
  const itemsFor = (action: RosterSyncChangeAction) =>
    changes.filter((change) => change.action === action).map(makeItem);
  return {
    toInvite: itemsFor('invite'),
    toReinvite: itemsFor('offer_reinvite'),
    toCancelInvitation: itemsFor('cancel_invitation'),
    toRemove: itemsFor('remove'),
    keptOut: itemsFor('keep_out'),
    skippedStaff: itemsFor('skip_staff'),
    unchangedCount: changes.filter(({ action, identity }) => action === 'none' && identity).length,
    rosterCount: changes.filter(({ identity }) => identity).length,
    removableCount: changes
      .flatMap(({ current, others }) => (current ? [current.enrollment, ...others] : others))
      .filter(({ is_guest, status }) => !is_guest && ['invited', 'joined'].includes(status)).length,
  };
}

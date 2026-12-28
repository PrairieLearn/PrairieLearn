import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryRows, queryScalars } from '@prairielearn/postgres';

import type { Lti13Instance, Lti13RosterSyncOperation } from '../../lib/db-types.js';
import { runWithSharedEnrollmentBarrier } from '../../lib/enrollment/barrier.js';
import {
  insertManualLti13RosterSyncOperation,
  invalidatePendingAutomaticLti13RosterSyncOperations,
} from '../models/lti13-roster-sync-operation.js';

import {
  type ContextMembership,
  analyzeRosterMemberUin,
  isActiveStudent,
  parseContextMemberships,
} from './lti13-memberships.js';
import type { RosterSyncSnapshot } from './lti13-roster-sync-snapshot.js';
import {
  type Lti13CombinedInstance,
  Lti13CombinedInstanceSchema,
  fetchLti13RosterPages,
  getLti13RosterUrl,
} from './lti13.js';

const sql = loadSqlEquiv(import.meta.url);

const MAX_STUDENTS_IN_ERROR = 10;

/** How long after fetching a roster an instructor can still apply it. */
const REVIEW_LIFETIME_MS = 24 * 60 * 60 * 1000;

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

type RosterSyncErrorReason =
  // The LTI link isn't ready for roster syncing.
  | 'roster_sync_not_allowed'
  | 'uin_attribute_missing'
  | 'resource_link_id_missing'
  | 'memberships_url_missing'
  | 'link_removed'
  // The LMS returned a roster that can't be synced.
  | 'invalid_response'
  | 'no_students'
  | 'unusable_uin'
  | 'duplicate_sub'
  | 'duplicate_uin'
  | 'conflicting_users'
  // The roster can't be applied anymore.
  | 'review_closed'
  | 'review_expired';

/** An error whose message explains to an instructor why their roster can't be synced. */
export class RosterSyncError extends HttpStatusError {
  reason: RosterSyncErrorReason;

  constructor(reason: RosterSyncErrorReason, message: string, options?: ErrorOptions) {
    super(400, message, options);
    this.name = 'RosterSyncError';
    this.reason = reason;
  }
}

export function isRosterSyncReviewExpired(operation: Lti13RosterSyncOperation): boolean {
  return operation.created_at.getTime() + REVIEW_LIFETIME_MS < Date.now();
}

/** Selects a course instance's links to LMS courses, including any that can't be used for syncing. */
export async function selectLti13Links(
  course_instance_id: string,
): Promise<Lti13CombinedInstance[]> {
  return await queryRows(
    sql.select_lti13_links,
    { course_instance_id },
    Lti13CombinedInstanceSchema,
  );
}

/** Returns the reason that a link can't be used for roster syncing, or null if it can. */
export function getRosterSyncIneligibility({
  lti13_instance,
  lti13_course_instance,
}: Lti13CombinedInstance): RosterSyncError | null {
  if (!lti13_instance.roster_sync_allowed) {
    return new RosterSyncError(
      'roster_sync_not_allowed',
      `Roster syncing isn't enabled for ${lti13_instance.name}. An administrator must enable it.`,
    );
  }
  // Cleared optional admin fields may be stored as empty strings.
  if (!lti13_instance.uin_attribute) {
    return new RosterSyncError(
      'uin_attribute_missing',
      `${lti13_instance.name} isn't configured to provide student UINs. An administrator must set its UIN attribute.`,
    );
  }
  if (!lti13_course_instance.context_memberships_url) {
    return new RosterSyncError(
      'memberships_url_missing',
      `${lti13_instance.name} hasn't given PrairieLearn access to this course's roster. Open PrairieLearn from the LMS course and try again. If that doesn't help, an administrator must allow roster access in the LMS.`,
    );
  }
  // The LMS only returns UINs when the request names a resource link.
  if (!lti13_course_instance.resource_link_id) {
    return new RosterSyncError(
      'resource_link_id_missing',
      'PrairieLearn needs more information from the LMS to sync this roster. Open PrairieLearn from the LMS course and try again.',
    );
  }
  return null;
}

function describeStudents(members: Pick<RosterMember, 'sub' | 'name' | 'email'>[]): string {
  const students = members.slice(0, MAX_STUDENTS_IN_ERROR).map(({ sub, name, email }) => {
    if (name && email) return `${name} (${email})`;
    return name ?? email ?? `LMS user ${sub}`;
  });
  const omittedCount = members.length - students.length;
  return students.join(', ') + (omittedCount > 0 ? `, and ${omittedCount} more` : '');
}

function selectMembersWithDuplicate(members: RosterMember[], key: 'sub' | 'uin'): RosterMember[] {
  const counts = new Map<string, number>();
  for (const member of members) {
    counts.set(member[key], (counts.get(member[key]) ?? 0) + 1);
  }
  return members.filter((member) => counts.get(member[key])! > 1);
}

function parseRosterPages(pages: unknown[]): ContextMembership[] {
  try {
    return parseContextMemberships(pages);
  } catch (err) {
    throw new RosterSyncError(
      'invalid_response',
      "The LMS returned a roster that PrairieLearn couldn't read.",
      { cause: err },
    );
  }
}

/**
 * Selects the active students from a complete NRPS roster. If any of them can't be identified
 * unambiguously, this rejects the whole roster: leaving a student out would make it look like
 * they had dropped the course.
 */
async function buildRosterMembers(
  pages: unknown[],
  lti13_instance: Lti13Instance,
): Promise<RosterMember[]> {
  const students = parseRosterPages(pages)
    .filter(isActiveStudent)
    .map((member) => ({
      sub: member.user_id,
      uin: analyzeRosterMemberUin(member, lti13_instance.uin_attribute).uin,
      name: typeof member.name === 'string' && member.name ? member.name : null,
      email: member.email || null,
    }));

  // This is more likely to be the wrong course or a setup problem than a class that everyone
  // dropped, which is how it would look to a sync.
  if (students.length === 0) {
    throw new RosterSyncError(
      'no_students',
      "The LMS didn't list any active students in this course. Check that PrairieLearn is linked to the right LMS course and that students have been added to it, then try again.",
    );
  }

  const members = students.filter((student): student is RosterMember => student.uin !== null);
  if (members.length < students.length) {
    throw new RosterSyncError(
      'unusable_uin',
      members.length === 0
        ? "The LMS didn't provide a usable UIN for any student. Open PrairieLearn from the LMS course and try again. If that doesn't help, an administrator must check the UIN settings."
        : `The LMS didn't provide a usable UIN for these students: ${describeStudents(students.filter((student) => student.uin === null))}. Every student must have a UIN before the roster can be synced.`,
    );
  }

  const duplicateSubs = selectMembersWithDuplicate(members, 'sub');
  if (duplicateSubs.length > 0) {
    throw new RosterSyncError(
      'duplicate_sub',
      `The LMS listed the same account more than once for these students: ${describeStudents(duplicateSubs)}. Try again, and contact an administrator if this keeps happening.`,
    );
  }

  const duplicateUins = selectMembersWithDuplicate(members, 'uin');
  if (duplicateUins.length > 0) {
    throw new RosterSyncError(
      'duplicate_uin',
      `These students share a UIN with another student in the LMS: ${describeStudents(duplicateUins)}. Every student must have their own UIN before the roster can be synced.`,
    );
  }

  const conflictingSubs = new Set(
    await queryScalars(
      sql.select_subs_with_conflicting_users,
      {
        lti13_instance_id: lti13_instance.id,
        institution_id: lti13_instance.institution_id,
        subs: members.map((member) => member.sub),
        uins: members.map((member) => member.uin),
      },
      z.string(),
    ),
  );
  if (conflictingSubs.size > 0) {
    throw new RosterSyncError(
      'conflicting_users',
      `The LMS account and UIN of these students don't belong to the same PrairieLearn user: ${describeStudents(members.filter((member) => conflictingSubs.has(member.sub)))}. An administrator must correct this before the roster can be synced.`,
    );
  }

  return members;
}

/**
 * Fetches the roster of a linked LMS course and stores it as a pending operation for an
 * instructor to review. This doesn't change any enrollments. Throws a `RosterSyncError` if the
 * link isn't eligible for roster syncing or the roster is unusable; errors from requests to the
 * LMS are thrown as is.
 *
 * Don't call this in a transaction, which would be held open while waiting for the LMS.
 */
export async function createManualRosterSync({
  instance,
  created_by,
}: {
  instance: Lti13CombinedInstance;
  created_by: string;
}): Promise<Pick<Lti13RosterSyncOperation, 'id'>> {
  const { lti13_instance, lti13_course_instance } = instance;
  const ineligibility = getRosterSyncIneligibility(instance);
  if (ineligibility) throw ineligibility;

  const pages = await fetchLti13RosterPages(
    instance,
    getLti13RosterUrl(instance, lti13_course_instance.resource_link_id),
  );
  const members = await buildRosterMembers(pages, lti13_instance);

  const { course_instance_id } = lti13_course_instance;
  return await runWithSharedEnrollmentBarrier(course_instance_id, async () => {
    const operation = await insertManualLti13RosterSyncOperation({
      course_instance_id,
      lti13_course_instance_id: lti13_course_instance.id,
      created_by,
      snapshot: {
        roster: { schema_version: 1, members },
        roster_data: { schema_version: 1, pages },
      },
    });
    if (!operation) {
      throw new RosterSyncError(
        'link_removed',
        'The link to this LMS course was removed while its roster was being fetched. Link the course again, then try again.',
      );
    }
    await invalidatePendingAutomaticLti13RosterSyncOperations(course_instance_id);
    return operation;
  });
}

import assert from 'node:assert';

import { execute, loadSqlEquiv, queryRow, queryRows } from '@prairielearn/postgres';

import { insertAuditEvent, insertAuditEvents } from '../../models/audit-event.js';
import { type Enrollment, EnrollmentSchema } from '../db-types.js';

import { runWithSharedEnrollmentBarrier } from './barrier.js';
import {
  type EnrollmentAdmissionDecision,
  type EnrollmentAdmissionSource,
  type EnrollmentIdentityCandidate,
  type EnrollmentIdentityClassification,
  type EnrollmentIdentityContext,
  getEnrollmentAdmissionDecision,
  selectEnrollmentIdentityClassification,
} from './identity.js';
import { lockEnrollments, normalizeEnrollmentIds } from './lock.js';

const sql = loadSqlEquiv(import.meta.url);

interface EnrollmentAuditActor {
  agentAuthnUserId: string | null;
  agentUserId: string | null;
}

/**
 * UID, UIN, and self-enrollment sources can be chosen after the matching rows
 * are loaded. An LTI source must be supplied before that query so its link and
 * `sub` are included in the lookup.
 */
export type SelectableEnrollmentAdmissionSource = Exclude<
  EnrollmentAdmissionSource,
  { matchedBy: 'lti13' }
>;

type EnrollmentAdmissionSourceSelection =
  | { source: EnrollmentAdmissionSource }
  | {
      selectSource: (
        classification: EnrollmentIdentityClassification,
      ) => SelectableEnrollmentAdmissionSource;
    };

export class EnrollmentAdmissionDeniedError extends Error {
  constructor(readonly decision: Extract<EnrollmentAdmissionDecision, { allowed: false }>) {
    super(`Enrollment admission denied: ${decision.reason}`);
    this.name = 'EnrollmentAdmissionDeniedError';
  }
}

/**
 * Prefer the enrollment already bound to the user, then a sole guest
 * enrollment, and otherwise the lowest numeric ID. The deterministic fallback
 * also handles zero or multiple guest candidates; guest status itself is
 * merged separately with sticky OR semantics.
 */
function selectSurvivor(
  candidates: readonly EnrollmentIdentityCandidate[],
  boundCandidate: EnrollmentIdentityCandidate | null,
): EnrollmentIdentityCandidate | null {
  if (boundCandidate !== null) return boundCandidate;
  const guestCandidates = candidates.filter((candidate) => candidate.enrollment.is_guest);
  if (guestCandidates.length === 1) return guestCandidates[0];

  const [lowestId] = normalizeEnrollmentIds(candidates.map((candidate) => candidate.enrollment.id));
  return candidates.find((candidate) => candidate.enrollment.id === lowestId) ?? null;
}

function selectEarliestFirstJoinedAt(
  candidates: readonly EnrollmentIdentityCandidate[],
): Date | null {
  // Re-inviting an existing enrollment retains its join history, so multiple
  // pending and bound candidates may legitimately have first_joined_at values.
  const joinedAt = candidates.flatMap((candidate) =>
    candidate.enrollment.first_joined_at === null ? [] : [candidate.enrollment.first_joined_at],
  );
  return joinedAt.length === 0
    ? null
    : new Date(Math.min(...joinedAt.map((date) => date.getTime())));
}

async function moveEnrollmentDependents(
  enrollmentIds: string[],
  survivorEnrollmentId: string,
): Promise<void> {
  const params = {
    enrollment_ids: enrollmentIds,
    survivor_enrollment_id: survivorEnrollmentId,
  };

  // All dependent writers lock enrollment parents first, so these child rows
  // cannot change while reconciliation holds the parent locks. Reconciliation
  // then always mutates tables in this order: student labels, publishing
  // extensions, and assessment access controls. Labels and access-control
  // references are unioned; publishing extensions keep the latest end date. No
  // new child rows are inserted, avoiding locks on unrelated label, extension,
  // or rule owners.
  await execute(sql.deduplicate_student_label_enrollments, params);
  await execute(sql.move_student_label_enrollments, params);
  await execute(sql.keep_best_publishing_extension_enrollment, params);
  await execute(sql.move_publishing_extension_enrollment, params);
  await execute(sql.deduplicate_assessment_access_control_enrollments, params);
  await execute(sql.move_assessment_access_control_enrollments, params);
}

function admissionActionDetail(
  source: EnrollmentAdmissionSource,
): 'implicit_joined' | 'invitation_accepted' {
  return source.type === 'self_enrollment' ? 'implicit_joined' : 'invitation_accepted';
}

function admissionAuditContext(
  reason: 'checked_admission' | 'identity_reconciliation',
  source: EnrollmentAdmissionSource,
) {
  return {
    reason,
    admission_source: source.type,
    ...(source.type === 'invitation' ? { invitation_match: source.matchedBy } : {}),
  };
}

function identityMergedAuditEvents({
  actor,
  deletedEnrollments,
  survivorId,
}: {
  actor: EnrollmentAuditActor;
  deletedEnrollments: Enrollment[];
  survivorId: string;
}) {
  return deletedEnrollments.map((deletedEnrollment) => ({
    tableName: 'enrollments' as const,
    action: 'delete' as const,
    actionDetail: 'identity_merged' as const,
    rowId: deletedEnrollment.id,
    oldRow: deletedEnrollment,
    context: {
      reason: 'identity_reconciliation',
      survivor_enrollment_id: survivorId,
    },
    subjectUserId: deletedEnrollment.user_id,
    courseInstanceId: deletedEnrollment.course_instance_id,
    enrollmentId: survivorId,
    agentUserId: actor.agentUserId,
    agentAuthnUserId: actor.agentAuthnUserId,
  }));
}

async function auditAdmission({
  actor,
  source,
  oldSurvivor,
  newSurvivor,
  deletedEnrollments,
}: {
  actor: EnrollmentAuditActor;
  source: EnrollmentAdmissionSource;
  oldSurvivor: Enrollment;
  newSurvivor: Enrollment;
  deletedEnrollments: Enrollment[];
}): Promise<void> {
  await insertAuditEvents([
    {
      tableName: 'enrollments',
      action: 'update',
      actionDetail: admissionActionDetail(source),
      rowId: newSurvivor.id,
      oldRow: oldSurvivor,
      newRow: newSurvivor,
      context: admissionAuditContext('identity_reconciliation', source),
      subjectUserId: newSurvivor.user_id,
      agentUserId: actor.agentUserId,
      agentAuthnUserId: actor.agentAuthnUserId,
    },
    ...identityMergedAuditEvents({ actor, deletedEnrollments, survivorId: newSurvivor.id }),
  ]);
}

/**
 * Merges a student's redundant pending enrollments into the one that a roster sync is about to
 * update, without admitting the student. This frees the pending identities of the redundant rows.
 *
 * Must be called while holding the exclusive enrollment barrier, and none of the enrollments may
 * be guests. The caller must preserve the earliest `first_joined_at` of the merged enrollments.
 */
export async function mergePendingEnrollments({
  actor,
  redundantEnrollments,
  survivor,
}: {
  actor: EnrollmentAuditActor;
  redundantEnrollments: Enrollment[];
  survivor: Enrollment;
}): Promise<void> {
  assert(
    redundantEnrollments.every((enrollment) => enrollment.user_id === null),
    'Enrollment reconciliation cannot delete a bound enrollment',
  );
  const redundantIds = redundantEnrollments.map((enrollment) => enrollment.id);
  const enrollmentIds = [survivor.id, ...redundantIds];
  await lockEnrollments(enrollmentIds);
  await moveEnrollmentDependents(enrollmentIds, survivor.id);
  const deletedEnrollments = await queryRows(
    sql.delete_loser_enrollments,
    { loser_enrollment_ids: redundantIds },
    EnrollmentSchema,
  );
  await insertAuditEvents(
    identityMergedAuditEvents({ actor, deletedEnrollments, survivorId: survivor.id }),
  );
}

/**
 * Performs checked admission and identity reconciliation in one transaction.
 *
 * The transaction takes the shared course-instance barrier, finds the matching
 * enrollments without locking user or LTI user rows, locks those enrollments in
 * numeric order, and re-reads only the rows it locked. Admission checks use that
 * second result before any enrollment is changed.
 *
 * Reconciliation moves dependents to a deterministic survivor, deletes losers
 * before binding the survivor so pending unique keys are released, and records
 * every update/deletion in the same transaction. The survivor preserves the
 * earliest join time and sticky guest status across all candidates.
 *
 * A concurrent writer can still create or bind a matching enrollment outside
 * the locked candidate set. The database uniqueness constraints fail that rare
 * race atomically; this function does not retry inside the caller's transaction.
 */
export async function admitUserToCourseInstance(
  options: {
    actor: EnrollmentAuditActor;
    courseInstanceId: string;
    /**
     * Pin admission to the invitation selected by an earlier read, such as an
     * LTI launch or homepage form, rather than accepting a different match.
     */
    expectedInvitationEnrollmentId?: string;
    userId: string;
    validateAdmission: (context: {
      classification: EnrollmentIdentityClassification;
      source: EnrollmentAdmissionSource;
    }) => Promise<void>;
  } & EnrollmentAdmissionSourceSelection,
): Promise<Enrollment> {
  const { actor, userId, courseInstanceId, expectedInvitationEnrollmentId, validateAdmission } =
    options;
  const explicitSource = 'source' in options ? options.source : null;
  const context: EnrollmentIdentityContext = {
    userId,
    courseInstanceId,
    lti13Identity:
      explicitSource?.type === 'invitation' && explicitSource.matchedBy === 'lti13'
        ? {
            lti13CourseInstanceId: explicitSource.lti13CourseInstanceId,
            sub: explicitSource.sub,
          }
        : undefined,
  };

  return await runWithSharedEnrollmentBarrier(courseInstanceId, async () => {
    // This first query only determines which enrollment rows to lock. It cannot
    // admit the user because an invitation may change or be deleted while this
    // transaction waits for those locks.
    const initialClassification = await selectEnrollmentIdentityClassification(context);
    const enrollmentIds = initialClassification.candidates.map(
      (candidate) => candidate.enrollment.id,
    );
    await lockEnrollments(enrollmentIds);
    // Re-read after acquiring the locks. Reusing initialClassification could
    // admit the user from an invitation whose UID, UIN, link, or `sub` changed
    // while this transaction was waiting. Passing enrollmentIds prevents this
    // query from adding a row that was not locked.
    const classification = await selectEnrollmentIdentityClassification(context, enrollmentIds);
    const selectedSource =
      'selectSource' in options ? options.selectSource(classification) : options.source;
    const decision = getEnrollmentAdmissionDecision(classification, selectedSource);

    if (!decision.allowed) {
      if (
        decision.reason === 'already_joined' &&
        classification.boundCandidate !== null &&
        !(selectedSource.type === 'invitation' && selectedSource.matchedBy === 'uid')
      ) {
        return classification.boundCandidate.enrollment;
      }
      throw new EnrollmentAdmissionDeniedError(decision);
    }
    if (
      expectedInvitationEnrollmentId !== undefined &&
      decision.invitationCandidate?.enrollment.id !== expectedInvitationEnrollmentId
    ) {
      throw new EnrollmentAdmissionDeniedError({
        allowed: false,
        reason: 'no_matching_invitation',
        source: selectedSource,
      });
    }

    // Check eligibility and enrollment limits only after re-reading the
    // matching invitation and bound enrollment while their locks are held.
    await validateAdmission({ classification, source: decision.source });

    const survivorCandidate = selectSurvivor(
      classification.candidates,
      classification.boundCandidate,
    );
    // A concurrent writer can bind this user after candidate selection. Let the
    // unique constraint abort atomically; a later request will select the winner.
    if (survivorCandidate === null) {
      // A first-time self-enrollment has no existing enrollment to reconcile.
      // Invitation admission always requires a matching enrollment candidate.
      assert(
        selectedSource.type === 'self_enrollment',
        'Invitation admission requires an enrollment candidate',
      );
      const enrollment = await queryRow(
        sql.insert_joined_enrollment,
        { course_instance_id: courseInstanceId, user_id: userId },
        EnrollmentSchema,
      );
      await insertAuditEvent({
        tableName: 'enrollments',
        action: 'insert',
        actionDetail: admissionActionDetail(selectedSource),
        rowId: enrollment.id,
        newRow: enrollment,
        context: admissionAuditContext('checked_admission', selectedSource),
        subjectUserId: enrollment.user_id,
        agentUserId: actor.agentUserId,
        agentAuthnUserId: actor.agentAuthnUserId,
      });
      return enrollment;
    }

    const candidateEnrollmentIds = classification.candidates.map(
      (candidate) => candidate.enrollment.id,
    );
    const loserCandidates = classification.candidates.filter(
      (candidate) => candidate.enrollment.id !== survivorCandidate.enrollment.id,
    );
    // Resolved enrollments cannot carry pending identity keys, the database
    // permits at most one enrollment bound to this user, and selectSurvivor
    // always chooses it. Fail closed before moving dependents if those
    // assumptions ever change: reconciliation must never delete a bound row.
    assert(
      loserCandidates.every((candidate) => candidate.enrollment.user_id === null),
      'Enrollment reconciliation cannot delete a bound enrollment',
    );
    const loserEnrollmentIds = loserCandidates.map((candidate) => candidate.enrollment.id);
    if (loserEnrollmentIds.length > 0) {
      await moveEnrollmentDependents(candidateEnrollmentIds, survivorCandidate.enrollment.id);
    }

    // A loser may own a pending unique key. Delete it before binding the survivor;
    // the transaction restores every mutation if the update loses a race.
    const deletedEnrollments =
      loserEnrollmentIds.length === 0
        ? []
        : await queryRows(
            sql.delete_loser_enrollments,
            { loser_enrollment_ids: loserEnrollmentIds },
            EnrollmentSchema,
          );
    const enrollment = await queryRow(
      sql.admit_reconciled_enrollment,
      {
        enrollment_id: survivorCandidate.enrollment.id,
        // The admitting SQL supplies now() only when no candidate has joined before.
        first_joined_at: selectEarliestFirstJoinedAt(classification.candidates),
        // Guest status remains sticky across all merged candidates.
        is_guest: classification.candidates.some((candidate) => candidate.enrollment.is_guest),
        // Record the admitting invitation's LTI link if present; otherwise keep the survivor's.
        invitation_lti13_course_instance_id:
          decision.invitationCandidate?.enrollment.lti13_course_instance_id ?? null,
        user_id: userId,
      },
      EnrollmentSchema,
    );
    await auditAdmission({
      actor,
      source: selectedSource,
      oldSurvivor: survivorCandidate.enrollment,
      newSurvivor: enrollment,
      deletedEnrollments,
    });
    return enrollment;
  });
}

async function rejectInvitation({
  source,
  agentAuthnUserId,
  agentUserId,
  courseInstanceId,
  enrollmentId,
  userId,
}: EnrollmentAuditActor & {
  courseInstanceId: string;
  enrollmentId: string;
  source: Extract<
    EnrollmentAdmissionSource,
    { type: 'invitation'; matchedBy: 'institution_uin' | 'uid' }
  >;
  userId: string;
}): Promise<Enrollment> {
  const context = { courseInstanceId, userId };

  return await runWithSharedEnrollmentBarrier(courseInstanceId, async () => {
    const initialClassification = await selectEnrollmentIdentityClassification(context);
    const enrollmentIds = initialClassification.candidates.map(
      (candidate) => candidate.enrollment.id,
    );
    await lockEnrollments(enrollmentIds);
    const classification = await selectEnrollmentIdentityClassification(context, enrollmentIds);
    const decision = getEnrollmentAdmissionDecision(classification, source);

    if (!decision.allowed || decision.invitationCandidate?.enrollment.id !== enrollmentId) {
      throw new EnrollmentAdmissionDeniedError(
        decision.allowed
          ? {
              allowed: false,
              reason: 'no_matching_invitation',
              source,
            }
          : decision,
      );
    }

    const oldEnrollment = decision.invitationCandidate.enrollment;
    const enrollment = await queryRow(
      sql.reject_invitation,
      { enrollment_id: oldEnrollment.id },
      EnrollmentSchema,
    );
    await insertAuditEvent({
      tableName: 'enrollments',
      action: 'update',
      actionDetail: 'invitation_rejected',
      rowId: enrollment.id,
      oldRow: oldEnrollment,
      newRow: enrollment,
      agentAuthnUserId,
      agentUserId,
    });
    return enrollment;
  });
}

/**
 * Rejects the pending UID invitation with the ID selected by the caller. A UIN
 * or LTI match on the same row is not enough to reject it through this method.
 */
export async function rejectUidInvitation(
  options: EnrollmentAuditActor & {
    courseInstanceId: string;
    enrollmentId: string;
    userId: string;
  },
): Promise<Enrollment> {
  return await rejectInvitation({
    ...options,
    source: { type: 'invitation', matchedBy: 'uid' },
  });
}

/**
 * Hides a pending UIN invitation without binding the user or changing a paired
 * bound enrollment. A later import may set the invitation back to `invited`,
 * making the course appear on the homepage again.
 */
export async function rejectInstitutionUinInvitation(
  options: EnrollmentAuditActor & {
    courseInstanceId: string;
    enrollmentId: string;
    userId: string;
  },
): Promise<Enrollment> {
  return await rejectInvitation({
    ...options,
    source: { type: 'invitation', matchedBy: 'institution_uin' },
  });
}

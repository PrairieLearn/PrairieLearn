import crypto from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { execute, loadSqlEquiv, queryRow, queryScalars } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { selectAssessmentByShortName } from '../../models/assessment.js';
import { selectAuditEventsByEnrollmentId } from '../../models/audit-event.js';
import { selectCourseInstanceById } from '../../models/course-instances.js';
import * as helperCourse from '../../tests/helperCourse.js';
import * as helperDb from '../../tests/helperDb.js';
import {
  createEnrollment,
  createLti13CourseInstance,
  createUser,
  selectEnrollments,
  uniqueTestValue,
} from '../../tests/utils/enrollment-identity.js';
import {
  AssessmentAccessControlRuleSchema,
  type CourseInstance,
  CourseInstancePublishingExtensionSchema,
  StudentLabelSchema,
  type User,
} from '../db-types.js';
import { TEST_COURSE_PATH } from '../paths.js';

import {
  type EnrollmentAdmissionSource,
  type EnrollmentIdentityClassification,
} from './identity.js';
import {
  EnrollmentAdmissionDeniedError,
  type SelectableEnrollmentAdmissionSource,
  admitUserToCourseInstance,
} from './reconciliation.js';

const sql = loadSqlEquiv(import.meta.url);
let assessmentAccessControlRuleNumber = 90_000;

async function selectReconciliationAuditEvents(enrollmentId: string) {
  const events = await selectAuditEventsByEnrollmentId({
    enrollment_id: enrollmentId,
    table_names: ['enrollments'],
  });
  return events.filter(
    (event) =>
      (event.context as Record<string, unknown> | null)?.reason === 'identity_reconciliation',
  );
}

interface SurvivorSelectionCase {
  name: string;
  setup: (user: User) => Promise<{
    actionDetail: 'implicit_joined' | 'invitation_accepted';
    expectedId: string;
    ids: string[];
    isGuest: boolean;
  }>;
  source: EnrollmentAdmissionSource;
}

type AdmissionInput = {
  expectedInvitationEnrollmentId?: string;
  validateAdmission: Parameters<typeof admitUserToCourseInstance>[0]['validateAdmission'];
} & (
  | { source: EnrollmentAdmissionSource }
  | {
      selectSource: (
        classification: EnrollmentIdentityClassification,
      ) => SelectableEnrollmentAdmissionSource;
    }
);

describe('admitUserToCourseInstance', { concurrent: false }, () => {
  let courseInstance: CourseInstance;

  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse(TEST_COURSE_PATH);
    courseInstance = await selectCourseInstanceById('1');
  });

  afterAll(helperDb.after);

  async function admit(user: User, input: AdmissionInput) {
    return await admitUserToCourseInstance({
      actor: {
        agentAuthnUserId: user.id,
        agentUserId: user.id,
      },
      courseInstanceId: courseInstance.id,
      userId: user.id,
      ...input,
    });
  }

  const earliestJoinedAt = new Date('2021-01-01T00:00:00Z');

  it.each<SurvivorSelectionCase>([
    {
      name: 'uses the bound enrollment as the survivor',
      source: { type: 'self_enrollment' },
      setup: async (user) => {
        const loser = await createEnrollment({
          courseInstance,
          pendingUid: user.uid,
          firstJoinedAt: earliestJoinedAt,
          isGuest: true,
        });
        const survivor = await createEnrollment({
          courseInstance,
          userId: user.id,
          status: 'left',
          firstJoinedAt: new Date('2022-01-01T00:00:00Z'),
        });
        return {
          actionDetail: 'implicit_joined',
          expectedId: survivor.id,
          ids: [loser.id, survivor.id],
          isGuest: true,
        };
      },
    },
    {
      name: 'uses a sole guest enrollment as the survivor',
      source: { type: 'invitation', matchedBy: 'uid' },
      setup: async (user) => {
        const lower = await createEnrollment({
          courseInstance,
          pendingUid: user.uid,
          firstJoinedAt: earliestJoinedAt,
        });
        const guest = await createEnrollment({
          courseInstance,
          pendingUin: user.uin,
          isGuest: true,
        });
        return {
          actionDetail: 'invitation_accepted',
          expectedId: guest.id,
          ids: [lower.id, guest.id],
          isGuest: true,
        };
      },
    },
    {
      name: 'uses the lowest ID when no guest enrollment exists',
      source: { type: 'invitation', matchedBy: 'uid' },
      setup: async (user) => {
        const lower = await createEnrollment({ courseInstance, pendingUid: user.uid });
        const higher = await createEnrollment({
          courseInstance,
          pendingUin: user.uin,
          firstJoinedAt: earliestJoinedAt,
        });
        return {
          actionDetail: 'invitation_accepted',
          expectedId: lower.id,
          ids: [lower.id, higher.id],
          isGuest: false,
        };
      },
    },
    {
      name: 'uses the lowest ID when multiple guest enrollments exist',
      source: { type: 'invitation', matchedBy: 'uid' },
      setup: async (user) => {
        const lower = await createEnrollment({
          courseInstance,
          pendingUid: user.uid,
          firstJoinedAt: earliestJoinedAt,
          isGuest: true,
        });
        const higher = await createEnrollment({
          courseInstance,
          pendingUin: user.uin,
          isGuest: true,
        });
        return {
          actionDetail: 'invitation_accepted',
          expectedId: lower.id,
          ids: [lower.id, higher.id],
          isGuest: true,
        };
      },
    },
  ])('$name', async ({ name, source, setup }) => {
    const user = await createUser({ prefix: `survivor-${name.replaceAll(' ', '-')}` });
    const expected = await setup(user);
    const admitted = await admit(user, {
      source,
      validateAdmission: async () => {},
    });

    expect(admitted).toMatchObject({
      id: expected.expectedId,
      is_guest: expected.isGuest,
      status: 'joined',
      user_id: user.id,
    });
    expect(admitted.first_joined_at?.getTime()).toBe(earliestJoinedAt.getTime());
    expect(await selectEnrollments(expected.ids)).toEqual([admitted]);
    expect(await selectReconciliationAuditEvents(admitted.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'update',
          action_detail: expected.actionDetail,
          row_id: admitted.id,
        }),
      ]),
    );
  });

  it('validates, inserts, and audits a first-time self-enrollment', async () => {
    const insertedUser = await createUser({ prefix: 'self-enrollment-insert' });
    let insertValidationCalls = 0;
    const inserted = await admit(insertedUser, {
      source: { type: 'self_enrollment' },
      validateAdmission: async ({ source }) => {
        insertValidationCalls += 1;
        expect(source).toEqual({ type: 'self_enrollment' });
      },
    });
    expect(insertValidationCalls).toBe(1);
    expect(inserted).toMatchObject({ status: 'joined', user_id: insertedUser.id });
    expect(
      await selectAuditEventsByEnrollmentId({
        enrollment_id: inserted.id,
        table_names: ['enrollments'],
      }),
    ).toEqual([
      expect.objectContaining({
        action: 'insert',
        action_detail: 'implicit_joined',
        row_id: inserted.id,
      }),
    ]);
  });

  // Some callers cannot choose between self-enrollment and invitation policy
  // until admission classifies the user's current identity matches. If the
  // caller previously selected a specific invitation, admission must not
  // silently substitute a different matching enrollment.
  it('selects an admission source and requires the expected invitation enrollment', async () => {
    const user = await createUser({ prefix: 'source-policy' });
    const invitation = await createEnrollment({ courseInstance, pendingUin: user.uin });
    let validatedSource: EnrollmentAdmissionSource | undefined;
    const selectSource = (
      classification: EnrollmentIdentityClassification,
    ): SelectableEnrollmentAdmissionSource =>
      classification.actionableInstitutionUinInvitation === null
        ? { type: 'self_enrollment' }
        : { type: 'invitation', matchedBy: 'institution_uin' };

    await expect(
      admit(user, {
        expectedInvitationEnrollmentId: `${BigInt(invitation.id) + 1n}`,
        selectSource,
        validateAdmission: async ({ source }) => {
          validatedSource = source;
        },
      }),
    ).rejects.toMatchObject({
      decision: {
        reason: 'no_matching_invitation',
        source: { type: 'invitation', matchedBy: 'institution_uin' },
      },
    });
    expect(validatedSource).toBeUndefined();

    const admitted = await admit(user, {
      expectedInvitationEnrollmentId: invitation.id,
      selectSource,
      validateAdmission: async ({ source }) => {
        validatedSource = source;
      },
    });
    expect(validatedSource).toEqual({ type: 'invitation', matchedBy: 'institution_uin' });
    expect(admitted.id).toBe(invitation.id);
  });

  // The pending UID and UIN also match this user. Admission must still require
  // the requested LTI link and `sub`, then clear every pending field on the row
  // while keeping the link the enrollment came from.
  it('requires the requested LTI link and sub and clears pending fields on admission', async () => {
    const user = await createUser({ prefix: 'lti-admission' });
    const link = await createLti13CourseInstance(courseInstance);
    const invitation = await createEnrollment({
      courseInstance,
      pendingUid: user.uid,
      pendingUin: user.uin,
      pendingName: 'Pending LTI name',
      pendingEmail: 'pending-lti@example.com',
      lti13CourseInstanceId: link.id,
      pendingLti13Sub: 'matching-sub',
    });

    await expect(
      admit(user, {
        source: { type: 'invitation', matchedBy: 'uid' },
        validateAdmission: async () => {},
      }),
    ).rejects.toBeInstanceOf(EnrollmentAdmissionDeniedError);
    expect(await selectEnrollments([invitation.id])).toEqual([invitation]);

    const admitted = await admit(user, {
      source: {
        type: 'invitation',
        matchedBy: 'lti13',
        lti13CourseInstanceId: link.id,
        sub: 'matching-sub',
      },
      expectedInvitationEnrollmentId: invitation.id,
      validateAdmission: async () => {},
    });
    expect(admitted).toMatchObject({
      id: invitation.id,
      lti13_course_instance_id: link.id,
      pending_email: null,
      pending_lti13_sub: null,
      pending_name: null,
      pending_uid: null,
      pending_uin: null,
      status: 'joined',
      user_id: user.id,
    });
  });

  it('copies lti13_course_instance_id onto a surviving bound enrollment', async () => {
    const user = await createUser({ prefix: 'lti-bound-survivor' });
    const oldLink = await createLti13CourseInstance(courseInstance);
    const newLink = await createLti13CourseInstance(courseInstance);
    const boundLeft = await createEnrollment({
      courseInstance,
      userId: user.id,
      status: 'left',
      firstJoinedAt: new Date('2024-01-01T00:00:00Z'),
      lti13CourseInstanceId: oldLink.id,
    });
    const ltiInvite = await createEnrollment({
      courseInstance,
      pendingUin: user.uin,
      lti13CourseInstanceId: newLink.id,
      pendingLti13Sub: 'bound-survivor-sub',
    });

    const admitted = await admit(user, {
      source: {
        type: 'invitation',
        matchedBy: 'lti13',
        lti13CourseInstanceId: newLink.id,
        sub: 'bound-survivor-sub',
      },
      expectedInvitationEnrollmentId: ltiInvite.id,
      validateAdmission: async () => {},
    });
    expect(admitted).toMatchObject({
      id: boundLeft.id,
      lti13_course_instance_id: newLink.id,
      pending_lti13_sub: null,
      status: 'joined',
      user_id: user.id,
    });
  });

  // Student labels and assessment access-control rules are unioned, while
  // publishing extensions retain the one with the latest end date.
  it('merges dependents and history into the bound survivor and audits every changed enrollment', async () => {
    const user = await createUser({ prefix: 'dependent-merge' });
    const earliest = new Date('2021-01-01T00:00:00Z');
    const pendingUid = await createEnrollment({
      courseInstance,
      pendingUid: user.uid,
      firstJoinedAt: earliest,
    });
    const survivor = await createEnrollment({
      courseInstance,
      userId: user.id,
      status: 'left',
      firstJoinedAt: new Date('2022-01-01T00:00:00Z'),
    });
    const pendingUin = await createEnrollment({ courseInstance, pendingUin: user.uin });

    const labelOne = await queryRow(
      sql.insert_student_label,
      {
        course_instance_id: courseInstance.id,
        name: uniqueTestValue('label-one'),
        uuid: crypto.randomUUID(),
      },
      StudentLabelSchema,
    );
    const labelTwo = await queryRow(
      sql.insert_student_label,
      {
        course_instance_id: courseInstance.id,
        name: uniqueTestValue('label-two'),
        uuid: crypto.randomUUID(),
      },
      StudentLabelSchema,
    );
    for (const [enrollmentId, studentLabelId] of [
      [pendingUid.id, labelOne.id],
      [survivor.id, labelOne.id],
      [pendingUin.id, labelTwo.id],
    ]) {
      await execute(sql.insert_student_label_enrollment, {
        enrollment_id: enrollmentId,
        student_label_id: studentLabelId,
      });
    }

    const olderExtension = await queryRow(
      sql.insert_publishing_extension,
      {
        course_instance_id: courseInstance.id,
        end_date: new Date('2024-01-01T00:00:00Z'),
        name: uniqueTestValue('extension-old'),
      },
      CourseInstancePublishingExtensionSchema,
    );
    const newerExtension = await queryRow(
      sql.insert_publishing_extension,
      {
        course_instance_id: courseInstance.id,
        end_date: new Date('2025-01-01T00:00:00Z'),
        name: uniqueTestValue('extension-new'),
      },
      CourseInstancePublishingExtensionSchema,
    );
    for (const [enrollmentId, publishingExtensionId] of [
      [survivor.id, olderExtension.id],
      [pendingUin.id, newerExtension.id],
    ]) {
      await execute(sql.insert_publishing_extension_enrollment, {
        enrollment_id: enrollmentId,
        publishing_extension_id: publishingExtensionId,
      });
    }

    const assessment = await selectAssessmentByShortName({
      course_instance_id: courseInstance.id,
      short_name: 'hw19-accessControlUi',
    });
    const ruleOne = await queryRow(
      sql.insert_assessment_access_control_rule,
      {
        assessment_id: assessment.id,
        number: ++assessmentAccessControlRuleNumber,
        uuid: crypto.randomUUID(),
      },
      AssessmentAccessControlRuleSchema,
    );
    const ruleTwo = await queryRow(
      sql.insert_assessment_access_control_rule,
      {
        assessment_id: assessment.id,
        number: ++assessmentAccessControlRuleNumber,
        uuid: crypto.randomUUID(),
      },
      AssessmentAccessControlRuleSchema,
    );
    for (const [enrollmentId, ruleId] of [
      [pendingUid.id, ruleOne.id],
      [survivor.id, ruleOne.id],
      [pendingUin.id, ruleTwo.id],
    ]) {
      await execute(sql.insert_assessment_access_control_enrollment, {
        enrollment_id: enrollmentId,
        rule_id: ruleId,
      });
    }

    const admitted = await admit(user, {
      source: { type: 'invitation', matchedBy: 'institution_uin' },
      validateAdmission: async () => {},
    });
    expect(admitted).toMatchObject({
      id: survivor.id,
      is_guest: false,
      status: 'joined',
      user_id: user.id,
    });
    expect(admitted.first_joined_at?.getTime()).toBe(earliest.getTime());
    expect(await selectEnrollments([pendingUid.id, survivor.id, pendingUin.id])).toEqual([
      admitted,
    ]);
    expect(
      await queryScalars(sql.select_student_label_ids, { enrollment_id: survivor.id }, IdSchema),
    ).toEqual([labelOne.id, labelTwo.id]);
    expect(
      await queryScalars(
        sql.select_publishing_extension_ids,
        { enrollment_id: survivor.id },
        IdSchema,
      ),
    ).toEqual([newerExtension.id]);
    expect(
      await queryScalars(
        sql.select_assessment_access_control_rule_ids,
        { enrollment_id: survivor.id },
        IdSchema,
      ),
    ).toEqual([ruleOne.id, ruleTwo.id]);

    const auditEvents = await selectReconciliationAuditEvents(survivor.id);
    expect(auditEvents).toHaveLength(3);
    expect(auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'update',
          action_detail: 'invitation_accepted',
          row_id: survivor.id,
        }),
        expect.objectContaining({
          action: 'delete',
          action_detail: 'identity_merged',
          row_id: pendingUid.id,
        }),
        expect.objectContaining({
          action: 'delete',
          action_detail: 'identity_merged',
          row_id: pendingUin.id,
        }),
      ]),
    );
  });
});

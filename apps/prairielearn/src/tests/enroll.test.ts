import { afterAll, assert, beforeAll, describe, expect, it, test } from 'vitest';

import { execute, loadSqlEquiv, queryOptionalRow, queryRow } from '@prairielearn/postgres';

import { PotentialEnrollmentStatus } from '../ee/models/enrollment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { getSelfEnrollmentLinkUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import {
  type CourseInstance,
  EnrollmentSchema,
  type EnumEnrollmentStatus,
} from '../lib/db-types.js';
import { admitUserForCourseInstanceAccess } from '../lib/enrollment/admission.js';
import { EXAMPLE_COURSE_PATH } from '../lib/paths.js';
import { selectAuditEventsByEnrollmentId } from '../models/audit-event.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import {
  inviteEnrollment,
  selectOptionalEnrollmentByPendingUid,
  selectOptionalEnrollmentByUserId,
  setEnrollmentStatus,
} from '../models/enrollment.js';

import * as helperCourse from './helperCourse.js';
import * as helperServer from './helperServer.js';
import {
  createInstitution,
  deleteEnrollmentsInCourseInstance,
  getOrCreateUser,
  updateCourseInstanceSettings,
  withUser,
} from './utils/auth.js';
import { getCsrfToken } from './utils/csrf.js';
import {
  createEnrollment,
  createUser,
  selectEnrollments,
  uniqueTestValue,
} from './utils/enrollment-identity.js';
import { enrollUser, unenrollUser } from './utils/enrollments.js';

const sql = loadSqlEquiv(import.meta.url);

const siteUrl = 'http://localhost:' + config.serverPort;
const baseUrl = siteUrl + '/pl';

const USER_1 = {
  name: 'Student 1',
  uid: 'student1@example.com',
  uin: '1',
  email: 'student1@example.com',
};

const USER_2 = {
  name: 'Student 2',
  uid: 'student2@example.com',
  uin: '2',
  email: 'student2@example.com',
};

const USER_3 = {
  name: 'Student 3',
  uid: 'student3@example.com',
  uin: '3',
  email: 'student3@example.com',
};

describe('Enrollment status pages', function () {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('shows limit exceeded message on /limit_exceeded', async () => {
    const res = await fetch(`${baseUrl}/enroll/limit_exceeded`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.include(text, 'Enrollment limit exceeded');
  });
});

describe('Enrollment limits (enterprise)', { concurrent: false }, function () {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  const originalIsEnterprise = config.isEnterprise;
  beforeAll(() => (config.isEnterprise = true));
  afterAll(() => (config.isEnterprise = originalIsEnterprise));

  test('enroll a single student', async () => {
    const status = await enrollUser('1', USER_1);
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });

  test('enrolls the same student again', async () => {
    const status = await enrollUser('1', USER_1);
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });

  test('unenroll a single student', async () => {
    const res = await unenrollUser('1', USER_1);
    assert.isOk(res.ok);
    assert.equal(res.url, siteUrl + '/');
  });

  test('unenroll the same student again', async () => {
    const res = await unenrollUser('1', USER_1);
    assert.isOk(res.ok);
    assert.equal(res.url, siteUrl + '/');
  });

  test('apply a course instance enrollment limit', async () => {
    await execute('UPDATE course_instances SET enrollment_limit = 1 WHERE id = 1');
  });

  test('enroll one student', async () => {
    const status = await enrollUser('1', USER_1);
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });

  test('fail to enroll a second student', async () => {
    const status = await enrollUser('1', USER_2);
    assert.equal(status, PotentialEnrollmentStatus.LIMIT_EXCEEDED);
  });

  test('apply an institution-level course instance enrollment limit', async () => {
    await execute('UPDATE course_instances SET enrollment_limit = NULL WHERE id = 1');
    await execute('UPDATE institutions SET course_instance_enrollment_limit = 1 WHERE id = 1');
  });

  test('fail to enroll a second student', async () => {
    const status = await enrollUser('1', USER_2);
    assert.equal(status, PotentialEnrollmentStatus.LIMIT_EXCEEDED);
  });

  test('set a higher course instance enrollment limit', async () => {
    await execute('UPDATE course_instances SET enrollment_limit = 2 WHERE id = 1');
  });

  test('enroll a second student', async () => {
    const status = await enrollUser('1', USER_2);
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });

  test('fail to enroll a third student', async () => {
    const status = await enrollUser('1', USER_3);
    assert.equal(status, PotentialEnrollmentStatus.LIMIT_EXCEEDED);
  });

  test('set a yearly enrollment limit', async () => {
    await execute('UPDATE course_instances SET enrollment_limit = NULL WHERE id = 1');
    await execute(
      'UPDATE institutions SET course_instance_enrollment_limit = 100000, yearly_enrollment_limit = 2 WHERE id = 1',
      {},
    );
  });

  test('fail to enroll a third student', async () => {
    const status = await enrollUser('1', USER_3);
    assert.equal(status, PotentialEnrollmentStatus.LIMIT_EXCEEDED);
  });
});

// Enrollment limits should not apply for non-enterprise instances (the default).
describe('Enrollment limits (non-enterprise)', { concurrent: false }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('apply a course instance enrollment limit', async () => {
    await execute('UPDATE course_instances SET enrollment_limit = 1 WHERE id = 1');
  });

  test('enroll one student', async () => {
    const status = await enrollUser('1', USER_1);
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });

  test('enroll a second student (limits not enforced in non-enterprise)', async () => {
    const status = await enrollUser('1', USER_2);
    // In non-enterprise mode, limits are not enforced
    assert.equal(status, PotentialEnrollmentStatus.ALLOWED);
  });
});

describe('Self-enrollment settings transitions', () => {
  let courseInstance: CourseInstance;

  const courseInstanceUrl = baseUrl + '/course_instance/1';
  const assessmentsUrl = courseInstanceUrl + '/assessments';

  beforeAll(async function () {
    await helperServer.before()();
    await helperCourse.syncCourse(EXAMPLE_COURSE_PATH);

    courseInstance = await selectCourseInstanceById('1');

    // Set uid_regexp for the default institution to allow @example.com UIDs
    await execute("UPDATE institutions SET uid_regexp = '@example\\.com$' WHERE id = 1");
  });

  afterAll(async function () {
    await helperServer.after();
  });

  async function postStudentAction(
    enrollmentId: string,
    action:
      | 'block_student'
      | 'cancel_invitation'
      | 'invite_student'
      | 'reenroll_student'
      | 'remove_student'
      | 'unblock_to_removed',
    seenStatus: EnumEnrollmentStatus | null,
  ) {
    const studentUrl = `${courseInstanceUrl}/instructor/instance_admin/enrollment/${enrollmentId}`;
    return await fetch(studentUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: action,
        __csrf_token: await getCsrfToken(studentUrl),
        ...(seenStatus && { enrollment_status: seenStatus }),
      }),
    });
  }

  it('does not allow user to self-enroll via the assessments endpoint when self-enrollment is disabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: false,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const studentUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Student',
      uin: 'student1',
      email: 'student@example.com',
      institutionId: '1',
    });

    await withUser(studentUser, async () => {
      const initialEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNull(initialEnrollment);

      // Enroll user via the assessments endpoint
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);

      // Check that user is now enrolled
      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNull(finalEnrollment);
    });
  });

  it('allows user to self-enroll via the assessments endpoint when self-enrollment is enabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const studentUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Student',
      uin: 'student1',
      email: 'student@example.com',
      institutionId: '1',
    });

    await withUser(studentUser, async () => {
      const initialEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNull(initialEnrollment);

      // Enroll user via the assessments endpoint
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);

      // Check that user is now enrolled
      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');
    });
  });

  it('allows invited user to self-enroll via the assessments endpoint when self-enrollment is disabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: false,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const invitedUser = await getOrCreateUser({
      uid: 'invited@example.com',
      name: 'Invited Student',
      uin: 'invited1',
      email: 'invited@example.com',
      institutionId: '1',
    });

    await execute(
      `INSERT INTO enrollments (course_instance_id, status, pending_uid)
       VALUES ($course_instance_id, 'invited', $pending_uid)`,
      {
        course_instance_id: '1',
        pending_uid: invitedUser.uid,
      },
    );

    await withUser(invitedUser, async () => {
      const initialEnrollment = await selectOptionalEnrollmentByPendingUid({
        pendingUid: invitedUser.uid,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(initialEnrollment);
      assert.equal(initialEnrollment.status, 'invited');

      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);

      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: invitedUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');
      assert.isNull(finalEnrollment.pending_uid);
    });
  });

  it.each([
    {
      name: 'without a bound enrollment',
      prefix: 'uin-invitation',
      boundStatus: null,
      expectedHttpStatus: 200,
      expectedPersistedStatuses: ['joined'],
    },
    {
      name: 'paired with a left enrollment',
      prefix: 'left-with-invitation',
      boundStatus: 'left' as const,
      expectedHttpStatus: 200,
      expectedPersistedStatuses: ['joined'],
    },
    {
      name: 'paired with a removed enrollment',
      prefix: 'removed-with-invitation',
      boundStatus: 'removed' as const,
      expectedHttpStatus: 403,
      expectedPersistedStatuses: ['removed', 'invited'],
    },
  ])(
    'handles an institution UIN invitation $name',
    async ({ prefix, boundStatus, expectedHttpStatus, expectedPersistedStatuses }) => {
      await deleteEnrollmentsInCourseInstance('1');
      await updateCourseInstanceSettings('1', {
        selfEnrollmentEnabled: false,
        selfEnrollmentUseEnrollmentCode: true,
        restrictToInstitution: false,
      });

      const user = await getOrCreateUser({
        uid: `${prefix}@example.com`,
        name: prefix,
        uin: prefix,
        email: `${prefix}@example.com`,
        institutionId: '1',
      });
      const enrollmentIds: string[] = [];
      if (boundStatus !== null) {
        const boundEnrollment = await createEnrollment({
          courseInstance,
          userId: user.id,
          status: boundStatus,
          firstJoinedAt: new Date('2024-01-01T00:00:00Z'),
        });
        enrollmentIds.push(boundEnrollment.id);
      }
      const invitation = await createEnrollment({
        courseInstance,
        pendingUin: user.uin,
        status: 'invited',
      });
      enrollmentIds.push(invitation.id);

      await withUser(user, async () => {
        const response = await fetch(assessmentsUrl);
        assert.equal(response.status, expectedHttpStatus);
      });

      const persistedEnrollments = await selectEnrollments(enrollmentIds);
      assert.deepEqual(
        persistedEnrollments.map((enrollment) => enrollment.status),
        expectedPersistedStatuses,
      );
    },
  );

  it('does not allow rejected user to self-enroll via the assessments endpoint when self-enrollment is disabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: false,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const rejectedUser = await getOrCreateUser({
      uid: 'rejected@example.com',
      name: 'Rejected Student',
      uin: 'rejected1',
      email: 'rejected@example.com',
      institutionId: '1',
    });

    await execute(
      `INSERT INTO enrollments (course_instance_id, status, pending_uid)
       VALUES ($course_instance_id, 'rejected', $pending_uid)`,
      {
        course_instance_id: '1',
        pending_uid: rejectedUser.uid,
      },
    );

    await withUser(rejectedUser, async () => {
      const initialEnrollment = await selectOptionalEnrollmentByPendingUid({
        pendingUid: rejectedUser.uid,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(initialEnrollment);
      assert.equal(initialEnrollment.status, 'rejected');

      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);

      const finalEnrollment = await selectOptionalEnrollmentByPendingUid({
        pendingUid: rejectedUser.uid,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'rejected');
      assert.isNotNull(finalEnrollment.pending_uid);
    });
  });

  it('does not allow removed user to self-enroll via the assessments endpoint when self-enrollment is disabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: false,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const removedUser = await getOrCreateUser({
      uid: 'removed@example.com',
      name: 'Removed Student',
      uin: 'removed1',
      email: 'removed@example.com',
      institutionId: '1',
    });

    await execute(
      `INSERT INTO enrollments (user_id, course_instance_id, status, first_joined_at)
       VALUES ($user_id, $course_instance_id, 'removed', $first_joined_at)`,
      {
        user_id: removedUser.id,
        course_instance_id: '1',
        first_joined_at: new Date(),
      },
    );

    await withUser(removedUser, async () => {
      const initialEnrollment = await selectOptionalEnrollmentByUserId({
        userId: removedUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(initialEnrollment);
      assert.equal(initialEnrollment.status, 'removed');

      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);

      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: removedUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'removed');
    });
  });

  it.each(['joined', 'invited', 'left', 'rejected', 'removed'] as const)(
    'lets an instructor block a %s student, who can then no longer self-enroll',
    async (status) => {
      await deleteEnrollmentsInCourseInstance('1');
      await updateCourseInstanceSettings('1', {
        selfEnrollmentEnabled: true,
        selfEnrollmentUseEnrollmentCode: false,
        restrictToInstitution: false,
      });

      const student = await createUser({ prefix: `block-${status}`, institutionId: '1' });
      const enrollment = await createEnrollment({
        courseInstance,
        userId: student.id,
        status,
        firstJoinedAt: new Date(),
      });

      const response = await postStudentAction(enrollment.id, 'block_student', status);
      assert.equal(response.status, 200);

      const auditEvents = await selectAuditEventsByEnrollmentId({
        enrollment_id: enrollment.id,
        table_names: ['enrollments'],
      });
      assert.deepEqual(
        auditEvents.map((event) => event.action_detail),
        ['blocked'],
      );

      await withUser(student, async () => {
        const response = await fetch(assessmentsUrl);
        assert.equal(response.status, 403);
      });
      const [blocked] = await selectEnrollments([enrollment.id]);
      assert.equal(blocked.status, 'blocked');
    },
  );

  it.each(['invited', 'rejected'] as const)(
    'does not let an instructor block a pending %s enrollment',
    async (status) => {
      await deleteEnrollmentsInCourseInstance('1');
      const enrollment = await createEnrollment({
        courseInstance,
        pendingUid: `${uniqueTestValue('block-pending')}@example.com`,
        status,
      });

      const response = await postStudentAction(enrollment.id, 'block_student', status);
      assert.equal(response.status, 400);

      const [unchanged] = await selectEnrollments([enrollment.id]);
      assert.deepEqual(unchanged, enrollment);
    },
  );

  it('lets an instructor unblock a student, who stays out until they self-enroll', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const student = await createUser({ prefix: 'unblock', institutionId: '1' });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'blocked',
      firstJoinedAt: new Date(),
    });

    const response = await postStudentAction(enrollment.id, 'unblock_to_removed', 'blocked');
    assert.equal(response.status, 200);

    const [unblocked] = await selectEnrollments([enrollment.id]);
    assert.equal(unblocked.status, 'removed');
    assert.isFalse(unblocked.removed_by_roster);
    const auditEvents = await selectAuditEventsByEnrollmentId({
      enrollment_id: enrollment.id,
      table_names: ['enrollments'],
    });
    assert.deepEqual(
      auditEvents.map((event) => event.action_detail),
      ['unblocked_to_removed'],
    );

    await withUser(student, async () => {
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);
    });
    const [rejoined] = await selectEnrollments([enrollment.id]);
    assert.equal(rejoined.status, 'joined');
  });

  it('lets an instructor invite a removed student back when self-enrollment is disabled', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: false,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const student = await createUser({ prefix: 'invite-removed', institutionId: '1' });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'removed',
      firstJoinedAt: new Date(),
    });

    await withUser(student, async () => {
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);
    });

    const response = await postStudentAction(enrollment.id, 'invite_student', 'removed');
    assert.equal(response.status, 200);
    const [invited] = await selectEnrollments([enrollment.id]);
    assert.equal(invited.status, 'invited');
    assert.equal(invited.user_id, student.id);

    await withUser(student, async () => {
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);
    });
    const [rejoined] = await selectEnrollments([enrollment.id]);
    assert.equal(rejoined.status, 'joined');
  });

  it.each([
    { action: 'remove_student', status: 'blocked' },
    { action: 'unblock_to_removed', status: 'joined' },
    { action: 'invite_student', status: 'blocked' },
  ] as const)('rejects $action for a $status student', async ({ action, status }) => {
    await deleteEnrollmentsInCourseInstance('1');
    const student = await createUser({ prefix: 'wrong-status', institutionId: '1' });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status,
      firstJoinedAt: new Date(),
    });

    const response = await postStudentAction(enrollment.id, action, status);
    assert.equal(response.status, 400);

    const [unchanged] = await selectEnrollments([enrollment.id]);
    assert.deepEqual(unchanged, enrollment);
  });

  it.each([
    { action: 'remove_student', seenStatus: 'joined', newStatus: 'removed' },
    { action: 'reenroll_student', seenStatus: 'removed', newStatus: 'joined' },
  ] as const)(
    'does not let $action lift a block that the instructor has not seen',
    async ({ action, seenStatus, newStatus }) => {
      await deleteEnrollmentsInCourseInstance('1');
      const student = await createUser({ prefix: 'unseen-block', institutionId: '1' });
      const seenEnrollment = await createEnrollment({
        courseInstance,
        userId: student.id,
        status: seenStatus,
        firstJoinedAt: new Date(),
      });
      await postStudentAction(seenEnrollment.id, 'block_student', seenStatus);

      // The block was added after the page was loaded.
      const response = await postStudentAction(seenEnrollment.id, action, seenStatus);
      assert.equal(response.status, 409);

      // Pages rendered by older servers don't send the status.
      const oldPageResponse = await postStudentAction(seenEnrollment.id, action, null);
      assert.equal(oldPageResponse.status, 409);

      // The block was added after the server selected the enrollment.
      await expect(
        setEnrollmentStatus({
          enrollment: seenEnrollment,
          status: newStatus,
          authzData: dangerousFullSystemAuthz(),
          requiredRole: ['System'],
        }),
      ).rejects.toThrow('The enrollment status has changed');

      const [blocked] = await selectEnrollments([seenEnrollment.id]);
      assert.equal(blocked.status, 'blocked');
    },
  );

  it('does not re-invite a student whose invitation was cancelled in the meantime', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    const student = await createUser({ prefix: 'unseen-cancel', institutionId: '1' });
    const rejected = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'rejected',
      firstJoinedAt: new Date(),
    });
    await postStudentAction(rejected.id, 'cancel_invitation', 'rejected');

    await expect(
      inviteEnrollment({
        enrollment: rejected,
        authzData: dangerousFullSystemAuthz(),
        requiredRole: ['Student Data Editor'],
      }),
    ).rejects.toThrow('The enrollment status has changed');

    const [cancelled] = await selectEnrollments([rejected.id]);
    assert.equal(cancelled.status, 'removed');
  });

  it('does not let an instructor remove a student without modern publishing', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    const student = await getOrCreateUser({
      uid: 'legacy-publishing@example.com',
      name: 'Legacy Publishing Student',
      uin: 'legacypublishing1',
      email: 'legacy-publishing@example.com',
      institutionId: '1',
    });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'joined',
      firstJoinedAt: new Date(),
    });

    await execute(sql.update_modern_publishing, {
      course_instance_id: courseInstance.id,
      modern_publishing: false,
    });
    try {
      const studentUrl = `${baseUrl}/course_instance/1/instructor/instance_admin/enrollment/${enrollment.id}`;
      const response = await fetch(studentUrl, {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'remove_student',
          __csrf_token: await getCsrfToken(studentUrl),
        }),
      });
      assert.equal(response.status, 400);
    } finally {
      await execute(sql.update_modern_publishing, {
        course_instance_id: courseInstance.id,
        modern_publishing: courseInstance.modern_publishing,
      });
    }

    const [unchanged] = await selectEnrollments([enrollment.id]);
    assert.equal(unchanged.status, 'joined');
  });

  it('does not allow blocked user to self-enroll via the assessments endpoint', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: false,
      restrictToInstitution: false,
    });

    const blockedUser = await getOrCreateUser({
      uid: 'blocked@example.com',
      name: 'Blocked Student',
      uin: 'blocked1',
      email: 'blocked@example.com',
      institutionId: '1',
    });

    await execute(
      `INSERT INTO enrollments (user_id, course_instance_id, status, first_joined_at)
       VALUES ($user_id, $course_instance_id, 'blocked', $first_joined_at)`,
      {
        user_id: blockedUser.id,
        course_instance_id: '1',
        first_joined_at: new Date(),
      },
    );

    await withUser(blockedUser, async () => {
      // Check that user got a 403 for blocked users
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);

      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: blockedUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'blocked');
    });

    await expect(
      admitUserForCourseInstanceAccess({
        courseInstanceId: courseInstance.id,
        ip: null,
        isAdministrator: false,
        reqDate: new Date(),
        userId: blockedUser.id,
      }),
    ).rejects.toMatchObject({
      message: 'You are blocked from accessing this course',
      status: 403,
    });
  });

  it('redirects to join page when enrollment code is required and a rejected user goes to assessments endpoint', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: true,
      restrictToInstitution: false,
    });

    const rejectedUser = await getOrCreateUser({
      uid: 'rejected@example.com',
      name: 'Rejected Student',
      uin: 'rejected1',
      email: 'rejected@example.com',
      institutionId: '1',
    });

    await execute(
      `INSERT INTO enrollments (course_instance_id, status, pending_uid)
       VALUES ($course_instance_id, 'rejected', $pending_uid)`,
      {
        course_instance_id: '1',
        pending_uid: rejectedUser.uid,
      },
    );

    await withUser(rejectedUser, async () => {
      // Check the user got redirected to the join page
      const response = await fetch(assessmentsUrl, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.isTrue(response.headers.get('location')?.includes('/join'));

      // Check that user is still not enrolled
      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: rejectedUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNull(finalEnrollment);
    });
  });

  it('redirects to join page when enrollment code is required and user goes to assessments endpoint', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: true,
      restrictToInstitution: false,
    });

    const studentUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Student',
      uin: 'student1',
      email: 'student@example.com',
      institutionId: '1',
    });

    await withUser(studentUser, async () => {
      // Check the user got redirected to the join page
      const response = await fetch(assessmentsUrl, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.isTrue(response.headers.get('location')?.includes('/join'));

      // Check that user is still not enrolled
      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNull(finalEnrollment);
    });
  });

  it('redirects and enrolls user when enrollment code is required and user goes to self-enrollment link', async () => {
    await deleteEnrollmentsInCourseInstance('1');
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      selfEnrollmentUseEnrollmentCode: true,
      restrictToInstitution: false,
    });

    const studentUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Student',
      uin: 'student1',
      email: 'student@example.com',
      institutionId: '1',
    });

    await withUser(studentUser, async () => {
      const joinUrl = new URL(
        getSelfEnrollmentLinkUrl({
          courseInstanceId: '1',
          enrollmentCode: courseInstance.enrollment_code,
        }),
        siteUrl,
      );
      joinUrl.searchParams.set('url', '/\\example.com/');
      const response = await fetch(joinUrl, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), '/pl/course_instance/1/assessments');

      // Check that user is now enrolled
      const finalEnrollment = await selectOptionalEnrollmentByUserId({
        userId: studentUser.id,
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      });
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');

      const returnPath = '/pl/course_instance/1/assessment/1?variant_id=42#details';
      for (const [url, expected] of [
        [returnPath, returnPath],
        ['/pl/..//example.com/', '/pl/course_instance/1/assessments'],
      ]) {
        joinUrl.searchParams.set('url', url);
        const alreadyJoined = await fetch(joinUrl, { redirect: 'manual' });
        assert.equal(alreadyJoined.status, 302);
        assert.equal(alreadyJoined.headers.get('location'), expected);
      }
    });
  });
});

describe('Self-enrollment institution restriction transitions', () => {
  const courseInstanceUrl = baseUrl + '/course_instance/1';
  const assessmentsUrl = courseInstanceUrl + '/assessments';

  beforeAll(async function () {
    await helperServer.before()();
    await helperCourse.syncCourse(EXAMPLE_COURSE_PATH);

    // Set uid_regexp for the default institution to allow @example.com UIDs
    await execute("UPDATE institutions SET uid_regexp = '@example\\.com$' WHERE id = 1");
  });

  afterAll(async function () {
    await helperServer.after();
  });

  it('allows user from same institution to self-enroll when restrictToInstitution is true', async () => {
    // Clean up any existing enrollments
    await deleteEnrollmentsInCourseInstance('1');

    // Create institutions
    await createInstitution('1', 'example.com', 'Example University');
    await createInstitution('2', 'other.com', 'Other University');

    // Set up course instance with institution restriction enabled
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      restrictToInstitution: true,
      selfEnrollmentUseEnrollmentCode: false,
    });

    // Create user from same institution
    const sameInstitutionUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Same Institution Student',
      uin: 'same1',
      email: 'student@example.com',
    });

    // Update user's institution to match course institution
    await execute('UPDATE users SET institution_id = $institution_id WHERE id = $user_id', {
      institution_id: '1',
      user_id: sameInstitutionUser.id,
    });

    await withUser(sameInstitutionUser, async () => {
      const initialEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: sameInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNull(initialEnrollment);

      // Hit the assessments endpoint - this should trigger auto-enrollment
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);

      // Check that user is now enrolled
      const finalEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: sameInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');
    });
  });

  it('blocks user from different institution when restrictToInstitution is true', async () => {
    // Clean up any existing enrollments
    await deleteEnrollmentsInCourseInstance('1');

    // Create institutions
    await createInstitution('1', 'example.com', 'Example University');
    await createInstitution('2', 'other.com', 'Other University');

    // Update the course to belong to institution 2 (different from default institution 1)
    await execute(
      'UPDATE courses SET institution_id = $institution_id WHERE id = (SELECT course_id FROM course_instances WHERE id = $course_instance_id)',
      {
        institution_id: '2',
        course_instance_id: '1',
      },
    );

    // Set up course instance with institution restriction enabled
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      // NOTE: You can only do this in the UI when you are using modern publishing.
      restrictToInstitution: true,
      selfEnrollmentUseEnrollmentCode: false,
    });

    // Create user from default institution (institution 1)
    const defaultInstitutionUser = await getOrCreateUser({
      uid: 'student@example.com',
      name: 'Default Institution Student',
      uin: 'default1',
      email: 'student@example.com',
    });

    await withUser(defaultInstitutionUser, async () => {
      const initialEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: defaultInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNull(initialEnrollment);

      // Hit the assessments endpoint - this should NOT trigger auto-enrollment
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 403);

      // Check that user is still not enrolled.
      const finalEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: defaultInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNull(finalEnrollment);
    });
  });
  it('allows user from different institution when restrictToInstitution is false', async () => {
    // Clean up any existing enrollments
    await deleteEnrollmentsInCourseInstance('1');

    // Create institutions
    await createInstitution('1', 'example.com', 'Example University');
    await createInstitution('2', 'other.com', 'Other University');

    // Set up course instance with institution restriction disabled
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      restrictToInstitution: false,
      selfEnrollmentUseEnrollmentCode: false,
    });

    const differentInstitutionUser = await getOrCreateUser({
      uid: 'student@other.com',
      name: 'Different Institution Student',
      uin: 'diff1',
      email: 'student@other.com',
    });

    // Update user's institution to be different from course institution
    await execute('UPDATE users SET institution_id = $institution_id WHERE id = $user_id', {
      institution_id: '2',
      user_id: differentInstitutionUser.id,
    });

    await withUser(differentInstitutionUser, async () => {
      const initialEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: differentInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNull(initialEnrollment);

      // Hit the assessments endpoint - this should trigger auto-enrollment
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);

      // Check that user is now enrolled
      const finalEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: differentInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');
    });
  });
  it('allows invited user from different institution to enroll even when restrictToInstitution is true', async () => {
    // Clean up any existing enrollments
    await deleteEnrollmentsInCourseInstance('1');

    // Create institutions
    await createInstitution('1', 'example.com', 'Example University');
    await createInstitution('2', 'other.com', 'Other University');

    // Set up course instance with institution restriction enabled
    await updateCourseInstanceSettings('1', {
      selfEnrollmentEnabled: true,
      restrictToInstitution: true,
      selfEnrollmentUseEnrollmentCode: false,
    });

    // Create user from different institution
    const differentInstitutionUser = await getOrCreateUser({
      uid: 'invited@other.com',
      name: 'Invited Different Institution Student',
      uin: 'invited1',
      email: 'invited@other.com',
    });

    // Update user's institution to be different from course institution
    await execute('UPDATE users SET institution_id = $institution_id WHERE id = $user_id', {
      institution_id: '2',
      user_id: differentInstitutionUser.id,
    });

    // Create an invited enrollment for the user
    await queryRow(
      `INSERT INTO enrollments (user_id, course_instance_id, status, pending_uid)
       VALUES (NULL, $course_instance_id, 'invited', $pending_uid)
       RETURNING *`,
      {
        course_instance_id: '1',
        pending_uid: differentInstitutionUser.uid,
      },
      EnrollmentSchema,
    );

    await withUser(differentInstitutionUser, async () => {
      const initialEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE pending_uid = $pending_uid AND course_instance_id = $course_instance_id',
        { pending_uid: differentInstitutionUser.uid, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNotNull(initialEnrollment);
      assert.equal(initialEnrollment.status, 'invited');

      // Hit the assessments endpoint - this should convert invited enrollment to joined
      const response = await fetch(assessmentsUrl);
      assert.equal(response.status, 200);

      // Check that user is now enrolled (invited enrollment should be converted to joined)
      const finalEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE user_id = $user_id AND course_instance_id = $course_instance_id',
        { user_id: differentInstitutionUser.id, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNotNull(finalEnrollment);
      assert.equal(finalEnrollment.status, 'joined');
      assert.isNull(finalEnrollment.pending_uid);

      // Check that the invited enrollment is gone
      const invitedEnrollment = await queryOptionalRow(
        'SELECT * FROM enrollments WHERE pending_uid = $pending_uid AND course_instance_id = $course_instance_id',
        { pending_uid: differentInstitutionUser.uid, course_instance_id: '1' },
        EnrollmentSchema,
      );
      assert.isNull(invitedEnrollment);
    });
  });
});

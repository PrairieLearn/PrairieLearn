import { afterAll, assert, beforeAll, describe, test } from 'vitest';
import { z } from 'zod';

import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { getCourseInstanceTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import type { CourseInstance, Enrollment, EnumEnrollmentStatus } from '../lib/db-types.js';
import { getJobSequence } from '../lib/server-jobs.js';
import { selectAuditEventsByEnrollmentId } from '../models/audit-event.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import { selectOptionalEnrollmentByUid, setEnrollmentsGuest } from '../models/enrollment.js';
import { selectStudentLabelsInCourseInstance } from '../models/student-label.js';
import type { SyncCsv } from '../pages/instructorStudents/instructorStudents.shared.js';
import { createCourseInstanceTrpcClient } from '../trpc/courseInstance/client.js';

import { fetchCheerio } from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getOrCreateUser } from './utils/auth.js';
import {
  createEnrollment,
  createLti13CourseInstance,
  createUser,
  selectEnrollments,
  uniqueTestValue,
} from './utils/enrollment-identity.js';

const siteUrl = `http://localhost:${config.serverPort}`;
const studentsPath = '/pl/course_instance/1/instructor/instance_admin/students';
const authzData = dangerousFullSystemAuthz();

function createTrpcCsrfToken(authnUserId = '1') {
  return generatePrefixCsrfToken(
    { url: getCourseInstanceTrpcUrl('1'), authn_user_id: authnUserId },
    config.secretKey,
  );
}

function createTrpcClient() {
  return createCourseInstanceTrpcClient({
    csrfToken: createTrpcCsrfToken(),
    courseInstanceId: '1',
    urlBase: siteUrl,
  });
}

/** Posts to the students page, waits for the job, and returns its output. */
async function runStudentsJob(body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${siteUrl}${studentsPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      __csrf_token: generatePrefixCsrfToken(
        { url: studentsPath, authn_user_id: '1' },
        config.secretKey,
      ),
      ...body,
    }),
  });
  assert.equal(response.status, 200);
  const { job_sequence_id } = z
    .object({ job_sequence_id: z.string() })
    .parse(await response.json());
  await helperServer.waitForJobSequenceSuccess(job_sequence_id);
  const jobSequence = await getJobSequence(job_sequence_id, '1');
  return jobSequence.jobs[0].output ?? '';
}

async function selectEnrollment(id: string): Promise<Enrollment> {
  const [enrollment] = await selectEnrollments([id]);
  return enrollment;
}

async function selectActionDetails(enrollmentId: string) {
  const events = await selectAuditEventsByEnrollmentId({
    enrollment_id: enrollmentId,
    table_names: ['enrollments'],
  });
  return events.map((event) => event.action_detail);
}

describe('Enrollment guests', { concurrent: false }, () => {
  let courseInstance: CourseInstance;

  beforeAll(helperServer.before());
  afterAll(helperServer.after);
  beforeAll(async () => {
    courseInstance = await selectCourseInstanceById('1');
  });

  async function createPendingEnrollment(
    options: Partial<Parameters<typeof createEnrollment>[0]> = {},
  ) {
    const pendingUid = `${uniqueTestValue('pending')}@example.com`;
    const enrollment = await createEnrollment({ courseInstance, pendingUid, ...options });
    return { enrollment, uid: pendingUid };
  }

  async function createBoundEnrollment(status: EnumEnrollmentStatus, isGuest = false) {
    const user = await createUser({ prefix: status });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: user.id,
      status,
      firstJoinedAt: new Date(),
      isGuest,
    });
    return { enrollment, uid: user.uid };
  }

  async function markAsGuest(enrollment: Enrollment) {
    await setEnrollmentsGuest({
      enrollments: [enrollment],
      isGuest: true,
      courseInstance,
      authzData,
      requiredRole: ['System'],
    });
  }

  describe('changing guest status', () => {
    test('changes only guest status and audits only real changes', async () => {
      const { enrollment } = await createBoundEnrollment('joined');
      const client = createTrpcClient();
      const enrollmentIds = [enrollment.id];

      assert.deepEqual(
        await client.enrollments.setGuest.mutate({ enrollmentIds, isGuest: false }),
        { changed: 0, unchanged: 1, notFound: 0 },
      );
      assert.isEmpty(await selectActionDetails(enrollment.id));

      await client.enrollments.setGuest.mutate({ enrollmentIds, isGuest: true });
      assert.deepEqual(await selectEnrollment(enrollment.id), { ...enrollment, is_guest: true });

      await client.enrollments.setGuest.mutate({ enrollmentIds, isGuest: false });
      assert.deepEqual(await selectEnrollment(enrollment.id), enrollment);
      assert.sameMembers(await selectActionDetails(enrollment.id), [
        'marked_as_guest',
        'marked_as_non_guest',
      ]);
    });

    test('changes pending and user-bound enrollments in bulk for every status', async () => {
      const created = [
        await createPendingEnrollment(),
        await createPendingEnrollment({ status: 'rejected' }),
        await createBoundEnrollment('invited'),
        await createBoundEnrollment('joined'),
        await createBoundEnrollment('left'),
        await createBoundEnrollment('removed'),
        await createBoundEnrollment('blocked'),
      ].map(({ enrollment }) => enrollment);
      const { enrollment: existingGuest } = await createBoundEnrollment('joined', true);

      const result = await createTrpcClient().enrollments.setGuest.mutate({
        enrollmentIds: [...created.map(({ id }) => id), existingGuest.id, '999999999'],
        isGuest: true,
      });

      assert.deepEqual(result, { changed: created.length, unchanged: 1, notFound: 1 });
      assert.deepEqual(
        await selectEnrollments(created.map(({ id }) => id)),
        created.map((enrollment) => ({ ...enrollment, is_guest: true })),
      );
      for (const { id } of created) {
        assert.deepEqual(await selectActionDetails(id), ['marked_as_guest']);
      }
      assert.isEmpty(await selectActionDetails(existingGuest.id));
    });

    test('detaches pending LTI invitations without restoring the link later', async () => {
      const { id: lti13CourseInstanceId } = await createLti13CourseInstance(courseInstance);
      const { enrollment: pending } = await createPendingEnrollment({
        lti13CourseInstanceId,
        pendingLti13Sub: uniqueTestValue('sub'),
        pendingUin: uniqueTestValue('uin'),
        pendingName: 'Pending Student',
        pendingEmail: 'pending@example.com',
      });
      const user = await createUser({ prefix: 'lti-joined' });
      const joined = await createEnrollment({
        courseInstance,
        userId: user.id,
        status: 'joined',
        firstJoinedAt: new Date(),
        lti13CourseInstanceId,
      });
      const enrollmentIds = [pending.id, joined.id];
      const client = createTrpcClient();
      const detached = { ...pending, pending_lti13_sub: null, lti13_course_instance_id: null };

      await client.enrollments.setGuest.mutate({ enrollmentIds, isGuest: true });
      assert.deepEqual(await selectEnrollment(pending.id), { ...detached, is_guest: true });
      assert.deepEqual(await selectEnrollment(joined.id), { ...joined, is_guest: true });

      await client.enrollments.setGuest.mutate({ enrollmentIds, isGuest: false });
      assert.deepEqual(await selectEnrollment(pending.id), detached);
      assert.deepEqual(await selectEnrollment(joined.id), joined);
    });

    test('shows guest status on the student detail page', async () => {
      const { enrollment } = await createBoundEnrollment('removed', true);
      const response = await fetchCheerio(
        `${siteUrl}/pl/course_instance/1/instructor/instance_admin/enrollment/${enrollment.id}`,
      );
      assert.equal(response.status, 200);
      assert.lengthOf(response.$('h2:contains("Guest")'), 1);
      assert.isTrue(response.$('#guest-status').is(':checked'));
    });

    test('requires permission to edit student data', async () => {
      // This is the user that `pl_test_user=test_instructor` authenticates as.
      const { uid } = await getOrCreateUser({
        uid: 'instructor@example.com',
        name: 'Instructor User',
        uin: '100000000',
        email: 'instructor@example.com',
      });
      const instructor = await insertCoursePermissionsByUserUid({
        course_id: '1',
        uid,
        course_role: 'Owner',
        authn_user_id: '1',
      });
      await insertCourseInstancePermissions({
        course_id: '1',
        course_instance_id: '1',
        user_id: instructor.id,
        course_instance_role: 'Student Data Editor',
        authn_user_id: '1',
      });

      const { enrollment } = await createBoundEnrollment('joined');
      const response = await fetch(
        `${siteUrl}${getCourseInstanceTrpcUrl('1')}/enrollments.setGuest`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-TRPC': 'true',
            'X-CSRF-Token': createTrpcCsrfToken(instructor.id),
            cookie:
              'pl_test_user=test_instructor; pl2_requested_course_instance_role=Student Data Viewer',
          },
          body: JSON.stringify({ json: { enrollmentIds: [enrollment.id], isGuest: true } }),
        },
      );
      assert.equal(response.status, 403);
      assert.include(await response.text(), 'must be a student data editor');
      assert.isFalse((await selectEnrollment(enrollment.id)).is_guest);
    });
  });

  describe('inviting guests', () => {
    async function invite(uids: string[], options: { isGuest?: boolean; labelIds?: string[] }) {
      return await runStudentsJob({ __action: 'invite_uids', uids: uids.join(','), ...options });
    }

    async function selectByUid(uid: string) {
      const enrollment = await selectOptionalEnrollmentByUid({
        uid,
        courseInstance,
        authzData,
        requiredRole: ['System'],
      });
      assert.isNotNull(enrollment);
      return enrollment;
    }

    test('invites guests only when requested', async () => {
      const guestUid = `${uniqueTestValue('new-guest')}@example.com`;
      const studentUid = `${uniqueTestValue('new-student')}@example.com`;
      await invite([guestUid], { isGuest: true });
      await invite([studentUid], {});

      const guest = await selectByUid(guestUid);
      assert.equal(guest.status, 'invited');
      assert.isTrue(guest.is_guest);
      assert.deepEqual(await selectActionDetails(guest.id), ['invited']);
      assert.isFalse((await selectByUid(studentUid)).is_guest);
    });

    test('marks existing invited, joined, and re-invited students as guests', async () => {
      const invited = await createPendingEnrollment();
      const joined = await createBoundEnrollment('joined');
      const left = await createBoundEnrollment('left');
      const blocked = await createBoundEnrollment('blocked');
      const [label] = await selectStudentLabelsInCourseInstance(courseInstance);

      const output = await invite([invited.uid, joined.uid, left.uid, blocked.uid], {
        isGuest: true,
        labelIds: [label.id],
      });

      assert.include(output, `${invited.uid}: Marked as guest (already invited)`);
      assert.include(output, `${joined.uid}: Marked as guest (already enrolled)`);
      assert.include(output, `${left.uid}: Invited`);
      assert.include(output, `${blocked.uid}: Skipped (blocked)`);
      assert.deepEqual(await selectEnrollment(invited.enrollment.id), {
        ...invited.enrollment,
        is_guest: true,
      });
      assert.deepEqual(await selectEnrollment(joined.enrollment.id), {
        ...joined.enrollment,
        is_guest: true,
      });
      assert.deepEqual(await selectEnrollment(left.enrollment.id), {
        ...left.enrollment,
        status: 'invited',
        is_guest: true,
      });
      assert.deepEqual(await selectEnrollment(blocked.enrollment.id), blocked.enrollment);
    });

    test('keeps existing guests as guests when inviting non-guests', async () => {
      const { enrollment, uid } = await createBoundEnrollment('left', true);
      await invite([uid], { isGuest: false });
      assert.deepEqual(await selectEnrollment(enrollment.id), { ...enrollment, status: 'invited' });
    });
  });

  describe('student list synchronization', () => {
    async function sync(body: {
      toInvite?: string[];
      toCancelInvitation?: string[];
      toRemove?: string[];
      csv?: SyncCsv;
    }) {
      return await runStudentsJob({
        __action: 'sync_students',
        toInvite: [],
        toCancelInvitation: [],
        toRemove: [],
        ...body,
      });
    }

    test('skips students who became guests after the preview', async () => {
      const removed = await createBoundEnrollment('removed');
      const blocked = await createBoundEnrollment('blocked');
      const left = await createBoundEnrollment('left');
      const pending = await createPendingEnrollment();
      const reinvited = await createBoundEnrollment('invited');
      const joined = await createBoundEnrollment('joined');
      const nonGuest = await createBoundEnrollment('joined');
      const guests = [removed, blocked, left, pending, reinvited, joined];
      for (const { enrollment } of guests) await markAsGuest(enrollment);

      const output = await sync({
        toInvite: [removed.uid, blocked.uid, left.uid],
        toCancelInvitation: [pending.uid, reinvited.uid],
        toRemove: [joined.uid, nonGuest.uid],
      });

      for (const { enrollment, uid } of guests) {
        assert.include(output, `${uid}: Skipped (guest)`);
        assert.deepEqual(await selectEnrollment(enrollment.id), { ...enrollment, is_guest: true });
        assert.deepEqual(await selectActionDetails(enrollment.id), ['marked_as_guest']);
      }
      assert.include(output, `Skipped (guest): ${guests.length}`);
      assert.equal((await selectEnrollment(nonGuest.enrollment.id)).status, 'removed');
    });

    test('ignores guests in CSV previews and label changes', async () => {
      const { enrollment, uid } = await createBoundEnrollment('removed');
      const [label] = await selectStudentLabelsInCourseInstance(courseInstance);
      const text = `uid,labels\n${uid},${label.name}`;
      const client = createTrpcClient();
      const { preview } = await client.studentSync.preview.mutate({ text });
      const item = preview.toInvite.find((item) => item.uid === uid);
      assert.isDefined(item?.labelUpdate);

      await markAsGuest(enrollment);
      const output = await sync({
        toInvite: [uid],
        csv: { text, labelUpdates: [item.labelUpdate] },
      });
      assert.include(output, `${uid}: Skipped (guest)`);
      assert.deepEqual(await selectEnrollment(enrollment.id), { ...enrollment, is_guest: true });

      const { preview: guestPreview } = await client.studentSync.preview.mutate({ text });
      assert.isEmpty(guestPreview.toInvite);
      assert.isAbove(guestPreview.ignoredGuestCount, 0);
    });
  });
});

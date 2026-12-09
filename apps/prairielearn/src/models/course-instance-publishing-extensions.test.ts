import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';

import { HttpStatusError } from '@prairielearn/error';

import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import type { CourseInstance, Enrollment } from '../lib/db-types.js';
import { TEST_COURSE_PATH } from '../lib/paths.js';
import * as helperCourse from '../tests/helperCourse.js';
import * as helperDb from '../tests/helperDb.js';
import { getOrCreateUser } from '../tests/utils/auth.js';

import {
  addPublishingExtension,
  editPublishingExtension,
  removePublishingExtension,
  selectEnrollmentsForPublishingExtension,
} from './course-instance-publishing-extensions.js';
import { selectCourseInstanceById } from './course-instances.js';
import { ensureUncheckedEnrollment } from './enrollment.js';

let courseInstance: CourseInstance;
let studentA: Enrollment;
let studentB: Enrollment;

async function enroll(uid: string): Promise<Enrollment> {
  const user = await getOrCreateUser({ uid, name: uid, uin: uid, email: uid });
  const enrollment = await ensureUncheckedEnrollment({
    userId: user.id,
    courseInstance,
    requiredRole: ['System'],
    authzData: dangerousFullSystemAuthz(),
    actionDetail: 'implicit_joined',
  });
  assert.isNotNull(enrollment);
  return enrollment;
}

beforeAll(async () => {
  await helperDb.before();
  await helperCourse.syncCourse(TEST_COURSE_PATH);
  courseInstance = {
    ...(await selectCourseInstanceById('1')),
    modern_publishing: true,
    publishing_start_date: new Date('2400-01-01T00:00:00Z'),
    publishing_end_date: new Date('2400-05-15T00:00:00Z'),
  };
  studentA = await enroll('ext-a@example.com');
  studentB = await enroll('ext-b@example.com');
});

afterAll(helperDb.after);

describe('course-instance publishing extension workflows', () => {
  it('enforces preconditions, deduplicates enrollments, validates unique names, and serializes deletion', async () => {
    const validEnd = new Date('2400-06-01T00:00:00Z');
    const earlyEnd = new Date('2400-05-01T00:00:00Z');

    await expect(
      addPublishingExtension({
        courseInstance: { ...courseInstance, modern_publishing: false },
        name: 'Legacy',
        endDate: validEnd,
        enrollments: [studentA],
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      addPublishingExtension({
        courseInstance: { ...courseInstance, publishing_start_date: null },
        name: 'Unpublished',
        endDate: validEnd,
        enrollments: [studentA],
        requirePublished: true,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      addPublishingExtension({
        courseInstance,
        name: 'Too early',
        endDate: earlyEnd,
        enrollments: [studentA],
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Duplicate enrollment entries are deduplicated cleanly.
    const first = await addPublishingExtension({
      courseInstance,
      name: 'Makeup',
      endDate: validEnd,
      enrollments: [studentA, studentA],
    });
    expect(first.studentCount).toBe(1);

    await expect(
      addPublishingExtension({
        courseInstance,
        name: 'Makeup',
        endDate: validEnd,
        enrollments: [studentB],
      }),
    ).rejects.toEqual(expect.objectContaining({ status: 409 }));

    // Edit rejects early date by default, but allows it when validateEndDate is false.
    await expect(
      editPublishingExtension({
        courseInstance,
        extensionId: first.extension.id,
        endDate: earlyEnd,
      }),
    ).rejects.toMatchObject({ status: 400 });

    const edited = await editPublishingExtension({
      courseInstance,
      extensionId: first.extension.id,
      endDate: earlyEnd,
      enrollments: [studentB, studentB],
      validateEndDate: false,
    });
    expect(edited.studentCount).toBe(1);
    expect(edited.extension.end_date).toEqual(earlyEnd);
    expect(
      (await selectEnrollmentsForPublishingExtension({ extension: edited.extension })).map(
        (e) => e.id,
      ),
    ).toEqual([studentB.id]);

    // Missing or cross-instance extension IDs return 404.
    await expect(
      editPublishingExtension({
        courseInstance,
        extensionId: '999999999',
        name: 'Missing',
      }),
    ).rejects.toBeInstanceOf(HttpStatusError);

    const removed = await removePublishingExtension({
      courseInstance,
      extensionId: first.extension.id,
    });
    expect(removed.studentCount).toBe(1);

    await expect(
      removePublishingExtension({
        courseInstance,
        extensionId: first.extension.id,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

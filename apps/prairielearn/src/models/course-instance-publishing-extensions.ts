import * as error from '@prairielearn/error';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryRows,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import {
  type CourseInstance,
  type CourseInstancePublishingExtension,
  type CourseInstancePublishingExtensionEnrollment,
  CourseInstancePublishingExtensionEnrollmentSchema,
  CourseInstancePublishingExtensionSchema,
  type Enrollment,
  EnrollmentSchema,
} from '../lib/db-types.js';
import { lockEnrollments } from '../lib/enrollment/lock.js';

const sql = loadSqlEquiv(import.meta.url);

function assertPublishingExtensionBelongsToCourseInstance(
  extension: CourseInstancePublishingExtension,
  courseInstance: CourseInstance,
) {
  if (extension.course_instance_id !== courseInstance.id) {
    throw new error.HttpStatusError(403, 'Access denied');
  }
}

function assertEnrollmentBelongsToPublishingExtensionCourseInstance(
  enrollment: Enrollment,
  extension: CourseInstancePublishingExtension,
) {
  if (enrollment.course_instance_id !== extension.course_instance_id) {
    throw new error.HttpStatusError(
      403,
      'Enrollment does not belong to the same course instance as the publishing extension',
    );
  }
}

export async function selectPublishingExtensionById({
  id,
  courseInstance,
}: {
  id: string;
  courseInstance: CourseInstance;
}) {
  const extension = await queryRow(
    sql.select_publishing_extension_by_id,
    { id },
    CourseInstancePublishingExtensionSchema,
  );
  assertPublishingExtensionBelongsToCourseInstance(extension, courseInstance);
  return extension;
}

/** The course instance's publishing extension with this ID, or null if it has none. */
export async function selectOptionalPublishingExtensionById({
  id,
  courseInstance,
}: {
  id: string;
  courseInstance: CourseInstance;
}) {
  return await queryOptionalRow(
    sql.select_publishing_extension_by_id_in_course_instance,
    { id, course_instance_id: courseInstance.id },
    CourseInstancePublishingExtensionSchema,
  );
}

/**
 * Finds the latest publishing extension that applies to a specific enrollment.
 */
export async function selectLatestPublishingExtensionByEnrollment({
  enrollment,
}: {
  enrollment: Enrollment;
}) {
  return await queryOptionalRow(
    sql.select_latest_publishing_extension_by_enrollment_id,
    { enrollment_id: enrollment.id },
    CourseInstancePublishingExtensionSchema,
  );
}

/**
 * Finds the latest publishing extension assigned to any of the supplied
 * enrollments in this course instance.
 */
export async function selectLatestPublishingExtensionByEnrollmentIds({
  courseInstance,
  enrollmentIds,
}: {
  courseInstance: CourseInstance;
  enrollmentIds: readonly string[];
}) {
  if (enrollmentIds.length === 0) return null;

  return await queryOptionalRow(
    sql.select_latest_publishing_extension_by_enrollment_ids,
    {
      course_instance_id: courseInstance.id,
      enrollment_ids: [...enrollmentIds],
    },
    CourseInstancePublishingExtensionSchema,
  );
}

/**
 * Finds a publishing extension by name within a course instance.
 */
export async function selectPublishingExtensionByName({
  name,
  courseInstance,
}: {
  name: string;
  courseInstance: CourseInstance;
}): Promise<CourseInstancePublishingExtension | null> {
  const extension = await queryOptionalRow(
    sql.select_publishing_extension_by_name,
    { name, course_instance_id: courseInstance.id },
    CourseInstancePublishingExtensionSchema,
  );
  if (extension) {
    assertPublishingExtensionBelongsToCourseInstance(extension, courseInstance);
  }
  return extension;
}

/**
 * Creates a new publishing extension for a course instance.
 */
export async function insertPublishingExtension({
  courseInstance,
  name,
  endDate,
}: {
  courseInstance: CourseInstance;
  name: string | null;
  endDate: Date | null;
}): Promise<CourseInstancePublishingExtension> {
  return await queryRow(
    sql.insert_publishing_extension,
    {
      course_instance_id: courseInstance.id,
      name,
      end_date: endDate,
    },
    CourseInstancePublishingExtensionSchema,
  );
}

/**
 * Links a publishing extension to a specific enrollment.
 */
export async function addEnrollmentToPublishingExtension({
  courseInstancePublishingExtension,
  enrollment,
}: {
  courseInstancePublishingExtension: CourseInstancePublishingExtension;
  enrollment: Enrollment;
}): Promise<CourseInstancePublishingExtensionEnrollment> {
  assertEnrollmentBelongsToPublishingExtensionCourseInstance(
    enrollment,
    courseInstancePublishingExtension,
  );

  return await runInTransactionAsync(async () => {
    await lockEnrollments([enrollment.id]);

    return await queryRow(
      sql.add_enrollment_to_publishing_extension,
      {
        course_instance_publishing_extension_id: courseInstancePublishingExtension.id,
        enrollment_id: enrollment.id,
      },
      CourseInstancePublishingExtensionEnrollmentSchema,
    );
  });
}

/**
 * Removes a student from a publishing extension.
 */
export async function removeStudentFromPublishingExtension({
  courseInstancePublishingExtension,
  enrollment,
}: {
  courseInstancePublishingExtension: CourseInstancePublishingExtension;
  enrollment: Enrollment;
}): Promise<void> {
  assertEnrollmentBelongsToPublishingExtensionCourseInstance(
    enrollment,
    courseInstancePublishingExtension,
  );

  await runInTransactionAsync(async () => {
    await lockEnrollments([enrollment.id]);

    await execute(sql.remove_enrollment_from_publishing_extension, {
      extension_id: courseInstancePublishingExtension.id,
      enrollment_id: enrollment.id,
    });
  });
}

export async function updatePublishingExtensionEnrollments({
  courseInstancePublishingExtension,
  enrollmentsToAdd,
  enrollmentsToRemove,
}: {
  courseInstancePublishingExtension: CourseInstancePublishingExtension;
  enrollmentsToAdd: Enrollment[];
  enrollmentsToRemove: Enrollment[];
}): Promise<void> {
  const affectedEnrollments = [...enrollmentsToAdd, ...enrollmentsToRemove];
  for (const enrollment of affectedEnrollments) {
    assertEnrollmentBelongsToPublishingExtensionCourseInstance(
      enrollment,
      courseInstancePublishingExtension,
    );
  }

  await runInTransactionAsync(async () => {
    await lockEnrollments(affectedEnrollments.map((enrollment) => enrollment.id));

    for (const enrollment of enrollmentsToRemove) {
      await removeStudentFromPublishingExtension({
        courseInstancePublishingExtension,
        enrollment,
      });
    }

    for (const enrollment of enrollmentsToAdd) {
      await addEnrollmentToPublishingExtension({
        courseInstancePublishingExtension,
        enrollment,
      });
    }
  });
}

export async function createPublishingExtensionWithEnrollments({
  courseInstance,
  name,
  endDate,
  enrollments,
}: {
  courseInstance: CourseInstance;
  name: string | null;
  endDate: Date | null;
  enrollments: Enrollment[];
}): Promise<CourseInstancePublishingExtension> {
  for (const enrollment of enrollments) {
    if (enrollment.course_instance_id !== courseInstance.id) {
      throw new error.HttpStatusError(
        403,
        'Enrollment does not belong to the same course instance as the publishing extension',
      );
    }
  }

  return await runInTransactionAsync(async () => {
    await lockEnrollments(enrollments.map((enrollment) => enrollment.id));

    const extension = await insertPublishingExtension({
      courseInstance,
      name,
      endDate,
    });

    for (const enrollment of enrollments) {
      await addEnrollmentToPublishingExtension({
        courseInstancePublishingExtension: extension,
        enrollment,
      });
    }

    return extension;
  });
}

/**
 * Deletes a publishing extension.
 */
export async function deletePublishingExtension({
  extension,
  courseInstance,
}: {
  extension: CourseInstancePublishingExtension;
  courseInstance: CourseInstance;
}): Promise<void> {
  assertPublishingExtensionBelongsToCourseInstance(extension, courseInstance);
  await execute(sql.delete_publishing_extension, {
    extension_id: extension.id,
  });
}

export async function selectEnrollmentsForPublishingExtension({
  extension,
}: {
  extension: CourseInstancePublishingExtension;
}) {
  return await queryRows(
    sql.select_enrollments_for_publishing_extension,
    {
      extension_id: extension.id,
    },
    EnrollmentSchema,
  );
}
/**
 * Updates a publishing extension. Omitted fields are left unchanged.
 */
export async function updatePublishingExtension({
  extension,
  name,
  endDate,
}: {
  extension: CourseInstancePublishingExtension;
  name?: string | null;
  endDate?: Date | null;
}): Promise<CourseInstancePublishingExtension> {
  const updatedExtension = await queryRow(
    sql.update_publishing_extension,
    {
      extension_id: extension.id,
      update_name: name !== undefined,
      name: name ?? null,
      update_end_date: endDate !== undefined,
      end_date: endDate ?? null,
    },
    CourseInstancePublishingExtensionSchema,
  );
  return updatedExtension;
}

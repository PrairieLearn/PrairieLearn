import * as error from '@prairielearn/error';
import { formatDateFriendly } from '@prairielearn/formatter';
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
import { idsEqual } from '../lib/id.js';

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

type EnrollmentsSource = Enrollment[] | (() => Promise<Enrollment[]>);

function assertModernPublishing(courseInstance: CourseInstance) {
  if (!courseInstance.modern_publishing) {
    throw new error.HttpStatusError(
      400,
      'This course instance uses legacy access rules, which do not support publishing extensions.',
    );
  }
}

function assertEndDateAfterPublishing(courseInstance: CourseInstance, endDate: Date) {
  if (courseInstance.publishing_end_date && endDate <= courseInstance.publishing_end_date) {
    throw new error.HttpStatusError(
      400,
      `The course instance is open to everyone until ${formatDateFriendly(courseInstance.publishing_end_date, courseInstance.display_timezone)}, so a publishing extension must end later than that.`,
    );
  }
}

function duplicateNameError(name: string) {
  return new error.HttpStatusError(
    409,
    `A publishing extension named "${name}" already exists in this course instance.`,
  );
}

function isUniqueNameViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === '23505' &&
    'constraint' in err &&
    err.constraint === 'course_instance_publishing_extensions_unique_name'
  );
}

async function assertNameAvailable(
  courseInstance: CourseInstance,
  name: string,
  excludeExtension?: CourseInstancePublishingExtension,
) {
  const existing = await selectPublishingExtensionByName({ name, courseInstance });
  if (existing && !(excludeExtension && idsEqual(existing.id, excludeExtension.id))) {
    throw duplicateNameError(name);
  }
}

async function lockExistingExtension(courseInstance: CourseInstance, extensionId: string) {
  const extension = await queryOptionalRow(
    sql.select_publishing_extension_by_id_in_course_instance_for_update,
    { id: extensionId, course_instance_id: courseInstance.id },
    CourseInstancePublishingExtensionSchema,
  );
  if (!extension) {
    throw new error.HttpStatusError(
      404,
      `Course instance "${courseInstance.short_name}" has no publishing extension with ID ${extensionId}.`,
    );
  }
  return extension;
}

async function resolveUniqueEnrollments(source: EnrollmentsSource): Promise<Enrollment[]> {
  const list = typeof source === 'function' ? await source() : source;
  const byId = new Map<string, Enrollment>();
  for (const enrollment of list) {
    byId.set(enrollment.id, enrollment);
  }
  const unique = [...byId.values()];
  if (unique.length === 0) {
    throw new error.HttpStatusError(400, 'At least one enrolled student is required.');
  }
  return unique;
}

/**
 * Validates and creates a publishing extension with its student enrollments in one transaction.
 */
export async function addPublishingExtension({
  courseInstance,
  name,
  endDate,
  enrollments,
  requirePublished = false,
}: {
  courseInstance: CourseInstance;
  name: string | null;
  endDate: Date;
  enrollments: EnrollmentsSource;
  /** Require a saved `publishing_start_date` before adding extensions. */
  requirePublished?: boolean;
}): Promise<{ extension: CourseInstancePublishingExtension; studentCount: number }> {
  assertModernPublishing(courseInstance);
  if (requirePublished && !courseInstance.publishing_start_date) {
    throw new error.HttpStatusError(
      400,
      'This course instance is not published yet, so publishing extensions have no effect. Publish it first.',
    );
  }
  assertEndDateAfterPublishing(courseInstance, endDate);

  return await runInTransactionAsync(async () => {
    if (name !== null) await assertNameAvailable(courseInstance, name);
    const uniqueEnrollments = await resolveUniqueEnrollments(enrollments);
    try {
      const extension = await createPublishingExtensionWithEnrollments({
        courseInstance,
        name,
        endDate,
        enrollments: uniqueEnrollments,
      });
      return { extension, studentCount: uniqueEnrollments.length };
    } catch (err) {
      if (name !== null && isUniqueNameViolation(err)) throw duplicateNameError(name);
      throw err;
    }
  });
}

/**
 * Validates and updates a publishing extension and/or its enrollments in one transaction, locking
 * the extension row so concurrent membership replacements serialize cleanly.
 */
export async function editPublishingExtension({
  courseInstance,
  extensionId,
  name,
  endDate,
  enrollments,
  validateEndDate = true,
}: {
  courseInstance: CourseInstance;
  extensionId: string;
  name?: string | null;
  endDate?: Date;
  enrollments?: EnrollmentsSource;
  /**
   * When true (default), requires any provided `endDate` to be after the course instance's
   * `publishing_end_date`. Pass false to skip this check (matching `ExtensionModifyModal` edit mode).
   */
  validateEndDate?: boolean;
}): Promise<{ extension: CourseInstancePublishingExtension; studentCount: number }> {
  assertModernPublishing(courseInstance);

  return await runInTransactionAsync(async () => {
    const extension = await lockExistingExtension(courseInstance, extensionId);
    if (endDate !== undefined && validateEndDate) {
      assertEndDateAfterPublishing(courseInstance, endDate);
    }
    if (name !== undefined && name !== null) {
      await assertNameAvailable(courseInstance, name, extension);
    }
    const desiredEnrollments =
      enrollments !== undefined ? await resolveUniqueEnrollments(enrollments) : undefined;

    let updated = extension;
    if (name !== undefined || endDate !== undefined) {
      try {
        updated = await updatePublishingExtension({ extension, name, endDate });
      } catch (err) {
        if (name !== undefined && name !== null && isUniqueNameViolation(err)) {
          throw duplicateNameError(name);
        }
        throw err;
      }
    }

    const currentEnrollments = await selectEnrollmentsForPublishingExtension({
      extension: updated,
    });
    if (desiredEnrollments === undefined) {
      return { extension: updated, studentCount: currentEnrollments.length };
    }

    const desiredIds = new Set(desiredEnrollments.map(({ id }) => id));
    const currentIds = new Set(currentEnrollments.map(({ id }) => id));
    await updatePublishingExtensionEnrollments({
      courseInstancePublishingExtension: updated,
      enrollmentsToAdd: desiredEnrollments.filter(({ id }) => !currentIds.has(id)),
      enrollmentsToRemove: currentEnrollments.filter(({ id }) => !desiredIds.has(id)),
    });
    return { extension: updated, studentCount: desiredEnrollments.length };
  });
}

/**
 * Deletes a publishing extension in one transaction after locking its row.
 */
export async function removePublishingExtension({
  courseInstance,
  extensionId,
}: {
  courseInstance: CourseInstance;
  extensionId: string;
}): Promise<{ extension: CourseInstancePublishingExtension; studentCount: number }> {
  assertModernPublishing(courseInstance);
  return await runInTransactionAsync(async () => {
    const extension = await lockExistingExtension(courseInstance, extensionId);
    const enrollments = await selectEnrollmentsForPublishingExtension({ extension });
    await deletePublishingExtension({ extension, courseInstance });
    return { extension, studentCount: enrollments.length };
  });
}

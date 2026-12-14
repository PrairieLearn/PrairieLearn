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
  CourseInstancePublishingExtensionSchema,
  type Enrollment,
  EnrollmentSchema,
} from '../lib/db-types.js';
import { lockEnrollments } from '../lib/enrollment/lock.js';

const sql = loadSqlEquiv(import.meta.url);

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

function assertEnrollmentsBelongToCourseInstance(
  enrollments: Enrollment[],
  courseInstanceId: string,
) {
  for (const enrollment of enrollments) {
    if (enrollment.course_instance_id !== courseInstanceId) {
      throw new error.HttpStatusError(
        403,
        'Enrollment does not belong to the same course instance as the publishing extension',
      );
    }
  }
}

function translateUniqueNameError(err: unknown, name: string | null | undefined): never {
  if (
    name &&
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === '23505' &&
    'constraint' in err &&
    err.constraint === 'course_instance_publishing_extensions_unique_name'
  ) {
    throw new error.HttpStatusError(
      409,
      `A publishing extension named "${name}" already exists in this course instance.`,
    );
  }
  throw err;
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
  const unique = [...new Map(list.map((e) => [e.id, e])).values()];
  if (unique.length === 0) {
    throw new error.HttpStatusError(400, 'At least one enrolled student is required.');
  }
  return unique;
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
  assertEnrollmentsBelongToCourseInstance(enrollments, courseInstance.id);

  return await runInTransactionAsync(async () => {
    await lockEnrollments(enrollments.map((e) => e.id));

    const extension = await queryRow(
      sql.insert_publishing_extension,
      { course_instance_id: courseInstance.id, name, end_date: endDate },
      CourseInstancePublishingExtensionSchema,
    );

    for (const enrollment of enrollments) {
      await execute(sql.add_enrollment_to_publishing_extension, {
        course_instance_publishing_extension_id: extension.id,
        enrollment_id: enrollment.id,
      });
    }

    return extension;
  });
}

export async function deletePublishingExtension({
  extension,
  courseInstance,
}: {
  extension: CourseInstancePublishingExtension;
  courseInstance: CourseInstance;
}): Promise<void> {
  if (extension.course_instance_id !== courseInstance.id) {
    throw new error.HttpStatusError(403, 'Access denied');
  }
  await execute(sql.delete_publishing_extension, { extension_id: extension.id });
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
      translateUniqueNameError(err, name);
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
    const desired =
      enrollments !== undefined ? await resolveUniqueEnrollments(enrollments) : undefined;
    if (desired !== undefined) {
      assertEnrollmentsBelongToCourseInstance(desired, courseInstance.id);
    }

    let updated = extension;
    if (name !== undefined || endDate !== undefined) {
      try {
        updated = await queryRow(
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
      } catch (err) {
        translateUniqueNameError(err, name);
      }
    }

    const current = await queryRows(
      sql.select_enrollments_for_publishing_extension,
      { extension_id: updated.id },
      EnrollmentSchema,
    );
    if (desired === undefined) {
      return { extension: updated, studentCount: current.length };
    }

    const desiredIds = new Set(desired.map((e) => e.id));
    const currentIds = new Set(current.map((e) => e.id));
    const toRemove = current.filter((e) => !desiredIds.has(e.id));
    const toAdd = desired.filter((e) => !currentIds.has(e.id));
    await lockEnrollments([...toAdd, ...toRemove].map((e) => e.id));
    for (const enrollment of toRemove) {
      await execute(sql.remove_enrollment_from_publishing_extension, {
        extension_id: updated.id,
        enrollment_id: enrollment.id,
      });
    }
    for (const enrollment of toAdd) {
      await execute(sql.add_enrollment_to_publishing_extension, {
        course_instance_publishing_extension_id: updated.id,
        enrollment_id: enrollment.id,
      });
    }
    return { extension: updated, studentCount: desired.length };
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
    const enrollments = await queryRows(
      sql.select_enrollments_for_publishing_extension,
      { extension_id: extension.id },
      EnrollmentSchema,
    );
    await deletePublishingExtension({ extension, courseInstance });
    return { extension, studentCount: enrollments.length };
  });
}

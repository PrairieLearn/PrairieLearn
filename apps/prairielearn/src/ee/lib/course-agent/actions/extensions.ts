import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { formatDateFriendly } from '@prairielearn/formatter';
import { IdSchema } from '@prairielearn/zod';

import type { CourseInstancePublishingExtension } from '../../../../lib/db-types.js';
import { idsEqual } from '../../../../lib/id.js';
import {
  createPublishingExtensionWithEnrollments,
  deletePublishingExtension,
  selectEnrollmentsForPublishingExtension,
  selectOptionalPublishingExtensionById,
  selectPublishingExtensionByName,
  updatePublishingExtension,
  updatePublishingExtensionEnrollments,
} from '../../../../models/course-instance-publishing-extensions.js';
import { plainDateTimeStringToDate } from '../../../../pages/instructorInstanceAdminPublishing/utils/dateUtils.js';

import {
  COURSE_INSTANCE_INPUT,
  type CourseInstanceActionContext,
  LocalDateTimeSchema,
  canonicalIds,
  count,
  courseInstanceAction,
  formatLocalDateTime,
} from './action.js';
import {
  STUDENTS_INPUT,
  STUDENTS_NAMED_ONE_WAY,
  countStudents,
  selectStudents,
} from './students.js';

const EndDateSchema = LocalDateTimeSchema.describe(
  "When the students' access ends, as a local date and time in the course instance's timezone (its display_timezone), such as 2025-05-20T23:59, with no offset.",
);

const BaseNameSchema = z.string().trim().min(1).max(1000);

const NameSchema = BaseNameSchema.describe(
  'A name for the extension, unique in the course instance, such as "Makeup week".',
);

const ExtensionIdSchema = IdSchema.describe(
  'ID of the extension, from the extension_id column of the publishing_extension_members dataset.',
);

function refuseLegacyPublishing(ctx: CourseInstanceActionContext) {
  if (!ctx.course_instance.modern_publishing) {
    throw new HttpStatusError(
      400,
      'This course instance uses the older access rules, which have no extensions. Tell the instructor.',
    );
  }
}

function refuseUnpublished(ctx: CourseInstanceActionContext) {
  if (!ctx.course_instance.publishing_start_date) {
    throw new HttpStatusError(
      400,
      'This course instance is not published yet, so extensions have no effect. Publish it first.',
    );
  }
}

async function refuseTakenName(
  ctx: CourseInstanceActionContext,
  name: string,
  extension?: CourseInstancePublishingExtension,
) {
  const existing = await selectPublishingExtensionByName({
    name,
    courseInstance: ctx.course_instance,
  });
  if (existing && !(extension && idsEqual(existing.id, extension.id))) {
    throw new HttpStatusError(
      409,
      `The course instance already has an extension named "${name}". Use another name.`,
    );
  }
}

async function selectExtension(ctx: CourseInstanceActionContext, id: string) {
  const extension = await selectOptionalPublishingExtensionById({
    id,
    courseInstance: ctx.course_instance,
  });
  if (!extension) {
    throw new HttpStatusError(
      404,
      `The course instance "${ctx.course_instance.short_name}" has no extension with ID ${id}. Find one in the publishing_extension_members dataset.`,
    );
  }
  return extension;
}

function endDate(ctx: CourseInstanceActionContext, value: string) {
  return plainDateTimeStringToDate(value, ctx.course_instance.display_timezone);
}

/** Refuses a new end date that is not after the course instance's publishing end date. */
function checkEndDate(ctx: CourseInstanceActionContext, value: string) {
  const { publishing_end_date, display_timezone } = ctx.course_instance;
  if (publishing_end_date && endDate(ctx, value) <= publishing_end_date) {
    throw new HttpStatusError(
      400,
      `The course instance is open to everyone until ${formatDateFriendly(publishing_end_date, display_timezone)}, so an extension must end later than that.`,
    );
  }
}

function noPublishingEndDateNote(ctx: CourseInstanceActionContext) {
  return ctx.course_instance.publishing_end_date === null
    ? ' Extensions will not take effect until the course instance has a publishing end date.'
    : '';
}

function named(extension: CourseInstancePublishingExtension) {
  return extension.name === null ? 'the extension' : `the extension "${extension.name}"`;
}

function formatEndDate(ctx: CourseInstanceActionContext, date: Date) {
  return formatDateFriendly(date, ctx.course_instance.display_timezone);
}

const AddInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    name: NameSchema.optional(),
    end_date: EndDateSchema,
    ...STUDENTS_INPUT,
  })
  .refine(...STUDENTS_NAMED_ONE_WAY);

function changesStudents(input: { enrollment_ids?: string[]; uids?: string[] }) {
  return input.enrollment_ids !== undefined || input.uids !== undefined;
}

const EditInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    extension_id: ExtensionIdSchema,
    name: BaseNameSchema.nullable()
      .optional()
      .describe('A new name, unique in the course instance, or null to clear it. Omit to keep it.'),
    end_date: EndDateSchema.optional().describe(
      "A new end of the students' access, as a local date and time in the course instance's timezone (its display_timezone), such as 2025-05-20T23:59, with no offset. Omit to keep it.",
    ),
    enrollment_ids: STUDENTS_INPUT.enrollment_ids.describe(
      'Enrollment IDs of every student the extension should cover afterwards, from the students dataset. Students left out lose the extension. Give these or uids, or neither to keep its students.',
    ),
    uids: STUDENTS_INPUT.uids.describe(
      'UIDs of every student the extension should cover afterwards, as the instructor gave them. Students left out lose the extension. Give these or enrollment_ids, or neither to keep its students.',
    ),
  })
  .refine(
    (input) => !(input.enrollment_ids && input.uids),
    'Give the students as either enrollment_ids or uids, not both.',
  )
  .refine(
    (input) => input.name !== undefined || input.end_date !== undefined || changesStudents(input),
    'Give a new name, end_date, or students.',
  );

type EditInput = z.infer<typeof EditInputSchema>;

/** The edit as the card states it, such as `end May 20, 2025, 11:59 PM and cover only 3 students`. */
function describeEdit(input: EditInput) {
  const parts = [
    input.name !== undefined && (input.name === null ? 'have no name' : `be named "${input.name}"`),
    input.end_date !== undefined && `end ${formatLocalDateTime(input.end_date)}`,
    changesStudents(input) && `cover only ${countStudents(input)}`,
  ].filter(Boolean);
  const last = parts.pop();
  return parts.length > 0 ? `${parts.join(', ')}${parts.length > 1 ? ',' : ''} and ${last}` : last;
}

/** `1 student's` or `3 students'`. */
function studentsPossessive(input: z.infer<typeof AddInputSchema>) {
  const students = countStudents(input);
  return students.endsWith('s') ? `${students}'` : `${students}'s`;
}

export const extensionActions = {
  extensions_add: courseInstanceAction({
    description:
      'Give students access to the course instance after it closes for everyone else, as the Publishing page\'s "Add extension" does. Each assessment still follows its own dates.',
    describe: (input) =>
      `Extend ${studentsPossessive(input)} access to ${input.course_instance_short_name} until ${formatLocalDateTime(input.end_date)}${input.name === undefined ? '' : `, as "${input.name}"`}`,
    // The Publishing page offers extensions only to Editors who are also Student Data Editors.
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: AddInputSchema,
    run: async ({ ctx, input }) => {
      refuseLegacyPublishing(ctx);
      refuseUnpublished(ctx);
      checkEndDate(ctx, input.end_date);
      if (input.name !== undefined) await refuseTakenName(ctx, input.name);
      const enrollments = await selectStudents(ctx, input, { withUserOnly: true });
      const extension = await createPublishingExtensionWithEnrollments({
        courseInstance: ctx.course_instance,
        name: input.name ?? null,
        endDate: endDate(ctx, input.end_date),
        enrollments,
      });
      return {
        summary: `Added ${named(extension)} (ID ${extension.id}), giving ${count(enrollments.length, 'student')} access until ${formatEndDate(ctx, extension.end_date)}.${noPublishingEndDateNote(ctx)}`,
      };
    },
  }),
  extensions_edit: courseInstanceAction({
    description:
      "Change an extension's name, end date, or students, as the Publishing page does. Give only what changes.",
    describe: (input) =>
      `Change extension ${canonicalIds([input.extension_id])[0]} in ${input.course_instance_short_name} to ${describeEdit(input)}`,
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: EditInputSchema,
    run: async ({ ctx, input }) => {
      refuseLegacyPublishing(ctx);
      const extension = await selectExtension(ctx, input.extension_id);
      if (input.end_date !== undefined) checkEndDate(ctx, input.end_date);
      if (input.name !== undefined && input.name !== null) {
        await refuseTakenName(ctx, input.name, extension);
      }
      const updated =
        input.name !== undefined || input.end_date !== undefined
          ? await updatePublishingExtension({
              extension,
              name: input.name,
              endDate: input.end_date === undefined ? undefined : endDate(ctx, input.end_date),
            })
          : extension;
      const current = await selectEnrollmentsForPublishingExtension({ extension: updated });
      let studentCount = current.length;
      if (changesStudents(input)) {
        const desired = await selectStudents(ctx, input, { withUserOnly: true });
        const desiredIds = new Set(desired.map(({ id }) => id));
        const currentIds = new Set(current.map(({ id }) => id));
        await updatePublishingExtensionEnrollments({
          courseInstancePublishingExtension: updated,
          enrollmentsToAdd: desired.filter(({ id }) => !currentIds.has(id)),
          enrollmentsToRemove: current.filter(({ id }) => !desiredIds.has(id)),
        });
        studentCount = desired.length;
      }
      return {
        summary: `Updated ${named(updated)}, which now gives ${count(studentCount, 'student')} access until ${formatEndDate(ctx, updated.end_date)}.${noPublishingEndDateNote(ctx)}`,
      };
    },
  }),
  extensions_remove: courseInstanceAction({
    description: 'Remove an extension, as the Publishing page does.',
    describe: (input) =>
      `Remove extension ${canonicalIds([input.extension_id])[0]} from ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: z.strictObject({ ...COURSE_INSTANCE_INPUT, extension_id: ExtensionIdSchema }),
    run: async ({ ctx, input }) => {
      refuseLegacyPublishing(ctx);
      const extension = await selectExtension(ctx, input.extension_id);
      const students = await selectEnrollmentsForPublishingExtension({ extension });
      await deletePublishingExtension({ extension, courseInstance: ctx.course_instance });
      return {
        summary: `Removed ${named(extension)}, which covered ${count(students.length, 'student')}.`,
      };
    },
  }),
};

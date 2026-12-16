import { z } from 'zod';

import { formatDateFriendly } from '@prairielearn/formatter';
import { IdSchema } from '@prairielearn/zod';

import type { CourseInstancePublishingExtension } from '../../../../lib/db-types.js';
import {
  addPublishingExtension,
  editPublishingExtension,
  removePublishingExtension,
} from '../../../../models/course-instance-publishing-extensions.js';
import { plainDateTimeStringToDate } from '../../../../pages/instructorInstanceAdminPublishing/utils/dateUtils.js';

import {
  COURSE_INSTANCE_INPUT,
  type CourseInstanceActionContext,
  LocalDateTimeSchema,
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
  "When the students' access ends, as a local date and time in the course instance's display_timezone (such as 2025-05-20T23:59, with no offset).",
);

const BaseNameSchema = z.string().trim().min(1).max(1000);

const ExtensionIdSchema = IdSchema.describe(
  'ID of the publishing extension, from the extension_id column of the publishing_extension_members dataset.',
);

function parseEndDate(ctx: CourseInstanceActionContext, value: string) {
  return plainDateTimeStringToDate(value, ctx.course_instance.display_timezone);
}

function formatEndDate(ctx: CourseInstanceActionContext, date: Date) {
  return formatDateFriendly(date, ctx.course_instance.display_timezone);
}

function extensionLabel(extension: CourseInstancePublishingExtension) {
  return extension.name === null
    ? 'the publishing extension'
    : `the publishing extension "${extension.name}"`;
}

function noPublishingEndDateNote(ctx: CourseInstanceActionContext) {
  return ctx.course_instance.publishing_end_date === null
    ? ' Publishing extensions will not take effect until the course instance has a publishing end date.'
    : '';
}

function changesStudents(input: { enrollment_ids?: string[]; uids?: string[] }) {
  return input.enrollment_ids !== undefined || input.uids !== undefined;
}

const AddInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    name: BaseNameSchema.optional().describe(
      'Optional name for the publishing extension, unique in the course instance, such as "Makeup week".',
    ),
    end_date: EndDateSchema,
    ...STUDENTS_INPUT,
  })
  .refine(...STUDENTS_NAMED_ONE_WAY);

const EditInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    extension_id: ExtensionIdSchema,
    name: BaseNameSchema.nullable()
      .optional()
      .describe('A new name, unique in the course instance, or null to clear it. Omit to keep it.'),
    end_date: EndDateSchema.optional().describe(
      "A new end of the students' access (local date and time in display_timezone, no offset). Omit to keep it.",
    ),
    enrollment_ids: STUDENTS_INPUT.enrollment_ids.describe(
      'Enrollment IDs of every student the publishing extension should cover afterwards, from the students dataset. Students left out lose the extension. Give these or uids, or neither to keep its students.',
    ),
    uids: STUDENTS_INPUT.uids.describe(
      'UIDs of every student the publishing extension should cover afterwards. Students left out lose the extension. Give these or enrollment_ids, or neither to keep its students.',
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

function describeEdit(input: z.infer<typeof EditInputSchema>) {
  return [
    input.name !== undefined && (input.name === null ? 'clear name' : `name "${input.name}"`),
    input.end_date !== undefined && `end ${formatLocalDateTime(input.end_date)}`,
    changesStudents(input) && `cover only ${countStudents(input)}`,
  ]
    .filter(Boolean)
    .join(', ');
}

export const publishingExtensionActions = {
  create_publishing_extension: courseInstanceAction({
    title: 'Create a publishing extension',
    description:
      'Add a publishing extension giving students access to the course instance after it closes for everyone else. Each assessment still follows its own dates.',
    annotations: { destructiveHint: false, idempotentHint: false },
    describe: (input) =>
      `Add publishing extension${input.name ? ` "${input.name}"` : ''} for ${countStudents(input)} in ${input.course_instance_short_name} until ${formatLocalDateTime(input.end_date)}`,
    // The Publishing page offers publishing extensions only to Editors who are also Student Data Editors.
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: AddInputSchema,
    run: async ({ ctx, input }) => {
      const { extension, studentCount } = await addPublishingExtension({
        courseInstance: ctx.course_instance,
        name: input.name ?? null,
        endDate: parseEndDate(ctx, input.end_date),
        enrollments: () => selectStudents(ctx, input, { withUserOnly: true }),
        requirePublished: true,
      });
      return {
        summary: `Added ${extensionLabel(extension)} (ID ${extension.id}), giving ${count(studentCount, 'student')} access until ${formatEndDate(ctx, extension.end_date)}.${noPublishingEndDateNote(ctx)}`,
      };
    },
  }),
  update_publishing_extension: courseInstanceAction({
    title: 'Update a publishing extension',
    description:
      "Change a publishing extension's name, end date, or students. Give only what changes.",
    annotations: { destructiveHint: false, idempotentHint: true },
    describe: (input) =>
      `Update publishing extension ${input.extension_id} in ${input.course_instance_short_name}: ${describeEdit(input)}`,
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: EditInputSchema,
    run: async ({ ctx, input }) => {
      const { extension, studentCount } = await editPublishingExtension({
        courseInstance: ctx.course_instance,
        extensionId: input.extension_id,
        name: input.name,
        endDate: input.end_date === undefined ? undefined : parseEndDate(ctx, input.end_date),
        enrollments: changesStudents(input)
          ? () => selectStudents(ctx, input, { withUserOnly: true })
          : undefined,
      });
      return {
        summary: `Updated ${extensionLabel(extension)}, which now gives ${count(studentCount, 'student')} access until ${formatEndDate(ctx, extension.end_date)}.${noPublishingEndDateNote(ctx)}`,
      };
    },
  }),
  delete_publishing_extension: courseInstanceAction({
    title: 'Delete a publishing extension',
    description: 'Remove a publishing extension.',
    annotations: { destructiveHint: true, idempotentHint: false },
    describe: (input) =>
      `Remove publishing extension ${input.extension_id} from ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    courseRole: 'Editor',
    input: z.strictObject({ ...COURSE_INSTANCE_INPUT, extension_id: ExtensionIdSchema }),
    run: async ({ ctx, input }) => {
      const { extension, studentCount } = await removePublishingExtension({
        courseInstance: ctx.course_instance,
        extensionId: input.extension_id,
      });
      return {
        summary: `Removed ${extensionLabel(extension)}, which covered ${count(studentCount, 'student')}.`,
      };
    },
  }),
};

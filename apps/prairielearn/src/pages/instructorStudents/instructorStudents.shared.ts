import z from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { StaffEnrollmentSchema, StaffUserSchema } from '../../lib/client/safe-db-types.js';
import { EnumEnrollmentStatusSchema } from '../../lib/db-types.js';
import { MAX_STUDENT_LABELS_PER_COURSE_INSTANCE } from '../../schemas/infoCourseInstance.js';

export const STATUS_VALUES = [...EnumEnrollmentStatusSchema.options];

export const GUEST_FILTER_VALUES = ['yes', 'no'] as const;
export type GuestFilterValue = (typeof GUEST_FILTER_VALUES)[number];

/** The maximum number of enrollments whose guest status can be changed at once. */
export const MAX_GUEST_ENROLLMENTS = 1000;

export const StudentRowSchema = z.object({
  enrollment: StaffEnrollmentSchema,
  user: StaffUserSchema.nullable(),
  student_label_ids: z.array(IdSchema),
});

export type StudentRow = z.infer<typeof StudentRowSchema>;

const SyncLabelUpdateSchema = z.object({
  uid: z.email(),
  expected: z
    .object({
      enrollmentId: IdSchema,
      status: EnumEnrollmentStatusSchema,
      labelIds: z.array(IdSchema).max(MAX_STUDENT_LABELS_PER_COURSE_INSTANCE),
    })
    .nullable(),
  labelIds: z.array(IdSchema).max(MAX_STUDENT_LABELS_PER_COURSE_INSTANCE),
});
export type SyncLabelUpdate = z.infer<typeof SyncLabelUpdateSchema>;
export const MAX_SYNC_CSV_TEXT_LENGTH = 1_000_000;

export const SyncCsvSchema = z.object({
  text: z.string().min(1).max(MAX_SYNC_CSV_TEXT_LENGTH),
  labelUpdates: z.array(SyncLabelUpdateSchema).max(5000),
});
export type SyncCsv = z.infer<typeof SyncCsvSchema>;

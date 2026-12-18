import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { AIGradingStatsSchema } from '../../../ee/lib/ai-grading/types.js';
import {
  RawStaffInstanceQuestionSchema,
  StaffAssessmentQuestionSchema,
  StaffInstanceQuestionSchema,
  StaffUserSchema,
} from '../../../lib/client/safe-db-types.js';

export const InstanceQuestionRowSchema = z.object({
  instance_question: StaffInstanceQuestionSchema,
  assessment_open: z.boolean(),
  has_unpublished_changes: z.boolean(),
  uid: z.string().nullable(),
  uid_list: z.array(z.string()),
  user: StaffUserSchema.nullable(),
  group_members: z.array(StaffUserSchema),
  assigned_grader_name: z.string().nullable(),
  last_grader_name: z.string().nullable(),
  assigned_grader: StaffUserSchema.nullable(),
  last_grader: StaffUserSchema.nullable(),
  assessment_question: StaffAssessmentQuestionSchema,
  user_or_group_name: z.string().nullable(),
  open_issue_count: z.number().nullable(),
  rubric_grading_item_ids: z.array(IdSchema),
  enrollment_id: IdSchema.nullable(),
  student_label_ids: IdSchema.array(),
});
export const InstanceQuestionRowWithAIGradingStatsSchema = z.object({
  ...InstanceQuestionRowSchema.shape,
  instance_question: RawStaffInstanceQuestionSchema.extend(AIGradingStatsSchema.shape).brand(
    'StaffInstanceQuestion',
  ),
});

export type InstanceQuestionRowWithAIGradingStats = z.infer<
  typeof InstanceQuestionRowWithAIGradingStatsSchema
>;

export const GRADING_STATUS_VALUES = [
  'Requires grading',
  'Grading in progress',
  'Graded',
  'Graded, changes pending',
] as const;
export type GradingStatusValue = (typeof GRADING_STATUS_VALUES)[number];

export function getGradingStatus(row: InstanceQuestionRowWithAIGradingStats): GradingStatusValue {
  if (row.instance_question.requires_manual_grading) {
    return row.has_unpublished_changes ? 'Grading in progress' : 'Requires grading';
  }
  return row.has_unpublished_changes ? 'Graded, changes pending' : 'Graded';
}

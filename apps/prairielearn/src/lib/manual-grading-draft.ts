import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

// Keep blank inputs and both display units across reloads. Only the selected unit
// is authoritative when the grader publishes.
const scoreInput = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Number(value)));

export const ManualGradeDraftSchema = z.object({
  manualPoints: scoreInput,
  manualPercentage: scoreInput,
  autoPoints: scoreInput,
  autoPercentage: scoreInput,
  autoEditing: z.boolean(),
  adjustmentPoints: scoreInput,
  adjustmentPercentage: scoreInput,
  selectedRubricItemIds: z.array(IdSchema),
  feedback: z.string(),
});

export type ManualGradeDraft = z.infer<typeof ManualGradeDraftSchema>;

export const GradingVersionSchema = z.object({
  revision: z.number().int().nonnegative(),
  baseVersion: z.string(),
});
export type GradingVersion = z.infer<typeof GradingVersionSchema>;

export interface ManualGradingState extends GradingVersion {
  grade: ManualGradeDraft | null;
  published: boolean;
  stale: boolean;
}

export const DraftChangeSchema = GradingVersionSchema.extend({
  grade: ManualGradeDraftSchema,
  review: z.boolean().optional(),
});
export type DraftChange = z.infer<typeof DraftChangeSchema>;

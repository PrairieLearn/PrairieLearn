import { z } from 'zod';

export const RubricEvidenceSchema = z.strictObject({
  rubricItemId: z.string().regex(/^[1-9]\d{0,18}$/),
  description: z.string().min(1).max(4000),
  explanation: z.string().max(10000).optional(),
});
export type RubricEvidence = z.infer<typeof RubricEvidenceSchema>;

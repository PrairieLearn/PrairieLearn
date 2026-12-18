import { z } from 'zod';

export interface RubricItem {
  id: string;
  points: number;
  description: string;
  explanation: string | null;
}

export const RubricEvidenceSchema = z.strictObject({
  rubricItemId: z.string().regex(/^[1-9]\d{0,18}$/),
  description: z.string().min(1).max(4000),
  explanation: z.string().max(10000).optional(),
});
export type RubricEvidence = z.infer<typeof RubricEvidenceSchema>;

export function rubricEvidenceForItem(item: RubricItem): RubricEvidence {
  return {
    rubricItemId: item.id,
    description: item.description.slice(0, 4000) || 'Rubric item',
    explanation: item.explanation?.slice(0, 10000),
  };
}

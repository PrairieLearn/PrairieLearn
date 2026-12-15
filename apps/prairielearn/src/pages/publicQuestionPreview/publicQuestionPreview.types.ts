import { z } from 'zod';

import { PublicTagSchema, PublicTopicSchema } from '../../lib/client/safe-db-types.js';
import type { QuestionReuseOptions } from '../../lib/copy-content.js';

export const QuestionMetadataSchema = z.object({
  topic: PublicTopicSchema.nullable(),
  tags: z.array(PublicTagSchema),
  institution_name: z.string(),
});

export type PublicQuestionDetails = z.infer<typeof QuestionMetadataSchema> & {
  reuseOptions: QuestionReuseOptions;
};

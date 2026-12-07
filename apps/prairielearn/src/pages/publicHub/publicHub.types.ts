import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { PublicTopicSchema } from '../../lib/client/safe-db-types.js';

export const HubQuestionSchema = z.object({
  id: IdSchema,
  course_id: IdSchema,
  title: z.string(),
  course_name: z.string(),
  institution_name: z.string(),
  topic: PublicTopicSchema.nullable(),
});
export type HubQuestion = z.infer<typeof HubQuestionSchema>;

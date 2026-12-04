import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

/** The JSON Schema the course agent is shown. Values are serialized JSON, so an ID is a string of digits. */
export function toJsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, {
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema }) => {
      // `IdSchema.describe(...)` is a copy that shares its definition.
      if (zodSchema._zod.def !== IdSchema._zod.def) return;
      const { description } = jsonSchema;
      for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
      Object.assign(jsonSchema, {
        type: 'string',
        pattern: '^\\d+$',
        ...(description ? { description } : {}),
      });
    },
  });
}

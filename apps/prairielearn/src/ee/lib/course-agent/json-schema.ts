import { z } from 'zod';

/** The JSON Schema the course agent is shown. */
export function toJsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, { unrepresentable: 'any' });
}

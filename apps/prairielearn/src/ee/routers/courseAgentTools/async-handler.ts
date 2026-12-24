import type { RequestHandler } from 'express';
import asyncHandler from 'express-async-handler';
import type core from 'express-serve-static-core';
import type { z } from 'zod';

import type { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import type { Course, User } from '../../../lib/db-types.js';

export interface CourseAgentToolsLocals {
  authn_user: User;
  course: Course;
  authz_data: z.infer<typeof CoursePageAuthzDataSchema>;
}

/** An `asyncHandler` whose `res.locals` has the fields that this router's middleware set. */
export function toolsAsyncHandler<Locals extends Record<string, any> = CourseAgentToolsLocals>(
  handler: (
    ...args: Parameters<RequestHandler<core.ParamsDictionary, any, any, core.Query, Locals>>
  ) => void | Promise<void>,
) {
  return asyncHandler(
    handler as RequestHandler<core.ParamsDictionary, any, any, core.Query, Record<string, any>>,
  );
}

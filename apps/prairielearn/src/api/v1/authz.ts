import asyncHandler from 'express-async-handler';

import { HttpStatusError } from '@prairielearn/error';

export const authzHasCourseInstanceView = asyncHandler(async (req, res, next) => {
  if (!res.locals.authz_data.has_course_instance_permission_view) {
    throw new HttpStatusError(403, 'Requires student data view access');
  }
  next();
});

export function redactAccessRuleUids<T extends { uids: string[] | null }>(
  rules: T[],
  canViewStudentData: boolean,
) {
  if (canViewStudentData) return rules;

  // A null UID list means the rule applies regardless of UID.
  return rules.map(({ uids, ...rule }) =>
    uids === null ? { ...rule, uids } : { ...rule, uids_redacted: true },
  );
}

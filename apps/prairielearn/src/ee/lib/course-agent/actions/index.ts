import { z } from 'zod';

import type { CourseActionCatalog } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { runInTransactionAsync } from '@prairielearn/postgres';

import { type PageAuthzData, hasRole } from '../../../../lib/authz-data-lib.js';
import type { User } from '../../../../lib/db-types.js';

import type { CourseAction } from './action.js';
import { assessmentInstanceActions } from './assessment-instances.js';
import { issueActions } from './issues.js';
import { publishingExtensionActions } from './publishing-extensions.js';
import { studentLabelActions } from './student-labels.js';

/**
 * The actions that modify course state outside course files: the single source of truth for the
 * action catalog and execution.
 */
export const COURSE_AGENT_ACTIONS: Record<string, CourseAction> = {
  ...issueActions,
  ...studentLabelActions,
  ...publishingExtensionActions,
  ...assessmentInstanceActions,
};

// TODO: Remove once no active or checkpointed course-agent threads or reviews hold the old names.
const LEGACY_ACTION_ALIASES: Record<string, string> = {
  issues_close: 'close_issues',
  issues_reopen: 'reopen_issues',
  student_labels_add_students: 'add_students_to_label',
  student_labels_remove_students: 'remove_students_from_label',
  publishing_extensions_add: 'create_publishing_extension',
  publishing_extensions_edit: 'update_publishing_extension',
  publishing_extensions_remove: 'delete_publishing_extension',
  assessment_instances_set_time_limit: 'set_assessment_instance_time_limit',
};

/** Looks up an action definition by current name or legacy alias (never listed in catalogs). */
export function resolveCourseAction(name: string): CourseAction | null {
  const canonical = Object.hasOwn(LEGACY_ACTION_ALIASES, name) ? LEGACY_ACTION_ALIASES[name] : name;
  return Object.hasOwn(COURSE_AGENT_ACTIONS, canonical) ? COURSE_AGENT_ACTIONS[canonical] : null;
}

/** The action list endpoint's response. */
export function courseActionCatalog(
  authz?: PageAuthzData,
  editStudents = true,
): CourseActionCatalog {
  return {
    actions: Object.fromEntries(
      Object.entries(COURSE_AGENT_ACTIONS)
        .filter(
          ([, a]) =>
            (!authz || !a.courseRole || hasRole(authz, [a.courseRole])) &&
            (!a.courseInstanceRole || editStudents),
        )
        .map(([name, action]) => [
          name,
          {
            description: action.description,
            input: z.toJSONSchema(action.input),
          },
        ]),
    ),
  };
}

/** Runs an action as `user`, in a transaction, so a run that fails changes nothing. */
export async function runCourseAction(
  name: string,
  {
    user,
    course_id,
    input,
    administrator = false,
  }: { administrator?: boolean; user: User; course_id: string; input: unknown },
) {
  const action = resolveCourseAction(name);
  if (!action) {
    throw new HttpStatusError(
      404,
      `Unknown action "${name}". Actions: ${Object.keys(COURSE_AGENT_ACTIONS).join(', ')}.`,
    );
  }
  return await runInTransactionAsync(() => action.run(user, course_id, input, administrator));
}

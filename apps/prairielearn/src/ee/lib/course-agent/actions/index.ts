import { z } from 'zod';

import type { CourseActionCatalog } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { runInTransactionAsync } from '@prairielearn/postgres';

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

/** The action list endpoint's response. */
export function courseActionCatalog(): CourseActionCatalog {
  return {
    actions: Object.fromEntries(
      Object.entries(COURSE_AGENT_ACTIONS).map(([name, action]) => [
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
  { user, course_id, input }: { user: User; course_id: string; input: unknown },
) {
  if (!Object.hasOwn(COURSE_AGENT_ACTIONS, name)) {
    throw new HttpStatusError(
      404,
      `Unknown action "${name}". Actions: ${Object.keys(COURSE_AGENT_ACTIONS).join(', ')}.`,
    );
  }
  const action = COURSE_AGENT_ACTIONS[name];
  return await runInTransactionAsync(() => action.run(user, course_id, input));
}

import type { CourseActionCatalog } from '@prairielearn/course-agent-types';
import { runInTransactionAsync } from '@prairielearn/postgres';

import type { User } from '../../../../lib/db-types.js';
import { toJsonSchema } from '../json-schema.js';

import { type CourseAction, CourseActionError } from './action.js';
import { attemptActions } from './attempts.js';
import { extensionActions } from './extensions.js';
import { issueActions } from './issues.js';
import { studentActions } from './students.js';

/**
 * The actions the course agent can ask for: the single source of truth for what it can change
 * outside course files. The course agent service runs one only once it is approved. Within v1, only
 * add actions and optional inputs; a removal, rename, or change in meaning needs a new version.
 */
export const COURSE_AGENT_ACTIONS: Record<string, CourseAction> = {
  ...issueActions,
  ...studentActions,
  ...extensionActions,
  ...attemptActions,
};

const COURSE_ACTIONS_VERSION = 1;

/** The action list endpoint's response. */
export function courseActionCatalog(): CourseActionCatalog {
  return {
    version: COURSE_ACTIONS_VERSION,
    actions: Object.fromEntries(
      Object.entries(COURSE_AGENT_ACTIONS).map(([name, action]) => [
        name,
        { description: action.description, input: toJsonSchema(action.input) },
      ]),
    ),
  };
}

/** The action with this name, refusing an unknown one with a message for the agent. */
export function selectCourseAction(name: string) {
  if (!Object.hasOwn(COURSE_AGENT_ACTIONS, name)) {
    throw new CourseActionError(
      `Unknown action "${name}". Actions: ${Object.keys(COURSE_AGENT_ACTIONS).join(', ')}.`,
    );
  }
  return COURSE_AGENT_ACTIONS[name];
}

/** Runs an action as `user`, in a transaction, so a run that fails changes nothing. */
export async function runCourseAction(
  name: string,
  { user, course_id, input }: { user: User; course_id: string; input: unknown },
) {
  const action = selectCourseAction(name);
  return await runInTransactionAsync(() => action.run(user, course_id, input));
}

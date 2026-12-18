import type { McpServer } from '@modelcontextprotocol/server';

import { describeWithPermissions } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { COURSE_AGENT_ACTIONS, runCourseAction } from '../../lib/course-agent/actions/index.js';
import type { McpAuth } from '../auth.js';
import { authorizeMcpCourse } from '../course-access.js';

import { CourseIdSchema, makeToolLimiter, reply, runTool } from './helpers.js';

const COURSE_ACTIONS_PER_MINUTE = 30;

const courseActionsLimiter = makeToolLimiter('course-actions');

export function registerCourseActionTools(server: McpServer, auth: McpAuth) {
  for (const [name, action] of Object.entries(COURSE_AGENT_ACTIONS)) {
    const inputSchema = action.input.extend({ course_id: CourseIdSchema });

    server.registerTool(
      name,
      {
        title: action.title,
        description: describeWithPermissions(action),
        inputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: action.annotations.destructiveHint,
          idempotentHint: action.annotations.idempotentHint,
          openWorldHint: false,
        },
      },
      ({ course_id: rawCourseId, ...input }) =>
        runTool(name, auth, async () => {
          const course_id = CourseIdSchema.parse(rawCourseId);
          const { user } = await authorizeMcpCourse({ auth, course_id });
          if (config.nonVolatileRedisUrl) {
            const used = await courseActionsLimiter.addToIntervalUsage(auth.user_id, 1);
            if (used > COURSE_ACTIONS_PER_MINUTE) {
              return reply(
                'Too many course data modifications in the last minute. Wait a minute before trying again.',
                true,
              );
            }
          }
          const result = await runCourseAction(name, { user, course_id, input });
          return reply(result.summary);
        }),
    );
  }
}

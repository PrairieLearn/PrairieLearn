import type { McpServer } from '@modelcontextprotocol/server';
import async from 'async';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';

import { ipToMode } from '../../../lib/exam-mode.js';
import { features } from '../../../lib/features/index.js';
import { selectCoursesWithStaffAccess } from '../../../models/course.js';
import type { McpAuth } from '../auth.js';

import { reply, runTool } from './helpers.js';

async function listCourses(auth: McpAuth) {
  if (auth.ip === null) {
    throw new HttpStatusError(403, 'PrairieLearn could not determine the request IP address.');
  }
  const mode = await ipToMode({ ip: auth.ip, date: new Date(), authn_user_id: auth.user_id });
  if (mode !== 'Public') {
    throw new HttpStatusError(403, 'PrairieLearn cannot be used through an agent during an exam.');
  }

  const courses = (
    await selectCoursesWithStaffAccess({ user_id: auth.user_id, is_administrator: false })
  ).filter((course) => !course.example_course);

  const enabledCourses = await async.filterLimit(courses, 10, async (course) =>
    features.enabled('mcp-server', {
      institution_id: course.institution_id,
      course_id: course.id,
      user_id: auth.user_id,
    }),
  );

  if (enabledCourses.length === 0) {
    return reply('No courses with staff access found.');
  }

  return reply(
    [
      'Courses (use course_id with course tools):',
      ...enabledCourses.map(
        (course) =>
          `- course_id=${course.id} | ${course.short_name}: ${course.title} (role: ${course.permissions_course.course_role}${course.repository ? `, repository: ${course.repository}` : ''})`,
      ),
    ].join('\n'),
  );
}

export function registerListCoursesTool(server: McpServer, auth: McpAuth) {
  server.registerTool(
    'list_courses',
    {
      title: 'List courses',
      description:
        "List the PrairieLearn courses the user has staff access to, with each course's course_id, short name, title, role, and Git repository. Use this to look up course_id before calling course tools.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => runTool('list_courses', auth, () => listCourses(auth)),
  );
}

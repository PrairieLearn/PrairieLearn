import type { McpServer } from '@modelcontextprotocol/server';
import { groupBy } from 'es-toolkit';
import { z } from 'zod';

import {
  groupByStudentDataRole,
  selectCourseInstancesWithStaffAccessInCourses,
} from '../../../models/course-instances.js';
import { selectCoursesWithStaffAccess } from '../../../models/course.js';
import type { McpAuth } from '../auth.js';

import { reply, runTool } from './helpers.js';

const MAX_COURSES = 50;

function normalizeRepository(repo: string) {
  return repo
    .trim()
    .replace(/^(?:https?:\/\/|ssh:\/\/)/i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):/, '$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

function matchesCourse(
  course: { short_name: string | null; title: string | null; repository: string | null },
  query: string,
) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (course.short_name?.toLowerCase().includes(q) || course.title?.toLowerCase().includes(q)) {
    return true;
  }
  if (!course.repository) return false;
  const normalizedTarget = normalizeRepository(query);
  const normalizedRepo = normalizeRepository(course.repository);
  return (
    normalizedRepo === normalizedTarget ||
    normalizedRepo.endsWith(`/${normalizedTarget}`) ||
    course.repository.toLowerCase().includes(q)
  );
}

async function listCourses(auth: McpAuth, { query }: { query?: string }) {
  const matching = (
    await selectCoursesWithStaffAccess({ user_id: auth.user_id, is_administrator: false })
  ).filter((course) => !course.example_course && (!query || matchesCourse(course, query)));

  const listed = matching.slice(0, MAX_COURSES);
  const instances = await selectCourseInstancesWithStaffAccessInCourses({
    course_ids: listed.map((course) => course.id),
    user_id: auth.user_id,
    is_administrator: false,
  });
  const instancesByCourse = groupBy(instances, (instance) => instance.course_id);

  const courses = listed.map((course) => {
    const roles = groupByStudentDataRole(instancesByCourse[course.id] ?? []);
    return {
      course_id: course.id,
      short_name: course.short_name,
      title: course.title,
      course_role: course.permissions_course.course_role,
      student_data_editor: roles.studentDataEditor,
      student_data_viewer: roles.studentDataViewer,
      repository: course.repository,
    };
  });

  return reply(
    JSON.stringify(
      matching.length > MAX_COURSES
        ? { courses, total: matching.length, truncated: true }
        : { courses },
    ),
  );
}

export function registerListCoursesTool(server: McpServer, auth: McpAuth) {
  server.registerTool(
    'list_courses',
    {
      title: 'List courses',
      description:
        'List or search the PrairieLearn courses the user has staff access to. Returns JSON with course_id, short_name, title, course_role, student_data_editor and student_data_viewer (course instances where the user has that role), and repository (up to 50 courses). Pass query to filter by course short name, title, or Git repository.',
      inputSchema: z.strictObject({
        query: z
          .string()
          .optional()
          .describe(
            'Optional filter matching course short_name (infoCourse.json name), title, or Git repository URL/slug.',
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => runTool('list_courses', auth, () => listCourses(auth, args)),
  );
}

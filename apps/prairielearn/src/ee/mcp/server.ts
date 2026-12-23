import { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';

import type { McpAuth } from './auth.js';
import { getSkillCatalog, listSkills } from './skills.js';
import { registerCourseActionTools } from './tools/course-actions.js';
import { registerCourseDataTools } from './tools/course-data.js';
import { registerGetSkillTool } from './tools/get-skill.js';
import { registerListCoursesTool } from './tools/list-courses.js';
import { registerMigrateAllowAccessTool } from './tools/migrate-allow-access.js';
import { registerSyncCourseTool } from './tools/sync-course.js';

function hasCourseScope(auth: McpAuth) {
  return (
    auth.scopes.includes('course:sync') ||
    auth.scopes.includes('course_data:read') ||
    auth.scopes.includes('course_data:write')
  );
}

async function buildInstructions(auth: McpAuth, skillCatalog: SkillCatalog | null) {
  const skills = skillCatalog ? await listSkills(skillCatalog) : [];
  return [
    'PrairieLearn is a platform for online assessments. Use these tools to help course staff with their PrairieLearn course.',
    "Use PrairieLearn's own terms, and look up anything these tools and skills do not cover in its documentation at docs.prairielearn.com.",
    ...(auth.scopes.includes('course:sync')
      ? [
          "You work in the user's own copy of the course repository. To publish changes, commit and push them with the user's Git access, then call sync_course.",
        ]
      : []),
    ...(hasCourseScope(auth)
      ? [
          'Course tools take a course_id. Call list_courses to look up a course\'s ID (or use the number after "/pl/course/" in its PrairieLearn URL).',
          "Before starting, check the user's roles in list_courses against the roles that the tools and datasets you need require. Each tool's description names the roles it accepts, and list_course_datasets names them for each dataset, so call it before saying that data is unavailable. If a role is missing, say so first, skip that part, and suggest the change in chat instead.",
        ]
      : []),
    ...(skills.length > 0
      ? [
          'Before starting a task that matches one of these skills, read it with get_skill, unless your environment has already loaded it from this server:',
          ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
        ]
      : []),
  ].join('\n');
}

/**
 * A server for one request, acting for the user and within the limits of `auth`. It offers only
 * the tools the user allowed.
 */
export async function buildMcpServer(auth: McpAuth) {
  const skillCatalog = auth.scopes.includes('skills:read') ? await getSkillCatalog() : null;
  const server = new McpServer(
    { name: 'prairielearn', title: 'PrairieLearn', version: '0.1.0' },
    {
      instructions: await buildInstructions(auth, skillCatalog),
      // Disable list-change notifications: our stateless HTTP server does not keep SSE streams
      // open to push updates, and tools/skills only change on deploy (picked up on next initialize).
      capabilities: {
        tools: { listChanged: false },
        ...(skillCatalog ? { resources: { listChanged: false } } : {}),
      },
    },
  );

  if (skillCatalog) {
    // Serve skills natively via SEP-2640 ("Skills over MCP"). Keep `get_skill` as a fallback until
    // major clients support SEP-2640 (e.g. https://github.com/openai/codex/issues/48000).
    skillCatalog.attach(server);
    registerGetSkillTool(server, auth, skillCatalog);
    registerMigrateAllowAccessTool(server, auth);
  }

  if (hasCourseScope(auth)) {
    registerListCoursesTool(server, auth);
  }

  if (auth.scopes.includes('course:sync')) {
    registerSyncCourseTool(server, auth);
  }

  if (auth.scopes.includes('course_data:read')) {
    registerCourseDataTools(server, auth);
  }

  if (auth.scopes.includes('course_data:write')) {
    registerCourseActionTools(server, auth);
  }

  return server;
}

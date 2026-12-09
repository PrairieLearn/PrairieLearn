import { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';

import { parseAndMigrateAllowAccess } from '../lib/course-agent/allow-access-migration.js';

import type { McpAuth } from './auth.js';
import { getSkillCatalog, listSkills, readSkillFile } from './skills.js';

const AllowAccessMigrationArguments = z.strictObject({
  allowAccess: z
    .array(z.record(z.string(), z.unknown()))
    .describe("The assessment's allowAccess rules, as in its infoAssessment.json."),
  fallbackReleaseDate: z
    .string()
    .describe(
      'Release date for rules with no start date, as YYYY-MM-DDTHH:MM:SS in the course timezone: the start of the term the rules were written for.',
    ),
});

function formatList(label: string, items: string[]) {
  return items.length > 0 ? [`${label}:`, ...items.map((item) => `- ${item}`)] : [];
}

function migrateAssessmentAllowAccess(args: z.infer<typeof AllowAccessMigrationArguments>) {
  try {
    const result = parseAndMigrateAllowAccess(args);
    if (result.accessControl === null) {
      return reply(
        [
          'PrairieLearn cannot convert these allowAccess rules automatically.',
          ...formatList('Errors', result.errors),
          ...formatList('Notes', result.notes),
        ].join('\n'),
        true,
      );
    }
    return reply(
      [
        'Replace allowAccess in infoAssessment.json with this accessControl:',
        JSON.stringify(result.accessControl, null, 2),
        ...formatList('Notes', result.notes),
      ].join('\n'),
    );
  } catch (err) {
    if (err instanceof HttpStatusError && err.status < 500) {
      return reply(err.message, true);
    }
    throw err;
  }
}

function reply(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], isError };
}

async function buildInstructions(catalog: SkillCatalog) {
  const skills = await listSkills(catalog);
  return [
    'PrairieLearn is a platform for online assessments. Use these tools to help course staff with their PrairieLearn course.',
    "Use PrairieLearn's own terms, and look up anything these tools and skills do not cover in its documentation at docs.prairielearn.com.",
    'Before starting a task that matches one of these skills, read it with get_skill, unless your environment has already loaded it from this server:',
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
}

async function getSkill(catalog: SkillCatalog, { name, path }: { name?: string; path?: string }) {
  if (name === undefined) {
    const skills = await listSkills(catalog);
    return reply(
      ['Skills:', ...skills.map((skill) => `- ${skill.name}: ${skill.description}`)].join('\n'),
    );
  }
  const file = await readSkillFile(name, path, catalog);
  if (file === null) {
    return reply(
      path === undefined
        ? `There is no skill named "${name}". Call get_skill with no arguments to list the skills.`
        : `The skill "${name}" has no file "${path}". Call get_skill with only the name to list its files.`,
      true,
    );
  }
  if (path !== undefined) return reply(file.text);
  const others = file.files.filter((other) => other !== 'SKILL.md');
  return reply(
    [
      file.text,
      ...(others.length > 0
        ? ['', 'Other files in this skill, which get_skill returns by path:', ...others]
        : []),
    ].join('\n'),
  );
}

/** A server for one request, acting for the user and within the limits of `auth`. */
export async function buildMcpServer(auth: McpAuth) {
  const catalog = await getSkillCatalog();
  const server = new McpServer(
    { name: 'prairielearn', title: 'PrairieLearn', version: '0.1.0' },
    {
      instructions: await buildInstructions(catalog),
      // The tools and skills only change with a deploy. Saying so keeps agents from holding a
      // request open to wait for changes.
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    },
  );

  // Agents that support the skills extension find and load the skills themselves. get_skill
  // stays for the ones that do not.
  catalog.attach(server);

  server.registerTool(
    'get_skill',
    {
      title: 'Get a PrairieLearn skill',
      description:
        "Read PrairieLearn's instructions for a kind of task, such as writing questions. With no arguments, lists the skills. With a name, returns that skill's instructions and the names of its other files. With a name and a path, returns one of those files.",
      inputSchema: z.strictObject({
        name: z.string().optional().describe('The skill to read.'),
        path: z
          .string()
          .optional()
          .describe("One of the skill's other files, as listed with its instructions."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const result = await getSkill(catalog, args);
      logger.info('MCP tool call', {
        tool: 'get_skill',
        outcome: result.isError ? 'error' : 'ok',
        user_id: auth.user_id,
        oauth_grant_id: auth.oauth_grant_id,
        skill: args.name,
        path: args.path,
      });
      return result;
    },
  );

  server.registerTool(
    'migrate_assessment_allow_access',
    {
      title: 'Migrate legacy allowAccess rules',
      description:
        "Convert an assessment's legacy allowAccess rules to accessControl with PrairieLearn's converter, as its \"Migrate to modern format\" button does, rather than by hand. Returns the accessControl list to put in place of allowAccess, with the converter's notes, or the reasons it can't convert. To move an assessment to another term, convert first, then move all of its dates.",
      inputSchema: AllowAccessMigrationArguments,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const result = migrateAssessmentAllowAccess(args);
      logger.info('MCP tool call', {
        tool: 'migrate_assessment_allow_access',
        outcome: result.isError ? 'error' : 'ok',
        user_id: auth.user_id,
        oauth_grant_id: auth.oauth_grant_id,
      });
      return result;
    },
  );

  return server;
}

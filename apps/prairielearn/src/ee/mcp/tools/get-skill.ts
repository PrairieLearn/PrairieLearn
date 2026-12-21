import type { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';

import type { McpAuth } from '../auth.js';
import { listSkills, readSkillFile } from '../skills.js';

import { reply, runTool } from './helpers.js';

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

/**
 * Fallback tool for clients that do not yet support SEP-2640 ("Skills over MCP"), such as Codex
 * (https://github.com/openai/codex/issues/48000). Can be removed once major clients support it.
 */
export function registerGetSkillTool(server: McpServer, auth: McpAuth, catalog: SkillCatalog) {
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => runTool('get_skill', auth, () => getSkill(catalog, args)),
  );
}

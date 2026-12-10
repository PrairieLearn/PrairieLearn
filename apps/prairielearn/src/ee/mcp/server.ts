import { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';

import type { McpAuth } from './auth.js';
import { getSkillCatalog, listSkills } from './skills.js';
import { registerGetSkillTool } from './tools/get-skill.js';
import { registerMigrateAllowAccessTool } from './tools/migrate-allow-access.js';

async function buildInstructions(catalog: SkillCatalog) {
  const skills = await listSkills(catalog);
  return [
    'PrairieLearn is a platform for online assessments. Use these tools to help course staff with their PrairieLearn course.',
    "Use PrairieLearn's own terms, and look up anything these tools and skills do not cover in its documentation at docs.prairielearn.com.",
    'Before starting a task that matches one of these skills, read it with get_skill, unless your environment has already loaded it from this server:',
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join('\n');
}

/** A server for one request, acting for the user and within the limits of `auth`. */
export async function buildMcpServer(auth: McpAuth) {
  const catalog = await getSkillCatalog();
  const server = new McpServer(
    { name: 'prairielearn', title: 'PrairieLearn', version: '0.1.0' },
    {
      instructions: await buildInstructions(catalog),
      // Disable list-change notifications: our stateless HTTP server does not keep SSE streams
      // open to push updates, and tools/skills only change on deploy (picked up on next initialize).
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    },
  );

  // Serve skills natively via SEP-2640 ("Skills over MCP"). Keep `get_skill` as a fallback until
  // major clients support SEP-2640 (e.g. https://github.com/openai/codex/issues/48000).
  catalog.attach(server);
  registerGetSkillTool(server, auth, catalog);
  registerMigrateAllowAccessTool(server, auth);

  return server;
}

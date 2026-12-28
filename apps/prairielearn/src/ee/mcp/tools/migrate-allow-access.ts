import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { parseAndMigrateAllowAccess } from '../../lib/course-agent/allow-access-migration.js';
import type { McpAuth } from '../auth.js';

import { reply, runTool } from './helpers.js';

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
}

export function registerMigrateAllowAccessTool(server: McpServer, auth: McpAuth) {
  server.registerTool(
    'migrate_assessment_allow_access',
    {
      title: 'Migrate legacy allowAccess rules',
      description:
        "Convert an assessment's legacy allowAccess rules to accessControl with PrairieLearn's converter, as its \"Migrate to modern format\" button does, rather than by hand. Returns the accessControl list to put in place of allowAccess, with the converter's notes, or the reasons it can't convert. To move an assessment to another term, convert first, then move all of its dates.",
      inputSchema: AllowAccessMigrationArguments,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool('migrate_assessment_allow_access', auth, async () =>
        migrateAssessmentAllowAccess(args),
      ),
  );
}

import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { Redis } from 'ioredis';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as Sentry from '@prairielearn/sentry';
import { IdSchema } from '@prairielearn/zod';

import { config } from '../../lib/config.js';
import { pullAndUpdateCourse } from '../../lib/course.js';
import { RedisRateLimiter } from '../../lib/redis-rate-limiter.js';
import { getJobSequence } from '../../lib/server-jobs.js';
import { parseAndMigrateAllowAccess } from '../lib/course-agent/allow-access-migration.js';

import type { McpAuth } from './auth.js';
import { McpAccessError, authorizeMcpCourse } from './course-access.js';
import { getOrigin } from './oauth/config.js';
import { getSkillCatalog, listSkills, readSkillFile } from './skills.js';

// Hosted agents give up on a tool call after a few minutes, so a long sync isn't waited for.
const SYNC_WAIT_MS = 60_000;
const SYNC_OUTPUT_MAX_CHARS = 4000;
const SYNC_COURSE_PER_MINUTE = 6;

const syncCourseLimiter = new RedisRateLimiter({
  redis: () => {
    const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!);
    redis.on('error', (err) => logger.error('MCP sync limiter Redis error', err));
    return redis;
  },
  keyPrefix: () => config.cacheKeyPrefix + 'mcp-sync:',
  intervalSeconds: 60,
});

const CourseIdSchema = IdSchema.describe(
  'The course\'s ID: the number after "/pl/course/" in the address of any of its PrairieLearn pages.',
);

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

/**
 * Runs a tool and logs it. A refusal becomes an error result the agent can read and relay;
 * unexpected failures are reported internally and returned as a generic error so internal details
 * are not leaked to the agent.
 */
async function runTool(
  tool: string,
  auth: McpAuth,
  details: Record<string, unknown>,
  run: () => Promise<ReturnType<typeof reply>>,
) {
  const started = Date.now();
  const log = (outcome: string) =>
    logger.info('MCP tool call', {
      tool,
      outcome,
      user_id: auth.user_id,
      oauth_grant_id: auth.oauth_grant_id,
      elapsed_ms: Date.now() - started,
      ...details,
    });
  try {
    const result = await run();
    log(result.isError ? 'error' : 'ok');
    return result;
  } catch (err) {
    if (err instanceof McpAccessError) {
      log('refused');
      return reply(err.message, true);
    }
    log('failed');
    Sentry.captureException(err);
    logger.error('MCP tool failed', {
      tool,
      user_id: auth.user_id,
      oauth_grant_id: auth.oauth_grant_id,
      elapsed_ms: Date.now() - started,
      ...details,
      err,
    });
    return reply('An unexpected error occurred.', true);
  }
}

async function buildInstructions(auth: McpAuth, catalog: SkillCatalog | null) {
  const skills = catalog ? await listSkills(catalog) : [];
  return [
    'PrairieLearn is a platform for online assessments. Use these tools to help course staff with their PrairieLearn course.',
    "Use PrairieLearn's own terms, and look up anything these tools and skills do not cover in its documentation at docs.prairielearn.com.",
    ...(auth.scopes.includes('course:sync')
      ? [
          "You work in the user's own copy of the course repository. To publish changes, commit and push them with the user's Git access, then call sync_course.",
          'Course tools take a course_id, the number after "/pl/course/" in the address of any of the course\'s PrairieLearn pages.',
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

/** Pulls and syncs a course as the Sync button does, and reports how it went. */
async function syncCourse(auth: McpAuth, course_id: string) {
  const { course } = await authorizeMcpCourse({ auth, course_id, requiredRole: ['Editor'] });
  if (config.nonVolatileRedisUrl) {
    const used = await syncCourseLimiter.addToIntervalUsage(course.id, 1);
    if (used > SYNC_COURSE_PER_MINUTE) {
      return reply(
        `Course ${course.id} was synced too many times recently. Wait a minute before syncing again.`,
        true,
      );
    }
  }
  const { jobSequenceId, jobPromise } = await pullAndUpdateCourse({
    course,
    userId: auth.user_id,
    authnUserId: auth.user_id,
  });
  const waiting = new AbortController();
  // A failed job is reported from its status below, so its rejection is not an error here.
  const finished = await Promise.race([
    jobPromise.then(
      () => true,
      () => true,
    ),
    sleep(SYNC_WAIT_MS, false, { signal: waiting.signal }),
  ]);
  waiting.abort();

  const origin = getOrigin();
  const jobPage = `${origin}/pl/course/${course.id}/jobSequence/${jobSequenceId}`;
  if (!finished) {
    return reply(
      `The sync is still running after ${SYNC_WAIT_MS / 1000} seconds. The user can follow it at ${jobPage}.`,
    );
  }
  const jobSequence = await getJobSequence(jobSequenceId, course.id);
  // Job output is colored for the job page's terminal-style view.
  const output = stripVTControlCharacters(
    jobSequence.jobs.map((job) => job.output ?? '').join('\n'),
  ).trim();
  const succeeded = jobSequence.status === 'Success';
  return reply(
    [
      succeeded ? 'The sync succeeded.' : `The sync did not succeed (${jobSequence.status}).`,
      `Full output: ${jobPage}`,
      `Questions with sync errors or warnings are marked on ${origin}/pl/course/${course.id}/course_admin/questions`,
      '',
      output.length > SYNC_OUTPUT_MAX_CHARS
        ? `End of the output:\n…${output.slice(-SYNC_OUTPUT_MAX_CHARS)}`
        : `Output:\n${output}`,
    ].join('\n'),
    !succeeded,
  );
}

/**
 * A server for one request, acting for the user and within the limits of `auth`. It offers only
 * the tools the user allowed.
 */
export async function buildMcpServer(auth: McpAuth) {
  const catalog = auth.scopes.includes('skills:read') ? await getSkillCatalog() : null;
  const server = new McpServer(
    { name: 'prairielearn', title: 'PrairieLearn', version: '0.1.0' },
    {
      instructions: await buildInstructions(auth, catalog),
      // The tools and skills only change with a deploy. Saying so keeps agents from holding a
      // request open to wait for changes.
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    },
  );

  if (catalog) {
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
      async (args) =>
        await runTool('get_skill', auth, { skill: args.name, path: args.path }, () =>
          getSkill(catalog, args),
        ),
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
      async (args) =>
        await runTool('migrate_assessment_allow_access', auth, {}, async () =>
          migrateAssessmentAllowAccess(args),
        ),
    );
  }

  if (auth.scopes.includes('course:sync')) {
    server.registerTool(
      'sync_course',
      {
        title: 'Sync a course',
        description:
          "Pull the course's repository into PrairieLearn and sync it, as the Sync button does, so that pushed changes take effect. It only pulls what is already pushed to the course's branch. Waits up to a minute, then returns the result and the page that shows the full output. Needs Editor access to the course.",
        inputSchema: z.strictObject({ course_id: CourseIdSchema }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ course_id }) =>
        await runTool('sync_course', auth, { course_id }, () => syncCourse(auth, course_id)),
    );
  }

  return server;
}

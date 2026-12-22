import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { describeWithPermissions } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { pullAndUpdateCourse } from '../../../lib/course.js';
import { getJobSequence } from '../../../lib/server-jobs.js';
import type { McpAuth } from '../auth.js';
import { authorizeMcpCourse } from '../course-access.js';
import { getOrigin } from '../oauth/config.js';

import { CourseIdSchema, makeToolLimiter, reply, runTool } from './helpers.js';

// Keep well under the load balancer's ~60s request timeout so long syncs return a link instead of 504.
const SYNC_WAIT_MS = 45_000;
const SYNC_OUTPUT_MAX_CHARS = 4000;
const SYNC_COURSE_PER_MINUTE = 6;

const SYNC_COURSE_ROLE = 'Editor';
const syncCourseLimiter = makeToolLimiter('sync');

/** Pulls and syncs a course and reports how it went. */
async function syncCourse(auth: McpAuth, course_id: string) {
  const { course } = await authorizeMcpCourse({
    auth,
    course_id,
    requiredRole: [SYNC_COURSE_ROLE],
  });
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
  const unconfirmed = jobSequence.status === 'Running';
  const statusLine = succeeded
    ? 'The sync succeeded.'
    : unconfirmed
      ? 'The sync finished, but its final status could not be confirmed.'
      : `The sync did not succeed (${jobSequence.status}).`;
  return reply(
    [
      statusLine,
      `Full output: ${jobPage}`,
      '',
      output.length > SYNC_OUTPUT_MAX_CHARS
        ? `Output (truncated to the last ${SYNC_OUTPUT_MAX_CHARS} of ${output.length} characters):\n…${output.slice(-SYNC_OUTPUT_MAX_CHARS)}`
        : `Output:\n${output}`,
    ].join('\n'),
    !succeeded && !unconfirmed,
  );
}

export function registerSyncCourseTool(server: McpServer, auth: McpAuth) {
  server.registerTool(
    'sync_course',
    {
      title: 'Sync a course',
      description: describeWithPermissions({
        permissions: { courseRole: SYNC_COURSE_ROLE },
        description:
          "Pull the course's remote Git branch into PrairieLearn and sync it so pushed changes take effect.",
      }),
      inputSchema: z.strictObject({ course_id: CourseIdSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ course_id }) => runTool('sync_course', auth, () => syncCourse(auth, course_id)),
  );
}

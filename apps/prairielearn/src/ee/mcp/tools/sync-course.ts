import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { config } from '../../../lib/config.js';
import { pullAndUpdateCourse } from '../../../lib/course.js';
import { getJobSequence } from '../../../lib/server-jobs.js';
import type { McpAuth } from '../auth.js';
import { authorizeMcpCourse } from '../course-access.js';
import { getOrigin } from '../oauth/config.js';

import { CourseIdSchema, makeToolLimiter, reply, runTool } from './helpers.js';

// Hosted agents give up on a tool call after a few minutes, so a long sync isn't waited for.
const SYNC_WAIT_MS = 60_000;
const SYNC_OUTPUT_MAX_CHARS = 4000;
const SYNC_COURSE_PER_MINUTE = 6;

const syncCourseLimiter = makeToolLimiter('sync');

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

export function registerSyncCourseTool(server: McpServer, auth: McpAuth) {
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
    ({ course_id }) => runTool('sync_course', auth, () => syncCourse(auth, course_id)),
  );
}

import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { checkoutCourseRevision } from '../../../lib/course-git.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { listCommitFiles, listReviewBaseFiles } from './review-diff.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

/** Called under the editor's course lock before any writes, and again on Git push retry. */
export async function checkReviewConflicts(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
  job: ServerJob,
) {
  const originals = await listReviewBaseFiles(course, snapshot);
  // The editor resets to the last fetched remote branch, which can predate the commit the
  // agent started from. Fetch first so newer remote commits aren't reported as conflicts.
  const baseInHead = await execa(
    'git',
    ['merge-base', '--is-ancestor', snapshot.baseCommit, 'HEAD'],
    {
      cwd: course.path,
      reject: false,
    },
  );
  if (baseInHead.exitCode !== 0) {
    const env = {
      ...process.env,
      ...(config.gitSshCommand ? { GIT_SSH_COMMAND: config.gitSshCommand } : {}),
    };
    job.info('Fetch the reviewed base from remote git repository');
    await job.exec('git', ['fetch'], {
      cwd: course.path,
      env,
      cancelSignal: AbortSignal.timeout(30_000),
    });
    await checkoutCourseRevision(
      job,
      { cwd: course.path, env },
      { ref: `refs/remotes/origin/${course.branch}` },
    );
  }
  // Compare Git objects after the editor's reset, so working-tree filters and
  // line-ending conversion don't cause false conflicts against the reviewed blobs.
  const { stdout: head } = await execa('git', ['rev-parse', 'HEAD'], { cwd: course.path });
  const current = await listCommitFiles(course.path, head);
  const deleted = new Set(snapshot.deletions.map((file) => file.path));
  const conflicts = new Set<string>();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const before = originals.get(file);
    const now = current.get(file);
    // Comparing modes catches a file that became a symlink, which must not be written through.
    if (before?.sha !== now?.sha || before?.mode !== now?.mode) conflicts.add(file);
  }
  for (const { path: file } of snapshot.additions) {
    // A file or symlink where this file needs a folder.
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (current.has(dir) && !deleted.has(dir)) conflicts.add(dir);
    }
  }
  if (conflicts.size === 0) return;
  // The agent's result schema allows at most 100 paths.
  const paths = [...conflicts].slice(0, 100);
  job.data.courseAgentConflict = ReviewConflictSchema.parse({ paths });
  const more = conflicts.size > paths.length ? `, and ${conflicts.size - paths.length} more` : '';
  throw new Error(
    `Course files changed since this proposal: ${paths.join(', ')}${more}. No proposed changes were saved.`,
  );
}

import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { resolveCourseEntry } from '../../../lib/course-files.js';
import { checkoutCourseRevision } from '../../../lib/course-git.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { readReviewGitEntries } from './review-diff.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

/** Called under the editor's course lock before any writes, and again on Git push retry. */
export async function checkReviewConflicts(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
  job: ServerJob,
) {
  const originals = await readReviewGitEntries(course, snapshot);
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
  const { stdout: baseCommit } = await execa('git', ['rev-parse', 'HEAD'], { cwd: course.path });
  const files = [...snapshot.additions, ...snapshot.deletions];
  const current = await readReviewGitEntries(course, {
    baseCommit,
    additions: files,
    deletions: [],
  });
  const paths: string[] = [];
  for (const { path: file } of files) {
    if (originals.get(file)?.sha !== current.get(file)?.sha) {
      paths.push(file);
    } else if (!originals.has(file)) {
      // Git reports a new file as absent even if a new symlink in its parent
      // directory would redirect the upload onto a different course file.
      const target = await resolveCourseEntry(course.path, file);
      if (target !== path.join(course.path, file)) paths.push(file);
    }
  }
  if (paths.length === 0) return;
  job.data.courseAgentConflict = ReviewConflictSchema.parse({ paths });
  throw new Error(
    `Course files changed since this proposal: ${paths.join(', ')}. No proposed changes were saved.`,
  );
}

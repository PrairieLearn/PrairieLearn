import { execa } from 'execa';
import { z } from 'zod';

import { MAX_REVIEW_CONFLICT_PATHS, type ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { isRegularFile, listReviewTree, readReviewBaseTree } from './review-diff.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

/** Called under the editor's course lock before any writes, and again on Git push retry. */
export async function checkReviewConflicts(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
  job: ServerJob,
) {
  const originals = await readReviewBaseTree(course, snapshot);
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
    await job.exec('git', ['reset', '--hard', `origin/${course.branch}`], {
      cwd: course.path,
      env,
    });
  }
  // Compare Git objects after the editor's reset, so working-tree filters and
  // line-ending conversion don't cause false conflicts against the reviewed blobs.
  const { stdout: head } = await execa('git', ['rev-parse', 'HEAD'], { cwd: course.path });
  const current = await listReviewTree(course, head);
  const reviewed = [...snapshot.additions, ...snapshot.deletions].map((file) => file.path);
  // A symlink can have the same blob ID as the file it replaced, and writing through it would
  // leave the course directory.
  const symlinks = reviewed.filter((path) => {
    const entry = current.get(path);
    return entry && !isRegularFile(entry);
  });
  if (symlinks.length > 0) {
    throw new Error(
      `Course files became symlinks or submodules since this proposal, and reviews can't write to them: ${symlinks.slice(0, MAX_REVIEW_CONFLICT_PATHS).join(', ')}. No proposed changes were saved.`,
    );
  }
  const paths = reviewed.filter((path) => originals.get(path)?.sha !== current.get(path)?.sha);
  if (paths.length === 0) return;
  const shown = paths.slice(0, MAX_REVIEW_CONFLICT_PATHS);
  job.data.courseAgentConflict = ReviewConflictSchema.parse({ paths: shown });
  const more = paths.length - shown.length;
  throw new Error(
    `Course files changed since this proposal: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}. No proposed changes were saved.`,
  );
}

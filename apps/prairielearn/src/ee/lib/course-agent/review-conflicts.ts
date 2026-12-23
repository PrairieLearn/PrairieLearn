import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { checkoutCourseRevision } from '../../../lib/course-git.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { isRegularFile, listReviewTree, readReviewBaseTree } from './review-diff.js';

/** The files that changed since the review, and how many more there are than the result can list. */
export const ReviewConflictSchema = z.object({
  paths: z.array(z.string()),
  morePaths: z.number().optional(),
});

/** The most paths the agent service accepts in a result. */
const MAX_CONFLICT_PATHS = 100;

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
    await checkoutCourseRevision(
      job,
      { cwd: course.path, env },
      { ref: `refs/remotes/origin/${course.branch}` },
    );
  }
  // Compare Git objects after the editor's reset, so working-tree filters and
  // line-ending conversion don't cause false conflicts against the reviewed blobs.
  const { stdout: head } = await execa('git', ['rev-parse', 'HEAD'], { cwd: course.path });
  const current = await listReviewTree(course, head);
  const reviewed = [...snapshot.additions, ...snapshot.deletions].map((file) => file.path);
  const additionSet = new Set(snapshot.additions.map((file) => file.path));
  const deletedSet = new Set(snapshot.deletions.map((file) => file.path));

  const conflicts = new Set<string>();

  // 1. Exact reviewed paths. A symlink's blob ID can match the file it replaced, but writing to it
  //    would change the file it points to, which the instructor didn't review.
  for (const filePath of reviewed) {
    const entry = current.get(filePath);
    if (originals.get(filePath)?.sha !== entry?.sha || (entry && !isRegularFile(entry))) {
      conflicts.add(filePath);
    }
  }

  // 2. Ancestors of added paths that are now files, symlinks, or submodules instead of directories.
  for (const filePath of additionSet) {
    for (let dir = path.posix.dirname(filePath); dir !== '.'; dir = path.posix.dirname(dir)) {
      const entry = current.get(dir);
      if (entry && !(isRegularFile(entry) && deletedSet.has(dir))) conflicts.add(dir);
    }
  }

  // 3. Descendants of added paths: if a directory being replaced by a file (or a path now occupied
  //    by a directory) has unreviewed files in HEAD, report them as conflicts instead of wiping or
  //    failing with EISDIR.
  if (additionSet.size > 0) {
    for (const treePath of current.keys()) {
      if (deletedSet.has(treePath)) continue;
      for (let dir = path.posix.dirname(treePath); dir !== '.'; dir = path.posix.dirname(dir)) {
        if (!additionSet.has(dir)) continue;
        conflicts.add(treePath);
        break;
      }
    }
  }

  if (conflicts.size === 0) return;
  const paths = [...conflicts].slice(0, MAX_CONFLICT_PATHS);
  const morePaths = conflicts.size - paths.length;
  job.data.courseAgentConflict = ReviewConflictSchema.parse(
    morePaths > 0 ? { paths, morePaths } : { paths },
  );
  throw new Error(
    `Course files changed since this proposal: ${paths.join(', ')}${morePaths > 0 ? `, and ${morePaths} more` : ''}. No proposed changes were saved.`,
  );
}

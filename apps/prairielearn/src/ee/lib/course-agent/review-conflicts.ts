import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { identifyChangedFiles } from '../../../lib/chunks.js';
import { config } from '../../../lib/config.js';
import { checkoutCourseRevision } from '../../../lib/course-git.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { parentDirectories, readReviewBaseTree } from './review-diff.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

/** The directories where a review puts a file. */
export function getReplacedDirectories({ additions, deletions }: ReviewSnapshot) {
  const directories = new Set(deletions.flatMap((file) => parentDirectories(file.path)));
  return additions.map((file) => file.path).filter((file) => directories.has(file));
}

/** Without Git, a file that isn't in the review would be lost for good with its directory. */
export async function checkReplacedDirectories(
  course: Pick<Course, 'path'>,
  snapshot: ReviewSnapshot,
) {
  const deleted = new Set(snapshot.deletions.map((file) => file.path));
  for (const directory of getReplacedDirectories(snapshot)) {
    const fullPath = path.join(course.path, directory);
    if (!(await fs.pathExists(fullPath))) continue;
    for (const entry of await fs.readdir(fullPath, { recursive: true, withFileTypes: true })) {
      const file = path.relative(course.path, path.join(entry.parentPath, entry.name));
      if (!entry.isDirectory() && !deleted.has(file)) {
        throw new Error(
          `${directory} can't be replaced because ${file} is not in the reviewed changes. No proposed changes were saved.`,
        );
      }
    }
  }
}

/** Called under the editor's course lock before any writes, and again on Git push retry. */
export async function checkReviewConflicts(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
  job: ServerJob,
) {
  await readReviewBaseTree(course, snapshot);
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
  const changed = await identifyChangedFiles(course.path, snapshot.baseCommit, 'HEAD');
  const added = new Set(snapshot.additions.map((file) => file.path));
  const reviewed = new Set([
    ...snapshot.deletions.map((file) => file.path),
    // A file can now be where an added file needs a directory.
    ...[...added].flatMap((file) => [file, ...parentDirectories(file)]),
  ]);
  const conflicts = changed.filter(
    (file) =>
      reviewed.has(file) ||
      // An added file would replace the directory this new file is in.
      parentDirectories(file).some((directory) => added.has(directory)),
  );
  if (conflicts.length === 0) return;
  // The agent's result schema allows at most 100 paths.
  const paths = conflicts.slice(0, 100);
  job.data.courseAgentConflict = ReviewConflictSchema.parse({ paths });
  const more = conflicts.length - paths.length;
  throw new Error(
    `Course files changed since this proposal: ${paths.join(', ')}${more > 0 ? `, and ${more} more` : ''}. No proposed changes were saved.`,
  );
}

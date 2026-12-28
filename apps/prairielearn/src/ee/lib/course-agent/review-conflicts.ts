import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import { checkoutCourseRevision } from '../../../lib/course-git.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import { isRegularFile, listReviewTree, readReviewBaseTree } from './review-diff.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

function formatTruncatedPaths(paths: string[]) {
  const shown = paths.slice(0, 100);
  const more = paths.length - shown.length;
  return {
    shown,
    text: `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`,
  };
}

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

  const symlinks = new Set<string>();
  const conflicts = new Set<string>();

  // 1. Exact reviewed paths: reject new symlinks/submodules even if their blob ID matches the file
  //    they replaced (writing through a symlink would leave the course directory). A review can
  //    only delete the symlinks it started from.
  for (const filePath of reviewed) {
    const entry = current.get(filePath);
    const original = originals.get(filePath);
    if (entry && !isRegularFile(entry) && entry.mode !== original?.mode) {
      symlinks.add(filePath);
    } else if (original?.sha !== entry?.sha) {
      conflicts.add(filePath);
    }
  }

  // 2. Ancestors of added paths: reject symlink/submodule ancestors and flag conflicting files.
  //    Reviewed deletions happen first, so they aren't in the way.
  for (const filePath of additionSet) {
    for (let dir = path.posix.dirname(filePath); dir !== '.'; dir = path.posix.dirname(dir)) {
      const entry = current.get(dir);
      if (!entry || deletedSet.has(dir)) continue;
      if (!isRegularFile(entry)) {
        symlinks.add(dir);
      } else {
        conflicts.add(dir);
      }
    }
  }

  // 3. Descendants of added paths: if a directory being replaced by a file (or a path now occupied
  //    by a directory) has unreviewed files in HEAD, report them as conflicts instead of wiping or
  //    failing with EISDIR.
  if (additionSet.size > 0) {
    for (const [treePath, entry] of current) {
      if (deletedSet.has(treePath)) continue;
      for (let dir = path.posix.dirname(treePath); dir !== '.'; dir = path.posix.dirname(dir)) {
        if (!additionSet.has(dir)) continue;
        if (!isRegularFile(entry)) {
          symlinks.add(treePath);
        } else {
          conflicts.add(treePath);
        }
        break;
      }
    }
  }

  if (symlinks.size > 0) {
    const { text } = formatTruncatedPaths([...symlinks]);
    throw new Error(
      `Course files became symlinks or submodules since this proposal, and reviews can't write to them: ${text}. No proposed changes were saved.`,
    );
  }
  if (conflicts.size === 0) return;
  // The agent's result schema allows at most 100 paths.
  const { shown, text } = formatTruncatedPaths([...conflicts]);
  job.data.courseAgentConflict = ReviewConflictSchema.parse({ paths: shown });
  throw new Error(
    `Course files changed since this proposal: ${text}. No proposed changes were saved.`,
  );
}

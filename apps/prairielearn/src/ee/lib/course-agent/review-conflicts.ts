import { execa } from 'execa';
import { z } from 'zod';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';
import type { ServerJob } from '../../../lib/server-jobs.js';

import {
  ensureReviewBaseCommit,
  isRegularFileMode,
  parseDiffTree,
  withReviewBundle,
} from './review-bundle.js';

export const ReviewConflictSchema = z.object({ paths: z.array(z.string()) });

function formatTruncatedPaths(paths: string[]) {
  const shown = paths.slice(0, 100);
  const more = paths.length - shown.length;
  return {
    shown,
    text: `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`,
  };
}

/** Parse conflicted paths and their `HEAD` (stage 2) modes from `git merge-tree --write-tree -z`. */
function parseMergeTreeConflicts(output: Uint8Array) {
  const parts = Buffer.from(output).toString('utf8').split('\0');
  // Output format: <tree>\0<conflicted-file-info>...\0\0<message-record>...
  // Each conflicted-file-info is `<mode> <oid> <stage>\t<path>`.
  // Each message-record is `<numPaths>\0<path1>\0...\0<pathN>\0<conflictType>\0<message>\0`.
  const stage2ModeByMunged = new Map<string, string>();
  let index = 1;
  while (index < parts.length && parts[index] !== '') {
    const info = parts[index++];
    const tab = info.indexOf('\t');
    if (tab !== -1) {
      const [mode, , stage] = info.slice(0, tab).split(' ');
      if (stage === '2') stage2ModeByMunged.set(info.slice(tab + 1), mode);
    }
  }
  index += 1; // Skip empty separator between file-info and message sections.

  const conflicts: { path: string; stage2Mode: string | undefined; fileDir: boolean }[] = [];
  while (index < parts.length && parts[index] !== '') {
    const numPaths = Number(parts[index++]);
    const recordPaths = parts.slice(index, index + numPaths);
    index += numPaths;
    const conflictType = parts[index++] ?? '';
    index += 1; // Skip human-readable message.
    const stage2Mode = recordPaths.map((p) => stage2ModeByMunged.get(p)).find(Boolean);
    const rawPath: string | undefined = recordPaths[1] ?? recordPaths[0];
    if (rawPath) {
      conflicts.push({
        path: rawPath.replace(/~[0-9a-f]{40}$/, ''),
        stage2Mode,
        fileDir: conflictType.includes('file/directory'),
      });
    }
  }
  return conflicts;
}

/** Called under the editor's course lock before any writes, and again on Git push retry. */
export async function checkReviewConflicts(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
  bundlePath: string,
  job: ServerJob,
) {
  await ensureReviewBaseCommit(course, snapshot.baseCommit);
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

  const { stdout: head } = await execa('git', ['rev-parse', 'HEAD'], { cwd: course.path });
  await withReviewBundle(course, snapshot, bundlePath, async ({ gitDir, entries }) => {
    // Only inspect paths that changed upstream between baseCommit and HEAD, rather than the whole tree.
    const { stdout: upstreamRaw } = await execa(
      'git',
      ['-C', gitDir, 'diff-tree', '-r', '--no-renames', '-z', snapshot.baseCommit, head.trim()],
      { encoding: 'buffer', stripFinalNewline: false, maxBuffer: Infinity },
    );
    const upstream = parseDiffTree(upstreamRaw);
    const reviewed = new Set(entries.map((entry) => entry.path));

    const symlinks = new Set<string>();
    const conflicts = new Set<string>();

    // Any reviewed file touched upstream conflicts (never silently auto-merge unreviewed lines),
    // and any reviewed file that became a symlink/submodule is refused even with matching blob SHA.
    for (const change of upstream) {
      if (!reviewed.has(change.path)) continue;
      if (change.status !== 'D' && !isRegularFileMode(change.newMode)) {
        symlinks.add(change.path);
      } else {
        conflicts.add(change.path);
      }
    }

    // Native 3-way merge-tree checks file/directory collisions, symlink ancestors, and tree integrity.
    const merge = await execa(
      'git',
      [
        '-C',
        gitDir,
        'merge-tree',
        '--write-tree',
        '-z',
        `--merge-base=${snapshot.baseCommit}`,
        head.trim(),
        snapshot.commit,
      ],
      { encoding: 'buffer', stripFinalNewline: false, reject: false, maxBuffer: Infinity },
    );
    if (merge.exitCode !== 0) {
      for (const conflict of parseMergeTreeConflicts(merge.stdout)) {
        if (conflict.stage2Mode && !isRegularFileMode(conflict.stage2Mode)) {
          symlinks.add(conflict.path);
        } else if (conflict.fileDir && !conflict.stage2Mode) {
          // A directory in HEAD collided with a proposed file; report the upstream files inside it.
          const prefix = `${conflict.path}/`;
          const nested = upstream.filter(
            (change) => change.status !== 'D' && change.path.startsWith(prefix),
          );
          if (nested.length > 0) {
            for (const change of nested) {
              if (!isRegularFileMode(change.newMode)) symlinks.add(change.path);
              else conflicts.add(change.path);
            }
          } else {
            conflicts.add(conflict.path);
          }
        } else {
          conflicts.add(conflict.path);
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
  });
}

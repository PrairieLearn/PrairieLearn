import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { openWorkspaceGradedFiles, writeWorkspaceGradedFilesArchive } from './graded-files.js';

export function getWorkspaceExamGraceSnapshotPath(
  root: string,
  workspaceId: string,
  workspaceVersion: number,
  deadline: Date,
) {
  return path.join(
    root,
    `workspace-${workspaceId}-${workspaceVersion}`,
    `exam-grace-${deadline.getTime()}.zip`,
  );
}

/** The caller must prevent workspace writes until this finishes. */
export async function writeWorkspaceGradedFilesSnapshot(
  directory: string,
  gradedFiles: string[],
  limits: { maxFiles: number; maxSize: number },
  snapshotPath: string,
) {
  const temporaryPath = `${snapshotPath}-${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
  try {
    await using files = await openWorkspaceGradedFiles(directory, gradedFiles, limits);
    await writeWorkspaceGradedFilesArchive(
      files,
      createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }),
    );
    await fs.rename(temporaryPath, snapshotPath);
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
}

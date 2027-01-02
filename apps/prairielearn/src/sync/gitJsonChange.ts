import path from 'node:path';

import { contains } from '@prairielearn/path-utils';

import { readCourseFileChanges, readJsonObjectAtRevision } from './gitChanges.js';

/** Checks the authored change, including commits pending since the last sync. */
export async function readSingleJsonChange({
  coursePath,
  oldHash,
  newHash,
  infoPath,
}: {
  coursePath: string;
  oldHash: string;
  newHash: string;
  infoPath: string;
}) {
  if (!contains(coursePath, infoPath)) return null;
  const file = path.relative(coursePath, infoPath);
  const diff = await readCourseFileChanges(coursePath, oldHash, newHash, {
    unchangedModeBasename: path.basename(infoPath),
  });
  if (diff?.changes.size !== 1 || diff.changes.get(file) !== 'M') return null;

  const [before, after] = await Promise.all([
    readJsonObjectAtRevision(coursePath, oldHash, file),
    readJsonObjectAtRevision(coursePath, newHash, file),
  ]);
  return before && after ? { before, after } : null;
}

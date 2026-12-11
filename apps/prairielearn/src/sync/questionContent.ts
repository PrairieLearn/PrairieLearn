import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';
import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';

import { type Course, QuestionSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** Shared Git checks for sharing validation and partial sync. */
export async function readQuestionContentChanges(
  coursePath: string,
  oldHash: string,
  newHash: string,
  editedFiles: string[] = [],
): Promise<string[] | null> {
  const gitOptions = { cwd: coursePath, reject: false } as const;
  const diff = await execa(
    'git',
    [
      'diff',
      '--relative',
      '--no-renames',
      '--ignore-submodules=none',
      '--raw',
      '-z',
      oldHash,
      newHash,
      '--',
      '.',
    ],
    gitOptions,
  );
  if (diff.exitCode !== 0) return null;

  const files = new Set(editedFiles);
  const entries = diff.stdout.split('\0');
  const regularOrAbsent = /^(100644|100755|000000)$/;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const [modeBefore, modeAfter] = entries[index].slice(1).split(' ');
    if (!regularOrAbsent.test(modeBefore) || !regularOrAbsent.test(modeAfter)) return null;
    files.add(entries[index + 1]);
  }
  if (files.size === 0) return [];
  if ([...files].some((file) => !file.startsWith('questions/'))) return null;

  // Symlinks (120000) and gitlinks (160000) can reach files outside the verified diff.
  const tracked = await execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions);
  if (
    tracked.exitCode !== 0 ||
    tracked.stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }
  return [...files];
}

/** A metadata-free change cannot remove a question or change its sharing declarations. */
export async function changesOnlyQuestionContent(
  coursePath: string,
  previousRevision: string,
  revision: string,
): Promise<boolean> {
  const files = await readQuestionContentChanges(coursePath, previousRevision, revision);
  return files?.every((file) => path.posix.basename(file) !== 'info.json') ?? false;
}

/** Requires the course lock and final checkout. Returns null when changes require full sync. */
export async function getQuestionContentPlan({
  course,
  oldHash,
  newHash,
  editedPaths = [],
}: {
  course: Course;
  oldHash: string | null;
  newHash: string;
  editedPaths?: string[];
}): Promise<string[] | null> {
  if (!oldHash) return null;
  // A reverted edit can have an empty net diff but still need reconciliation.
  if (editedPaths.some((file) => !contains(course.path, file))) return null;
  const files = await readQuestionContentChanges(
    course.path,
    oldHash,
    newHash,
    editedPaths.map((file) => path.relative(course.path, file)),
  );
  if (!files || files.length === 0) return files;

  const rows = await queryRows(
    sql.select_questions_for_files,
    { course_id: course.id, file_paths: files },
    z.object({ file_path: z.string(), question: QuestionSchema.nullable() }),
  );
  const qids = new Set<string>();
  const realCoursePath = await fs.realpath(course.path);
  for (const { file_path: file, question } of rows) {
    if (!question?.qid) return null;
    const infoPath = `questions/${question.qid}/info.json`;
    if (file === infoPath) return null;
    // Full sync creates diagnostic rows for directories without question metadata.
    if (!qids.has(question.qid) && !(await fs.pathExists(path.join(course.path, infoPath)))) {
      return null;
    }
    const absolutePath = path.join(course.path, file);
    if (!contains(course.path, absolutePath)) return null;
    if (await fs.pathExists(absolutePath)) {
      if ((await fs.realpath(absolutePath)) !== path.join(realCoursePath, file)) return null;
      if (!(await fs.lstat(absolutePath)).isFile()) return null;
    }
    qids.add(question.qid);
  }
  return [...qids];
}

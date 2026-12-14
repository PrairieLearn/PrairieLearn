import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';
import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';

import { type Course, type Question, QuestionSchema } from '../lib/db-types.js';
import { selectSharingSetsForQuestion } from '../models/sharing-set.js';
import { selectTagsByQuestionId } from '../models/tags.js';
import { selectTopicsByCourseId } from '../models/topics.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { loadInfoFile, loadQuestionInfo } from './course-db.js';
import { type InfoFile } from './infofile.js';

const sql = loadSqlEquiv(import.meta.url);

export type QuestionSyncChange =
  | { kind: 'content'; qid: string }
  | { kind: 'title'; qid: string; title: string }
  | { kind: 'recover'; qid: string; info: InfoFile<QuestionJson> };

/** Shared Git checks for sharing validation and partial sync. */
export async function readQuestionContentChanges(
  coursePath: string,
  oldHash: string,
  newHash: string,
  {
    editedFiles = [],
    requireUnchangedMetadataMode = false,
  }: { editedFiles?: string[]; requireUnchangedMetadataMode?: boolean } = {},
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
    const file = entries[index + 1];
    if (
      requireUnchangedMetadataMode &&
      path.posix.basename(file) === 'info.json' &&
      (modeBefore !== modeAfter || modeBefore === '000000')
    ) {
      return null;
    }
    files.add(file);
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

async function readQuestionMetadataAtRevision(coursePath: string, revision: string, file: string) {
  const blob = await execa('git', ['show', `${revision}:./${file}`], {
    cwd: coursePath,
    reject: false,
  });
  if (blob.exitCode !== 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(blob.stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(json);
  return parsed.success ? parsed.data : null;
}

function equalExceptTitle(
  { title: _oldTitle, ...before }: Record<string, unknown>,
  { title: _newTitle, ...after }: Record<string, unknown>,
) {
  return isDeepStrictEqual(before, after);
}

/** Question content and title changes leave question identity and sharing declarations intact. */
export async function changesOnlyQuestionContentOrTitles(
  coursePath: string,
  previousRevision: string,
  revision: string,
): Promise<boolean> {
  const files = await readQuestionContentChanges(coursePath, previousRevision, revision, {
    requireUnchangedMetadataMode: true,
  });
  if (!files) return false;
  for (const file of files) {
    if (path.posix.basename(file) !== 'info.json') continue;
    const [before, after] = await Promise.all([
      readQuestionMetadataAtRevision(coursePath, previousRevision, file),
      readQuestionMetadataAtRevision(coursePath, revision, file),
    ]);
    if (
      !before ||
      !after ||
      !QuestionJsonSchema.safeParse(before).success ||
      !QuestionJsonSchema.safeParse(after).success ||
      !equalExceptTitle(before, after)
    ) {
      return false;
    }
  }
  return true;
}

async function isRegularFileOrAbsent(coursePath: string, realCoursePath: string, file: string) {
  const absolutePath = path.join(coursePath, file);
  if (!contains(coursePath, absolutePath)) return false;
  if (!(await fs.pathExists(absolutePath))) return true;
  if ((await fs.realpath(absolutePath)) !== path.join(realCoursePath, file)) return false;
  return (await fs.lstat(absolutePath)).isFile();
}

async function getQuestionTitleChange(
  coursePath: string,
  file: string,
  qid: string,
  previous: Record<string, unknown>,
): Promise<QuestionSyncChange | null> {
  const loaded = await loadInfoFile<Record<string, unknown>>({ coursePath, filePath: file });
  if (!loaded?.data || loaded.errors.length > 0 || !equalExceptTitle(previous, loaded.data)) {
    return null;
  }
  const validated = QuestionJsonSchema.safeParse(loaded.data);
  return validated.success ? { kind: 'title', qid, title: validated.data.title } : null;
}

async function getQuestionRecoveryChange(
  course: Course,
  question: Question,
  qid: string,
  previous: Record<string, unknown>,
): Promise<QuestionSyncChange | null> {
  const info = await loadQuestionInfo(course, qid);
  if (!info || !question.uuid || info.uuid?.toLowerCase() !== question.uuid.toLowerCase()) {
    return null;
  }
  // Even unapplied preferences in the failed file can leave errors on assessments.
  // Use full sync until those assessments can be revalidated selectively.
  if (
    question.preferences_schema != null ||
    info.data?.preferences != null ||
    previous.preferences != null
  ) {
    return null;
  }
  // Assessment point splits depend on the grading method last applied to the database.
  if (
    info.data &&
    info.errors.length === 0 &&
    (info.data.gradingMethod === 'Manual') !== (question.grading_method === 'Manual')
  ) {
    return null;
  }
  if (info.data) {
    const sharingSets = await selectSharingSetsForQuestion({
      course_id: course.id,
      question_id: question.id,
    });
    // Validation errors must not bypass the pre-push sharing checks.
    if (
      info.data.sharePublicly !== question.share_publicly ||
      info.data.shareSourcePublicly !== question.share_source_publicly ||
      info.data.sharingSets?.length ||
      sharingSets.some((set) => set.in_set)
    ) {
      return null;
    }
  }
  if (info.data && info.errors.length === 0) {
    const [tags, topics] = await Promise.all([
      selectTagsByQuestionId(question.id),
      selectTopicsByCourseId(course.id),
    ]);
    // Recovery only reapplies metadata whose catalog dependencies are unchanged.
    if (
      !isDeepStrictEqual(new Set(tags.map((tag) => tag.name)), new Set(info.data.tags)) ||
      topics.find((topic) => topic.id === question.topic_id)?.name !== info.data.topic
    ) {
      return null;
    }
  }
  return { kind: 'recover', qid, info };
}

/** Requires the course lock and final checkout. Returns null when changes require full sync. */
export async function getQuestionSyncPlan({
  course,
  oldHash,
  newHash,
  editedPaths = [],
}: {
  course: Course;
  oldHash: string | null;
  newHash: string;
  editedPaths?: string[];
}): Promise<QuestionSyncChange[] | null> {
  if (!oldHash) return null;
  // A reverted edit can have an empty net diff but still need reconciliation.
  if (editedPaths.some((file) => !contains(course.path, file))) return null;
  const files = await readQuestionContentChanges(course.path, oldHash, newHash, {
    editedFiles: editedPaths.map((file) => path.relative(course.path, file)),
  });
  if (!files) return null;
  if (files.length === 0) return [];

  const rows = await queryRows(
    sql.select_questions_for_files,
    { course_id: course.id, file_paths: files },
    z.object({ file_path: z.string(), question: QuestionSchema.nullable() }),
  );
  const plan = new Map<string, QuestionSyncChange>();
  const realCoursePath = await fs.realpath(course.path);
  for (const { file_path: file, question } of rows) {
    if (!question?.qid) return null;
    const infoPath = `questions/${question.qid}/info.json`;
    // Full sync creates diagnostic rows for directories without question metadata.
    if (!plan.has(question.qid) && !(await fs.pathExists(path.join(course.path, infoPath)))) {
      return null;
    }
    if (!(await isRegularFileOrAbsent(course.path, realCoursePath, file))) return null;
    if (file !== infoPath) {
      if (!plan.has(question.qid)) plan.set(question.qid, { kind: 'content', qid: question.qid });
      continue;
    }

    const previous = await readQuestionMetadataAtRevision(course.path, oldHash, file);
    if (!previous) return null;
    const change = question.sync_errors
      ? await getQuestionRecoveryChange(course, question, question.qid, previous)
      : await getQuestionTitleChange(course.path, file, question.qid, previous);
    if (!change) return null;
    plan.set(question.qid, change);
  }
  return [...plan.values()];
}

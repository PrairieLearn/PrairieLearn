import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';
import { loadSqlEquiv, queryRow, queryRows, runInTransactionAsync } from '@prairielearn/postgres';

import { type Course, type Question, QuestionSchema } from '../lib/db-types.js';
import { selectQuestionByQid, syncQuestionTitle, syncQuestionTopic } from '../models/question.js';
import { selectSharingSetsForQuestion } from '../models/sharing-set.js';
import { selectTagNamesForOtherQuestions } from '../models/tags.js';
import { selectTopicNamesForOtherQuestions } from '../models/topics.js';
import { type CourseJson, CourseJsonSchema } from '../schemas/infoCourse.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { getDefaultTagsInUse, loadInfoFile, loadQuestionInfo } from './course-db.js';
import { deduplicateByName } from './deduplicate.js';
import * as questions from './fromDisk/questions.js';
import { syncQuestionTags } from './fromDisk/tags.js';
import { syncTopics } from './fromDisk/topics.js';
import { type InfoFile } from './infofile.js';
import { type QuestionRenameScope, verifyQuestionRename } from './questionRenameSync.js';

const sql = loadSqlEquiv(import.meta.url);

interface QuestionCatalogSync {
  tagsChanged: boolean;
  topicChanged: boolean;
  courseMetadata: Pick<CourseJson, 'tags' | 'topics'>;
}

export type QuestionSyncChange =
  | (QuestionRenameScope & { oldQid: string; title: string })
  | { kind: 'content'; qid: string }
  | { kind: 'title'; qid: string; title: string }
  | {
      kind: 'recover';
      qid: string;
      info: InfoFile<QuestionJson>;
      catalogs: QuestionCatalogSync | null;
    }
  | {
      kind: 'metadata';
      qid: string;
      metadata: { title: string; tags: string[]; topic: string };
      catalogs: QuestionCatalogSync;
    };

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
  if (!files || files.some((file) => !file.startsWith('questions/'))) return false;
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

async function getQuestionMetadataChange(
  coursePath: string,
  file: string,
  qid: string,
  previous: Record<string, unknown>,
): Promise<QuestionSyncChange | null> {
  const loaded = await loadInfoFile<Record<string, unknown>>({ coursePath, filePath: file });
  if (!loaded?.data || loaded.errors.length > 0) return null;
  const validated = QuestionJsonSchema.safeParse(loaded.data);
  if (!validated.success) return null;
  const { title: _oldTitle, tags: oldTags, topic: oldTopic, ...oldRemainingFields } = previous;
  const { title: _newTitle, tags: _newTags, topic: newTopic, ...newRemainingFields } = loaded.data;
  if (!isDeepStrictEqual(oldRemainingFields, newRemainingFields)) return null;

  const previousTags = QuestionJsonSchema.shape.tags.safeParse(oldTags);
  if (!previousTags.success) return null;
  const tagsChanged = !isDeepStrictEqual(new Set(previousTags.data), new Set(validated.data.tags));
  const topicChanged = oldTopic !== newTopic;
  if (!tagsChanged && !topicChanged) return { kind: 'title', qid, title: validated.data.title };

  const courseMetadata = await loadCourseCatalogMetadata(coursePath);
  if (!courseMetadata) return null;
  return {
    kind: 'metadata',
    qid,
    metadata: {
      title: validated.data.title,
      tags: validated.data.tags,
      topic: validated.data.topic,
    },
    catalogs: { tagsChanged, topicChanged, courseMetadata },
  };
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
  let catalogs: QuestionCatalogSync | null = null;
  if (info.data && info.errors.length === 0) {
    // Repairing the last invalid question can release unused entries in either catalog,
    // even if this question's tag and topic assignments stayed the same.
    const courseMetadata = await loadCourseCatalogMetadata(course.path);
    if (!courseMetadata) return null;
    catalogs = { tagsChanged: true, topicChanged: true, courseMetadata };
  }
  return { kind: 'recover', qid, info, catalogs };
}

/** Requires the course lock and final checkout. Returns null when changes require full sync. */
export async function getQuestionSyncPlan({
  course,
  oldHash,
  newHash,
  editedPaths = [],
  renameScope,
}: {
  course: Course;
  oldHash: string | null;
  newHash: string;
  editedPaths?: string[];
  renameScope?: QuestionRenameScope | null;
}): Promise<QuestionSyncChange[] | null> {
  if (!oldHash) return null;
  // A reverted edit can have an empty net diff but still need reconciliation.
  if (editedPaths.some((file) => !contains(course.path, file))) return null;
  const files = await readQuestionContentChanges(course.path, oldHash, newHash, {
    editedFiles: editedPaths.map((file) => path.relative(course.path, file)),
  });
  if (!files) return null;
  if (files.length === 0) return [];
  if (
    renameScope &&
    files.includes(`questions/${renameScope.qid}/info.json`) &&
    files.includes(`questions/${renameScope.newQid}/info.json`)
  ) {
    const renamed = await verifyQuestionRename({
      coursePath: course.path,
      oldHash,
      newHash,
      scope: renameScope,
    });
    return renamed ? [renamed] : null;
  }
  if (files.some((file) => !file.startsWith('questions/'))) return null;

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
      : await getQuestionMetadataChange(course.path, file, question.qid, previous);
    if (!change) return null;
    plan.set(question.qid, change);
  }
  return [...plan.values()];
}

async function loadCourseCatalogMetadata(coursePath: string) {
  const info = await loadInfoFile({ coursePath, filePath: 'infoCourse.json' });
  if (!info?.data || info.errors.length > 0) return null;
  const parsed = CourseJsonSchema.safeParse(info.data);
  return parsed.success ? parsed.data : null;
}

/** Requires the course lock; metadata and chunk activation share the caller transaction. */
export async function syncQuestionMetadata(
  course: Course,
  change: Extract<QuestionSyncChange, { kind: 'metadata' }>,
) {
  await runInTransactionAsync(async () => {
    const question = await selectQuestionByQid({ course_id: course.id, qid: change.qid });
    await syncQuestionCatalogs(course, question.id, change.metadata, change.catalogs);
    if (change.catalogs.topicChanged) {
      await syncQuestionTopic({
        course_id: course.id,
        qid: change.qid,
        topic: change.metadata.topic,
      });
    }
    if (question.title !== change.metadata.title) {
      await syncQuestionTitle({
        course_id: course.id,
        qid: change.qid,
        title: change.metadata.title,
      });
    }
  });
}

async function syncQuestionCatalogs(
  course: Course,
  questionId: string,
  metadata: Pick<QuestionJson, 'tags' | 'topic'>,
  catalogs: QuestionCatalogSync,
) {
  const { is_info_course_valid, other_questions_valid } = await queryRow(
    sql.select_catalog_validity,
    { course_id: course.id, question_id: questionId },
    z.object({ is_info_course_valid: z.boolean(), other_questions_valid: z.boolean() }),
  );
  const deleteUnused = is_info_course_valid && other_questions_valid;
  if (catalogs.tagsChanged) {
    const knownNames = new Set(
      await selectTagNamesForOtherQuestions({ course_id: course.id, question_id: questionId }),
    );
    metadata.tags.forEach((name) => knownNames.add(name));
    const courseTags = deduplicateByName(
      catalogs.courseMetadata.tags ?? [],
      getDefaultTagsInUse(knownNames),
    ).entries;
    await syncQuestionTags({
      courseId: course.id,
      courseTags,
      questionTags: [{ questionId, tags: metadata.tags }],
      knownNames,
      isInfoCourseValid: is_info_course_valid,
      deleteUnused,
    });
  }
  if (catalogs.topicChanged) {
    const knownNames = new Set(
      await selectTopicNamesForOtherQuestions({ course_id: course.id, question_id: questionId }),
    );
    knownNames.add(metadata.topic);
    await syncTopics({
      courseId: course.id,
      courseTopics: deduplicateByName(catalogs.courseMetadata.topics).entries,
      knownNames,
      isInfoCourseValid: is_info_course_valid,
      deleteUnused,
    });
  }
}

/** Requires the course lock; recovery shares the chunk activation transaction. */
export async function syncRecoveredQuestion(
  course: Course,
  change: Extract<QuestionSyncChange, { kind: 'recover' }>,
) {
  await runInTransactionAsync(async () => {
    if (change.catalogs && change.info.data) {
      const question = await selectQuestionByQid({ course_id: course.id, qid: change.qid });
      await syncQuestionCatalogs(course, question.id, change.info.data, change.catalogs);
    }
    await questions.sync(course.id, { questions: { [change.qid]: change.info } }, 'metadata');
  });
}

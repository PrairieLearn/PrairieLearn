import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';
import { loadSqlEquiv, queryRows, runInTransactionAsync } from '@prairielearn/postgres';

import { type Course, type Question, QuestionSchema } from '../lib/db-types.js';
import { selectQuestionByQid, syncQuestionTitle, syncQuestionTopic } from '../models/question.js';
import { selectSharingSetsForQuestion } from '../models/sharing-set.js';
import { selectTagNamesForOtherQuestions, selectTagsByQuestionId } from '../models/tags.js';
import { selectTopicNamesForOtherQuestions, selectTopicsByCourseId } from '../models/topics.js';
import { type CourseJson, CourseJsonSchema } from '../schemas/infoCourse.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { getDefaultTagsInUse, loadInfoFile, loadQuestionInfo } from './course-db.js';
import { deduplicateByName } from './deduplicate.js';
import * as questions from './fromDisk/questions.js';
import { syncQuestionTags } from './fromDisk/tags.js';
import { syncTopics } from './fromDisk/topics.js';
import { type InfoFile } from './infofile.js';

const sql = loadSqlEquiv(import.meta.url);

interface QuestionCatalogSync {
  tagsChanged: boolean;
  topicChanged: boolean;
  courseMetadata: Pick<CourseJson, 'tags' | 'topics'>;
}

export type QuestionSyncChange =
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
      tagsChanged: boolean;
      topicChanged: boolean;
      courseMetadata: Pick<CourseJson, 'tags' | 'topics'>;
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
  const { title: _newTitle, tags: newTags, topic: newTopic, ...newRemainingFields } = loaded.data;
  if (!isDeepStrictEqual(oldRemainingFields, newRemainingFields)) return null;

  const tagsChanged = !isDeepStrictEqual(oldTags, newTags);
  const topicChanged = oldTopic !== newTopic;
  if (!tagsChanged && !topicChanged) return { kind: 'title', qid, title: validated.data.title };

  const courseInfo = await loadInfoFile({ coursePath, filePath: 'infoCourse.json' });
  if (!courseInfo?.data || courseInfo.errors.length > 0) return null;
  const courseMetadata = CourseJsonSchema.safeParse(courseInfo.data);
  if (!courseMetadata.success) return null;
  return {
    kind: 'metadata',
    qid,
    metadata: {
      title: validated.data.title,
      tags: validated.data.tags,
      topic: validated.data.topic,
    },
    tagsChanged,
    topicChanged,
    courseMetadata: courseMetadata.data,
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
    const [tags, topics] = await Promise.all([
      selectTagsByQuestionId(question.id),
      selectTopicsByCourseId(course.id),
    ]);
    const tagsChanged = !isDeepStrictEqual(
      new Set(tags.map((tag) => tag.name)),
      new Set(info.data.tags),
    );
    const topicChanged =
      topics.find((topic) => topic.id === question.topic_id)?.name !== info.data.topic;
    if (tagsChanged || topicChanged) {
      const courseInfo = await loadInfoFile({
        coursePath: course.path,
        filePath: 'infoCourse.json',
      });
      if (!courseInfo?.data || courseInfo.errors.length > 0) return null;
      const courseMetadata = CourseJsonSchema.safeParse(courseInfo.data);
      if (!courseMetadata.success) return null;
      catalogs = { tagsChanged, topicChanged, courseMetadata: courseMetadata.data };
    }
  }
  return { kind: 'recover', qid, info, catalogs };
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
      : await getQuestionMetadataChange(course.path, file, question.qid, previous);
    if (!change) return null;
    plan.set(question.qid, change);
  }
  return [...plan.values()];
}

/** Requires the course lock; metadata and chunk activation share the caller transaction. */
export async function syncQuestionMetadata(
  course: Course,
  change: Extract<QuestionSyncChange, { kind: 'metadata' }>,
) {
  await runInTransactionAsync(async () => {
    const question = await selectQuestionByQid({ course_id: course.id, qid: change.qid });
    await syncQuestionCatalogs(course, question.id, change.metadata, change);
    if (change.topicChanged) {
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
      isInfoCourseValid: true,
      deleteUnused: true,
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
      isInfoCourseValid: true,
      deleteUnused: true,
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

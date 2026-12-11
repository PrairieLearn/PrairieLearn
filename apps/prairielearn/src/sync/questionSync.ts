import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { omit, pick } from 'es-toolkit';
import fs from 'fs-extra';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';
import {
  loadSqlEquiv,
  queryRow,
  queryRows,
  queryScalar,
  queryScalars,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import { type Course, type Question, QuestionSchema } from '../lib/db-types.js';
import {
  selectLiveQuestionsByQids,
  selectQuestionByQid,
  syncQuestionTitle,
  syncQuestionTopic,
} from '../models/question.js';
import { selectTagNamesForOtherQuestions } from '../models/tags.js';
import { selectTopicNamesForOtherQuestions } from '../models/topics.js';
import { type CourseJson, CourseJsonSchema } from '../schemas/infoCourse.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import {
  getDefaultTagsInUse,
  loadInfoFile,
  loadQuestionInfo,
  validateQuestion,
} from './course-db.js';
import { type CourseChanges, readCourseChanges, readJsonAtRevision } from './courseChanges.js';
import { deduplicateByName } from './deduplicate.js';
import * as questions from './fromDisk/questions.js';
import { syncQuestionTags } from './fromDisk/tags.js';
import { syncTopics } from './fromDisk/topics.js';
import { type InfoFile } from './infofile.js';
import {
  type QuestionAssessmentChange,
  hasPublicAssessmentUsingRecoveredQuestion,
  questionAssessmentFields,
} from './questionAssessmentSync.js';
import { planQuestionRename } from './questionRenameSync.js';
import {
  hasErroredAssessmentsReferencingQids,
  isQuestionQidEligibleForSync,
} from './questionSyncEligibility.js';
import { areQuestionsPrivate, isQuestionInSharingSet } from './sharing.js';

const sql = loadSqlEquiv(import.meta.url);

const questionSettingsFields = [
  'singleVariant',
  'showCorrectAnswer',
  'partialCredit',
  'authors',
  'comment',
  'dependencies',
  'workspaceOptions',
  'externalGradingOptions',
] as const satisfies readonly (keyof QuestionJson)[];

interface QuestionCatalogSync {
  tagsChanged: boolean;
  topicChanged: boolean;
  courseMetadata: Pick<CourseJson, 'tags' | 'topics'>;
}

export type QuestionSyncChange =
  | {
      kind: 'create';
      qid: string;
      question: QuestionJson;
      courseMetadata: Pick<CourseJson, 'tags' | 'topics'>;
    }
  | {
      kind: 'rename';
      oldQid: string;
      qid: string;
      title: string;
      preferences: QuestionJson['preferences'];
    }
  | { kind: 'content'; qid: string }
  | { kind: 'title'; qid: string; title: string }
  | {
      kind: 'recover' | 'settings';
      qid: string;
      info: InfoFile<QuestionJson>;
      catalogs: QuestionCatalogSync | null;
      assessmentChange?: QuestionAssessmentChange;
    }
  | {
      kind: 'metadata';
      qid: string;
      metadata: { title: string; tags: string[]; topic: string };
      catalogs: QuestionCatalogSync;
    };

export async function questionEditsPreserveSharing(
  course: Course,
  previousRevision: string,
  revision: string,
  diff: CourseChanges,
): Promise<boolean> {
  const { changes, changedModes } = diff;
  if (changes.size === 0) return true;
  if ([...changes.keys()].some((file) => !file.startsWith('questions/'))) return false;
  if ([...changedModes].some((file) => path.posix.basename(file) === 'info.json')) return false;
  if (!(await diff.getTrackedPaths())) return false;
  const metadataUuids = new Map<string, string>();
  for (const file of changes.keys()) {
    if (path.posix.basename(file) !== 'info.json') continue;
    const [before, after] = await Promise.all([
      readJsonAtRevision(course.path, previousRevision, file),
      readJsonAtRevision(course.path, revision, file),
    ]);
    const oldInfo = QuestionJsonSchema.safeParse(before);
    const newInfo = QuestionJsonSchema.safeParse(after);
    if (!oldInfo.success || !newInfo.success) return false;
    const sharingFields = ['uuid', 'sharePublicly', 'shareSourcePublicly', 'sharingSets'] as const;
    if (!isDeepStrictEqual(pick(oldInfo.data, sharingFields), pick(newInfo.data, sharingFields))) {
      return false;
    }
    if (
      validateQuestion({ question: oldInfo.data, sharingEnabled: true }).errors.length ||
      validateQuestion({ question: newInfo.data, sharingEnabled: true }).errors.length
    ) {
      return false;
    }
    const qid = file.slice('questions/'.length, -'/info.json'.length);
    metadataUuids.set(qid, oldInfo.data.uuid.toLowerCase());
  }
  if (!metadataUuids.size) return true;

  // Course-wide errors, such as an unknown sharing set, can leave the previous declarations active.
  const questions = await selectLiveQuestionsByQids(course.id, [...metadataUuids.keys()]);
  return (
    questions.length === metadataUuids.size &&
    questions.every((q) => !q.sync_errors && q.uuid === metadataUuids.get(q.qid))
  );
}

async function isRegularFileOrAbsent(coursePath: string, realCoursePath: string, file: string) {
  const absolutePath = path.join(coursePath, file);
  if (!contains(coursePath, absolutePath)) return false;
  if (!(await fs.pathExists(absolutePath))) return true;
  if ((await fs.realpath(absolutePath)) !== path.join(realCoursePath, file)) return false;
  return (await fs.lstat(absolutePath)).isFile();
}

function getAssessmentChange(
  question: Question,
  qid: string,
  data: QuestionJson,
): QuestionAssessmentChange | undefined {
  // Assessments with implicit points assign all of them to either manual or automatic grading.
  const implicitPointsChanged =
    (data.gradingMethod === 'Manual') !== (question.grading_method === 'Manual');
  if (
    !implicitPointsChanged &&
    isDeepStrictEqual(data.preferences ?? null, question.preferences_schema)
  ) {
    return undefined;
  }
  return { questionId: question.id, qid, implicitPointsChanged, preferences: data.preferences };
}

async function getQuestionMetadataChange(
  course: Course,
  question: Question,
  file: string,
  qid: string,
  previous: Record<string, unknown>,
  includeAssessmentFields: boolean,
): Promise<QuestionSyncChange | null> {
  const loaded = await loadInfoFile<Record<string, unknown>>({
    coursePath: course.path,
    filePath: file,
  });
  if (!loaded?.data || loaded.errors.length > 0) return null;
  const validated = QuestionJsonSchema.safeParse(loaded.data);
  if (!validated.success) return null;
  const { title: _oldTitle, tags: oldTags, topic: oldTopic, ...oldRemainingFields } = previous;
  const { title: _newTitle, tags: _newTags, topic: newTopic, ...newRemainingFields } = loaded.data;
  const supportedFields = includeAssessmentFields
    ? [...questionSettingsFields, ...questionAssessmentFields]
    : questionSettingsFields;
  if (
    !isDeepStrictEqual(
      omit(oldRemainingFields, supportedFields),
      omit(newRemainingFields, supportedFields),
    )
  ) {
    return null;
  }
  const gradingEdited =
    includeAssessmentFields &&
    !isDeepStrictEqual(oldRemainingFields.gradingMethod, newRemainingFields.gradingMethod);
  const preferencesEdited =
    includeAssessmentFields &&
    !isDeepStrictEqual(oldRemainingFields.preferences, newRemainingFields.preferences);
  let assessmentChange: QuestionAssessmentChange | undefined;
  if (gradingEdited || preferencesEdited) {
    const oldQuestion = QuestionJsonSchema.safeParse(previous);
    if (
      !oldQuestion.success ||
      oldQuestion.data.gradingMethod !== question.grading_method ||
      !isDeepStrictEqual(oldQuestion.data.preferences ?? null, question.preferences_schema) ||
      !(await areQuestionsPrivate(course.id, [question]))
    ) {
      return null;
    }
    assessmentChange = getAssessmentChange(question, qid, validated.data);
  }
  const settingsChanged = !isDeepStrictEqual(
    pick(oldRemainingFields, supportedFields),
    pick(newRemainingFields, supportedFields),
  );
  const previousTags = QuestionJsonSchema.shape.tags.safeParse(oldTags);
  if (!previousTags.success) return null;
  const tagsChanged = !isDeepStrictEqual(new Set(previousTags.data), new Set(validated.data.tags));
  const topicChanged = oldTopic !== newTopic;
  let catalogs: QuestionCatalogSync | null = null;
  if (tagsChanged || topicChanged) {
    const courseMetadata = await loadCourseCatalogMetadata(course.path);
    if (!courseMetadata) return null;
    catalogs = { tagsChanged, topicChanged, courseMetadata };
  }
  if (settingsChanged) {
    const info = await loadQuestionInfo(course, qid);
    if (
      !info ||
      info.errors.length > 0 ||
      !question.uuid ||
      info.uuid?.toLowerCase() !== question.uuid.toLowerCase()
    ) {
      return null;
    }
    return { kind: 'settings', qid, info, catalogs, assessmentChange };
  } else if (catalogs) {
    return {
      kind: 'metadata',
      qid,
      metadata: {
        title: validated.data.title,
        tags: validated.data.tags,
        topic: validated.data.topic,
      },
      catalogs,
    };
  } else {
    return { kind: 'title', qid, title: validated.data.title };
  }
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
  if (
    question.preferences_schema != null ||
    info.data?.preferences != null ||
    previous.preferences != null
  ) {
    return null;
  }
  if (info.data) {
    // Validation errors must not bypass the pre-push sharing checks.
    if (
      info.data.sharePublicly !== question.share_publicly ||
      info.data.shareSourcePublicly !== question.share_source_publicly ||
      info.data.sharingSets?.length ||
      (await isQuestionInSharingSet(question))
    ) {
      return null;
    }
  }
  let catalogs: QuestionCatalogSync | null = null;
  let assessmentChange: QuestionAssessmentChange | undefined;
  if (info.data && info.errors.length === 0) {
    if (
      info.data.gradingMethod !== question.grading_method &&
      (question.share_publicly || question.share_source_publicly)
    ) {
      return null;
    }
    assessmentChange = getAssessmentChange(question, qid, info.data);
    // A public assessment skips the sharing check for a question while it has errors.
    // Changes to points or preferences already revalidate all dependent assessments.
    if (
      !assessmentChange &&
      !info.data.sharePublicly &&
      !info.data.shareSourcePublicly &&
      (await hasPublicAssessmentUsingRecoveredQuestion(course, question.id, qid))
    ) {
      return null;
    }
    // Repairing the last invalid question can release unused entries in either catalog,
    // even if this question's tag and topic assignments stayed the same.
    const courseMetadata = await loadCourseCatalogMetadata(course.path);
    if (!courseMetadata) return null;
    catalogs = { tagsChanged: true, topicChanged: true, courseMetadata };
  }
  return { kind: 'recover', qid, info, catalogs, assessmentChange };
}

/** Requires the course lock and final checkout. Returns null when changes require full sync. */
export async function getQuestionSyncPlan({
  course,
  oldHash,
  newHash,
  editedPaths = [],
  includeDependentAssessments = false,
  diff,
}: {
  course: Course;
  oldHash: string | null;
  newHash: string;
  editedPaths?: string[];
  includeDependentAssessments?: boolean;
  diff?: CourseChanges;
}): Promise<QuestionSyncChange[] | null> {
  if (!oldHash) return null;
  // A reverted edit can have an empty net diff but still need reconciliation.
  if (editedPaths.some((file) => !contains(course.path, file))) return null;
  const editedFiles = editedPaths.map((file) => path.relative(course.path, file));
  const revision = diff ?? (await readCourseChanges(course.path, oldHash, newHash));
  if (!revision) return null;
  const { changes } = revision;
  const files = new Set([...changes.keys(), ...editedFiles]);
  if (files.size === 0) return [];
  if (!(await revision.getTrackedPaths())) return null;

  const plan = new Map<string, QuestionSyncChange>();
  const deletedInfoFiles: string[] = [];
  const addedInfoFiles: string[] = [];
  for (const [file, status] of changes) {
    if (!file.startsWith('questions/') || !file.endsWith('/info.json')) continue;
    if (status === 'D') deletedInfoFiles.push(file);
    if (status === 'A') addedInfoFiles.push(file);
  }
  if (deletedInfoFiles.length === 1 && addedInfoFiles.length === 1) {
    const oldQid = deletedInfoFiles[0].slice('questions/'.length, -'/info.json'.length);
    const newQid = addedInfoFiles[0].slice('questions/'.length, -'/info.json'.length);
    const rename = await planQuestionRename({
      course,
      oldHash,
      newHash,
      oldQid,
      newQid,
      changes,
      allowAssessmentRecovery: includeDependentAssessments,
    });
    if (!rename) return null;
    plan.set(newQid, {
      kind: 'rename',
      oldQid,
      qid: newQid,
      title: rename.title,
      preferences: rename.preferences,
    });
    for (const file of files) {
      if (
        file === `questions/${oldQid}` ||
        file.startsWith(`questions/${oldQid}/`) ||
        file === `questions/${newQid}` ||
        file.startsWith(`questions/${newQid}/`) ||
        rename.assessmentPaths.includes(file)
      ) {
        files.delete(file);
      }
    }
  }
  const createdUuids = new Set<string>();
  const createdQids = new Set<string>();
  for (const file of addedInfoFiles) {
    if (!files.has(file)) continue;
    const qid = file.slice('questions/'.length, -'/info.json'.length);
    const created = await verifyNewQuestion(course, qid, changes);
    if (!created) return null;
    const uuid = created.question.uuid.toLowerCase();
    if (createdUuids.has(uuid)) return null;
    createdUuids.add(uuid);
    createdQids.add(qid);
    plan.set(qid, created);
    for (const changedFile of files) {
      if (changedFile === `questions/${qid}` || changedFile.startsWith(`questions/${qid}/`)) {
        files.delete(changedFile);
      }
    }
  }
  if (createdQids.size > 0) {
    // Duplicate UUIDs are stored as null; check those source files before accepting new identities.
    const unidentifiedQids = await queryScalars(
      sql.select_question_qids_without_uuid,
      { course_id: course.id },
      z.string(),
    );
    for (const qid of unidentifiedQids) {
      const info = await loadInfoFile({
        coursePath: course.path,
        filePath: `questions/${qid}/info.json`,
      });
      if (info?.uuid && createdUuids.has(info.uuid.toLowerCase())) return null;
    }
    // A new QID can repair a missing reference even when no link exists in the database.
    if (
      !includeDependentAssessments &&
      (await hasErroredAssessmentsReferencingQids(course, createdQids))
    ) {
      return null;
    }
  }
  if ([...files].some((file) => !file.startsWith('questions/'))) return null;

  const rows = await queryRows(
    sql.select_questions_for_files,
    { course_id: course.id, file_paths: [...files] },
    z.object({ file_path: z.string(), question: QuestionSchema.nullable() }),
  );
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

    const previous = await readJsonAtRevision(course.path, oldHash, file);
    if (!previous) return null;
    const change = question.sync_errors
      ? await getQuestionRecoveryChange(course, question, question.qid, previous)
      : await getQuestionMetadataChange(
          course,
          question,
          file,
          question.qid,
          previous,
          includeDependentAssessments,
        );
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

/** Requires the course lock; question metadata shares the chunk activation transaction. */
export async function syncQuestionInfo(
  course: Course,
  change: Extract<QuestionSyncChange, { kind: 'recover' | 'settings' }>,
) {
  await runInTransactionAsync(async () => {
    if (change.catalogs && change.info.data) {
      const question = await selectQuestionByQid({ course_id: course.id, qid: change.qid });
      await syncQuestionCatalogs(course, question.id, change.info.data, change.catalogs);
    }
    await questions.sync(course.id, { questions: { [change.qid]: change.info } }, 'metadata');
  });
}

async function verifyNewQuestion(
  course: Course,
  qid: string,
  changes: ReadonlyMap<string, 'A' | 'D' | 'M'>,
): Promise<Extract<QuestionSyncChange, { kind: 'create' }> | null> {
  if (!isQuestionQidEligibleForSync(qid)) return null;
  const prefix = `questions/${qid}/`;
  let addedInfo = false;
  for (const [file, status] of changes) {
    if (!file.startsWith(prefix)) continue;
    if (status !== 'A') return null;
    if (file === `${prefix}info.json`) addedInfo = true;
    else if (file.endsWith('/info.json')) return null;
  }
  if (!addedInfo) return null;
  const info = await loadQuestionInfo(course, qid);
  const question = info?.data;
  if (
    !question ||
    info.errors.length > 0 ||
    info.warnings.length > 0 ||
    question.sharePublicly ||
    question.shareSourcePublicly ||
    question.sharingSets?.length
  ) {
    return null;
  }
  if (
    await queryScalar(
      sql.question_identity_or_path_exists,
      {
        course_id: course.id,
        uuid: question.uuid,
        qid,
      },
      z.boolean(),
    )
  ) {
    return null;
  }
  const courseInfo = await loadInfoFile({ coursePath: course.path, filePath: 'infoCourse.json' });
  const courseMetadata = CourseJsonSchema.safeParse(courseInfo?.data);
  if (!courseMetadata.success) return null;
  return {
    kind: 'create',
    qid,
    question,
    courseMetadata: courseMetadata.data,
  };
}

export async function syncNewQuestions(
  course: Course,
  changes: Extract<QuestionSyncChange, { kind: 'create' }>[],
) {
  if (changes.length === 0) return;
  await runInTransactionAsync(async () => {
    const questionInfos = Object.fromEntries(
      changes.map((change) => [
        change.qid,
        { uuid: change.question.uuid, data: change.question, errors: [], warnings: [] },
      ]),
    );
    // Insert all identities before resolving copiedFrom relationships between them.
    await questions.sync(course.id, { questions: questionInfos }, 'insert');
    for (const change of changes) {
      await syncQuestionMetadata(course, {
        kind: 'metadata',
        qid: change.qid,
        metadata: change.question,
        catalogs: {
          tagsChanged: change.question.tags.length > 0,
          topicChanged: true,
          courseMetadata: change.courseMetadata,
        },
      });
    }
  });
}

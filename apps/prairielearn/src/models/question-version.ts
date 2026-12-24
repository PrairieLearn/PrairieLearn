import { createHash } from 'node:crypto';
import * as path from 'node:path';

import async from 'async';
import fs from 'fs-extra';
import { z } from 'zod';

import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRows,
  queryScalar,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { resolveCoursePath } from '../lib/course-files.js';
import {
  ChunkSchema,
  type Course,
  QuestionVersionSchema,
  type QuestionVersionSetting,
  QuestionVersionSettingSchema,
} from '../lib/db-types.js';
import { computeStableHash } from '../lib/json.js';
import type { QuestionJson } from '../schemas/infoQuestion.js';
import { type CourseData, loadQuestionInfo } from '../sync/course-db.js';
import { getQuestionVersionSettings } from '../sync/fromDisk/questions.js';
import * as infofile from '../sync/infofile.js';

const sql = loadSqlEquiv(import.meta.url);

// This order is part of the dependency hash stored on existing question versions.
const courseDependencyDirectories = [
  'elements',
  'elementExtensions',
  'clientFilesCourse',
  'serverFilesCourse',
] as const;
export type CourseDependencyDirectory = (typeof courseDependencyDirectories)[number];

interface PendingQuestionVersion {
  // Newly created questions receive their IDs when the surrounding transaction writes metadata.
  question_id: string | null;
  source_hash: string;
  settings: Omit<QuestionVersionSetting, 'question_version_id'>;
}

/** Hash archive contents, including names, executable bits, empty directories, and symlink targets. */
async function hashDirectory(coursePath: string, directory: string): Promise<string> {
  const hash = createHash('sha256');
  const resolvedDirectory = await resolveCoursePath(coursePath, directory).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!resolvedDirectory || !(await fs.pathExists(resolvedDirectory))) return hash.digest('hex');
  const visit = async (relativePath: string) => {
    const filePath = path.join(resolvedDirectory, relativePath);
    // tar follows its cwd, but preserves symlinks inside the archive.
    const stat = relativePath === '' ? await fs.stat(filePath) : await fs.lstat(filePath);
    const type = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : 'file';
    hash.update(
      JSON.stringify([relativePath, type, stat.mode & 0o777, stat.isFile() ? stat.size : null]),
    );
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(filePath)).sort()) {
        if (name.toLowerCase() === '.git') continue;
        await visit(path.join(relativePath, name));
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify(await fs.readlink(filePath)));
    } else if (stat.isFile()) {
      for await (const data of fs.createReadStream(filePath)) hash.update(data);
    }
  };
  await visit('');
  return hash.digest('hex');
}

// Administrative chunk regeneration does not sync identities before loading archives.
async function selectQuestionIdsForChunkRegeneration(courseId: string, courseData: CourseData) {
  const questions = await queryRows(
    sql.select_questions,
    { course_id: courseId },
    z.object({ id: IdSchema, qid: z.string(), uuid: z.string().nullable() }),
  );
  const ids = new Map<string, string>();
  for (const { id, qid, uuid } of questions) {
    if (
      Object.hasOwn(courseData.questions, qid) &&
      uuid === (courseData.questions[qid].uuid?.toLowerCase() ?? null)
    ) {
      ids.set(qid, id);
    }
  }
  return ids;
}

/** Must run under the course directory lock, before uploading any new archives. */
export async function prepareQuestionVersions({
  courseId,
  coursePath,
  courseData,
  questionIds,
  usesChunks,
}: {
  courseId: string;
  coursePath: string;
  courseData: CourseData;
  questionIds?: Record<string, string>;
  usesChunks: boolean;
}) {
  const idsByQid = questionIds
    ? new Map(Object.entries(questionIds))
    : await selectQuestionIdsForChunkRegeneration(courseId, courseData);
  return await prepareVersionsForQuestions({
    courseId,
    coursePath,
    questions: courseData.questions,
    idsByQid,
    usesChunks,
    scoped: false,
  });
}

/** A publication for chunk-only changes, which leave every question version current. */
export function unchangedQuestionVersions(
  courseId: string,
): Awaited<ReturnType<typeof prepareQuestionVersions>> {
  return {
    courseId,
    versions: [],
    supersededIds: [],
    usesChunks: true,
    dependencyHash: computeStableHash([]),
    dependencyHashes: new Map(),
    questionsToArchive: new Set(),
  };
}

export interface QuestionVersionEdit {
  qid: string;
  previousQid?: string;
  /** Validation result when this edit also reprocesses metadata. */
  info?: infofile.InfoFile<QuestionJson>;
}

/** The caller has proved that the published diff changes only these questions. */
export async function prepareEditedQuestionVersions({
  course,
  edits,
  deletedQids = [],
  usesChunks,
}: {
  course: Course;
  edits: QuestionVersionEdit[];
  /** Live questions whose directories this diff removes; their current versions are closed. */
  deletedQids?: string[];
  usesChunks: boolean;
}) {
  const qids = new Set([
    ...edits.flatMap(({ qid, previousQid }) => [qid, previousQid ?? qid]),
    ...deletedQids,
  ]);
  const rows = await queryRows(
    sql.select_edited_questions_and_template_dependents,
    { course_id: course.id, qids: [...qids] },
    z.object({
      id: IdSchema,
      qid: z.string(),
      template_directory: z.string().nullable(),
      sync_errors: z.string().nullable(),
    }),
  );
  // Full sync also versions questions that inherit this question's template files.
  if (rows.some((row) => row.template_directory != null)) return null;
  const byQid = new Map(rows.map((row) => [row.qid, row]));
  const idsByQid = new Map<string, string | null>();
  for (const qid of deletedQids) {
    const existing = byQid.get(qid);
    if (existing) idsByQid.set(qid, existing.id);
  }
  const infos = await async.mapLimit(edits, 10, async (edit: QuestionVersionEdit) => {
    const existing = byQid.get(edit.previousQid ?? edit.qid);
    idsByQid.set(edit.qid, existing?.id ?? null);
    const info =
      edit.info ??
      (existing?.sync_errors
        ? infofile.makeError<QuestionJson>(existing.sync_errors)
        : await loadQuestionInfo(course, edit.qid));
    return [edit.qid, info] as const;
  });
  const questions: CourseData['questions'] = Object.create(null);
  for (const [qid, info] of infos) {
    if (!info || info.data?.template) return null;
    questions[qid] = info;
  }
  const publication = await prepareVersionsForQuestions({
    courseId: course.id,
    coursePath: course.path,
    questions,
    idsByQid,
    usesChunks,
    scoped: true,
  });
  // A changed invalid question can still have a runtime archive, but no current version.
  if (usesChunks) {
    for (const [qid, info] of Object.entries(questions)) {
      if (!info.data || infofile.hasErrors(info)) publication.questionsToArchive.add(qid);
    }
  }
  return publication;
}

async function prepareVersionsForQuestions({
  courseId,
  coursePath,
  questions,
  idsByQid,
  usesChunks,
  scoped,
}: {
  courseId: string;
  coursePath: string;
  questions: CourseData['questions'];
  idsByQid: ReadonlyMap<string, string | null>;
  usesChunks: boolean;
  scoped: boolean;
}) {
  const current = await queryRows(
    sql.select_current_versions,
    {
      course_id: courseId,
      question_ids: scoped ? [...idsByQid.values()].filter((id) => id !== null) : null,
    },
    QuestionVersionSchema.pick({
      id: true,
      question_id: true,
      source_hash: true,
      dependency_hash: true,
      uses_chunks: true,
    }).extend({ complete: z.boolean() }),
  );
  // Changed, invalid, and deleted questions all close their current version.
  // Remove versions from this map as we confirm they can stay open.
  const versionsToClose = new Map(current.map((version) => [version.question_id, version]));

  // A dependency-only publication must advance the pin date even if the question archive is unchanged.
  // A question-only Git diff keeps the course dependency directories from the last publication.
  // New courses with no previous version establish the hash using the full-sync algorithm.
  const priorDependencyHash = scoped ? current[0]?.dependency_hash : undefined;
  const dependencyHashes = new Map(
    priorDependencyHash !== undefined || (scoped && idsByQid.size === 0)
      ? []
      : await Promise.all(
          courseDependencyDirectories.map(
            async (name) =>
              [name, await hashDirectory(coursePath, path.join(coursePath, name))] as const,
          ),
        ),
  );
  const dependencyHash = priorDependencyHash ?? computeStableHash([...dependencyHashes.values()]);
  const fileHashes = new Map(
    await async.mapLimit(
      Object.keys(questions),
      10,
      async (qid: string) =>
        [qid, await hashDirectory(coursePath, path.join(coursePath, 'questions', qid))] as const,
    ),
  );
  const versions: PendingQuestionVersion[] = [];
  const questionsToArchive = new Set<string>();
  for (const [qid, question] of Object.entries(questions)) {
    const questionId = idsByQid.get(qid);
    if (questionId === undefined || !question.data || infofile.hasErrors(question)) continue;
    const settings = getQuestionVersionSettings(qid, question.data);
    const templateHashes = new Map<string, string | undefined>();
    let template = question.data.template;
    while (template && template !== qid && !templateHashes.has(template)) {
      templateHashes.set(template, fileHashes.get(template));
      template = questions[template]?.data?.template;
    }
    const sourceHash = computeStableHash([qid, settings, fileHashes.get(qid), [...templateHashes]]);
    const previous = questionId === null ? undefined : versionsToClose.get(questionId);
    const sourceIsCurrent =
      previous?.source_hash === sourceHash &&
      previous.uses_chunks === usesChunks &&
      previous.complete;
    if (sourceIsCurrent && previous.dependency_hash === dependencyHash) {
      versionsToClose.delete(previous.question_id);
      continue;
    }
    // A new version can keep using its question archive when only course dependencies changed.
    if (usesChunks && !sourceIsCurrent) questionsToArchive.add(qid);
    versions.push({
      question_id: questionId,
      source_hash: sourceHash,
      settings,
    });
  }
  const supersededIds = Array.from(versionsToClose.values(), ({ id }) => id);
  return {
    courseId,
    versions,
    supersededIds,
    usesChunks,
    dependencyHash,
    dependencyHashes,
    questionsToArchive,
  };
}

/** Called inside the publication transaction, with the same timestamp as the chunks (when present). */
export async function writeQuestionVersions({
  publication,
  publishedAt,
  commitHash,
}: {
  publication: Awaited<ReturnType<typeof prepareQuestionVersions>>;
  publishedAt: string;
  commitHash: string | null;
}) {
  await execute(sql.supersede_versions, {
    version_ids: publication.supersededIds,
    published_at: publishedAt,
  });
  await execute(sql.insert_versions, {
    course_id: publication.courseId,
    versions: JSON.stringify(publication.versions),
    published_at: publishedAt,
    commit_hash: commitHash,
    dependency_hash: publication.dependencyHash,
    uses_chunks: publication.usesChunks,
  });
}

/** Serialize publications and preserve database timestamp precision, including rapid repeated syncs. */
export async function beginQuestionVersionPublication(courseId: string) {
  await execute(sql.lock_course, { course_id: courseId });
  return await queryScalar(sql.select_publication_date, { course_id: courseId }, z.string());
}

const QuestionVersionAtDateSchema = z.object({
  question_version: QuestionVersionSchema,
  settings: QuestionVersionSettingSchema.nullable(),
  chunk: ChunkSchema.nullable(),
  version_date: z.string(),
});

class QuestionHistoryUnavailableError extends Error {
  constructor(questionId: string, atDate: string) {
    super(`Question history is unavailable for question ${questionId} at ${atDate}.`);
    this.name = 'QuestionHistoryUnavailableError';
  }
}

/**
 * Returns null outside recorded validity intervals and throws for incomplete history.
 * Pass the database timestamp string for `at_date` to retain microseconds. The returned
 * `version_date` is also a database timestamp string for use in dependency lookups.
 */
export async function selectOptionalQuestionVersionAtDate({
  question_id,
  at_date,
}: {
  question_id: string;
  at_date: string;
}) {
  const result = await queryOptionalRow(
    sql.select_question_version_at_date,
    { question_id, at_date },
    QuestionVersionAtDateSchema,
  );
  if (!result) return null;
  const { question_version, settings, chunk, version_date } = result;
  if (settings === null || (question_version.uses_chunks && chunk === null)) {
    throw new QuestionHistoryUnavailableError(question_id, at_date);
  }
  return { question_version, settings, chunk, version_date };
}

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { mapLimit } from 'async';
import { z } from 'zod';

import { loadSqlEquiv, queryScalar } from '@prairielearn/postgres';

import { type Course, type Question } from '../lib/db-types.js';
import { removeQidsFromAssessment } from '../lib/infoAssessment-edits.js';
import {
  selectAssessmentsReferencingQuestions,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';
import { selectLiveQuestionsByIdsAndCourseId } from '../models/question.js';
import { type AssessmentJsonInput, AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { CourseJsonSchema } from '../schemas/infoCourse.js';
import { QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { prepareLocalAssessmentStructure } from './assessmentEdit.js';
import { loadInfoFile } from './course-db.js';
import { readCourseFileChanges, readJsonObjectAtRevision } from './gitChanges.js';
import {
  hasErroredAssessmentsReferencingQids,
  isQuestionQidEligibleForSync,
} from './questionSyncEligibility.js';
import { areQuestionsPrivate } from './sharing.js';

const sql = loadSqlEquiv(import.meta.url);

export interface QuestionDeletion {
  baseRevision: string;
  questions: Pick<Question, 'id' | 'uuid' | 'qid'>[];
}

interface QuestionDeletionContext {
  course: Course;
  oldHash: string;
  newHash: string;
  deletion: QuestionDeletion;
}

async function getPrivateQuestionDeletionScope(
  { course, oldHash, newHash, deletion }: QuestionDeletionContext,
  { includePreviousQids = false } = {},
) {
  // A deletion can be replayed after fetching, but the first scoped processor
  // only covers the selected deletion and its own assessment rewrites.
  if (deletion.baseRevision !== oldHash || course.sync_errors) return null;
  const questionIds = deletion.questions.map(({ id }) => id);
  if (questionIds.length === 0) return null;
  const questions = await selectLiveQuestionsByIdsAndCourseId({
    course_id: course.id,
    question_ids: questionIds,
  });
  const expectedQuestions = new Map(deletion.questions.map((question) => [question.id, question]));
  if (
    questions.length !== expectedQuestions.size ||
    !(await areQuestionsPrivate(course.id, questions, { includePreviousQids }))
  ) {
    return null;
  }

  const diff = await readCourseFileChanges(course.path, oldHash, newHash);
  if (!diff) return null;

  const roots = new Map<string, string>();
  for (const question of questions) {
    const { qid, uuid } = question;
    const expected = expectedQuestions.get(question.id);
    if (
      !qid ||
      !uuid ||
      question.sync_errors ||
      expected?.qid !== qid ||
      expected.uuid !== uuid ||
      !isQuestionQidEligibleForSync(qid)
    ) {
      return null;
    }
    const root = `questions/${qid}/`;
    const parsed = QuestionJsonSchema.safeParse(
      await readJsonObjectAtRevision(course.path, oldHash, `${root}info.json`),
    );
    if (
      !parsed.success ||
      parsed.data.uuid.toLowerCase() !== uuid ||
      parsed.data.sharePublicly ||
      parsed.data.shareSourcePublicly ||
      parsed.data.sharingSets?.length ||
      diff.trackedPaths.some((file) => file === root.slice(0, -1) || file.startsWith(root))
    ) {
      return null;
    }
    roots.set(root, qid);
  }

  const deletedInfoFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  for (const [file, status] of diff.changes) {
    if (status === 'M' && !diff.changedModes.has(file)) {
      modifiedFiles.add(file);
      continue;
    }
    const root = [...roots.keys()].find((root) => file.startsWith(root));
    if (status !== 'D' || !root) return null;
    if (file === `${root}info.json`) deletedInfoFiles.add(file);
  }
  if (deletedInfoFiles.size !== roots.size) return null;

  const removedQids = new Set(roots.values());
  const candidates = await selectAssessmentsReferencingQuestions({
    course_id: course.id,
    question_ids: questionIds,
  });
  if (candidates.length !== modifiedFiles.size) return null;
  const matchesDeletion = await mapLimit(
    candidates,
    8,
    async (candidate: (typeof candidates)[number]) => {
      const filePath = path.join(
        'courseInstances',
        candidate.course_instance_short_name,
        'assessments',
        candidate.assessment_directory,
        'infoAssessment.json',
      );
      if (!modifiedFiles.has(filePath)) return false;

      const [previous, current] = await Promise.all([
        readJsonObjectAtRevision(course.path, oldHash, filePath),
        loadInfoFile<unknown>({ coursePath: course.path, filePath }),
      ]);
      if (!AssessmentJsonSchema.safeParse(previous).success) return false;
      const expected = removeQidsFromAssessment(previous as AssessmentJsonInput, removedQids);
      return expected.removedCount > 0 && isDeepStrictEqual(expected.assessment, current?.data);
    },
  );
  if (matchesDeletion.includes(false)) return null;
  return { questionIds, removedQids, candidates };
}

export async function questionDeletionPreservesSharing(context: QuestionDeletionContext) {
  const scope = await getPrivateQuestionDeletionScope(context, { includePreviousQids: true });
  return scope !== null;
}

async function deletionLeavesMissingQuestionInfo(coursePath: string, removedQids: Set<string>) {
  const checked = new Set<string>();
  for (const qid of removedQids) {
    for (
      let parent = path.dirname(qid);
      parent !== '.' && !checked.has(parent);
      parent = path.dirname(parent)
    ) {
      checked.add(parent);
      const entries = await readdir(path.join(coursePath, 'questions', parent), {
        withFileTypes: true,
      }).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!entries) continue;

      // Full sync reports a missing info.json only at a leaf. A surviving
      // subdirectory contributes its own question or diagnostic instead.
      if (
        !entries.some(
          (entry) =>
            entry.name === 'info.json' ||
            (entry.isDirectory() && entry.name.toLowerCase() !== '.git'),
        )
      ) {
        return true;
      }
      break;
    }
  }
  return false;
}

export async function planQuestionDeletion({
  sharingEnabled,
  ...context
}: QuestionDeletionContext & { sharingEnabled: boolean }) {
  const scope = await getPrivateQuestionDeletionScope(context);
  if (!scope) return null;
  const { course } = context;
  const { questionIds, removedQids, candidates } = scope;
  if (await deletionLeavesMissingQuestionInfo(course.path, removedQids)) return null;
  const courseInfo = await loadInfoFile<unknown>({
    coursePath: course.path,
    filePath: 'infoCourse.json',
  });
  const parsedCourse = CourseJsonSchema.safeParse(courseInfo?.data);
  if (!parsedCourse.success || courseInfo?.errors.length) return null;
  if (
    await queryScalar(
      sql.would_change_question_catalog,
      {
        course_id: course.id,
        question_ids: questionIds,
        authored_tags: (parsedCourse.data.tags ?? []).map(({ name }) => name),
      },
      z.boolean(),
    )
  ) {
    return null;
  }
  if (await hasErroredAssessmentsReferencingQids(course, removedQids, { requireReadable: true })) {
    return null;
  }
  const assessments = await mapLimit(
    candidates,
    8,
    async (candidate: (typeof candidates)[number]) => {
      const target = await selectOptionalAssessmentInCourse({
        course_id: course.id,
        assessment_id: candidate.assessment_id,
      });
      if (!target) return null;
      return await prepareLocalAssessmentStructure({ course, target, sharingEnabled });
    },
  );
  if (assessments.some((assessment) => assessment == null)) return null;
  return {
    questionIds,
    qids: [...removedQids],
    assessments: assessments.filter((assessment) => assessment != null),
  };
}

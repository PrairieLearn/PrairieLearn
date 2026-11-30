import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { mapLimit } from 'async';
import { omit } from 'es-toolkit';

import { type Course, type Question } from '../lib/db-types.js';
import { collectAssessmentQids } from '../lib/infoAssessment-edits.js';
import {
  selectAssessmentsReferencingQuestions,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';
import { selectOptionalQuestionByQid } from '../models/question.js';
import { selectSharingSetsForQuestion } from '../models/sharing-set.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { prepareAssessmentStructure } from './assessmentEdit.js';
import { loadInfoFile } from './course-db.js';
import { readSingleJsonChange } from './gitJsonChange.js';
import { hasErrors } from './infofile.js';
import { hasErroredAssessmentsReferencingQids } from './questionSyncEligibility.js';

export const questionAssessmentFields = ['gradingMethod', 'preferences'] as const;

export async function isPrivateQuestion(question: Question) {
  if (question.share_publicly || question.share_source_publicly || question.sync_errors) {
    return false;
  }
  const sets = await selectSharingSetsForQuestion({
    course_id: question.course_id,
    question_id: question.id,
  });
  return !sets.some((set) => set.in_set);
}

export async function questionAssessmentEditPreservesSharing({
  course,
  oldHash,
  newHash,
  infoPath,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  infoPath: string;
}) {
  const change = await readSingleJsonChange({
    coursePath: course.path,
    oldHash,
    newHash,
    infoPath,
  });
  if (!change) return false;
  if (
    !isDeepStrictEqual(
      omit(change.before, questionAssessmentFields),
      omit(change.after, questionAssessmentFields),
    )
  ) {
    return false;
  }
  const before = QuestionJsonSchema.safeParse(change.before);
  const after = QuestionJsonSchema.safeParse(change.after);
  if (
    !before.success ||
    !after.success ||
    after.data.sharePublicly ||
    after.data.shareSourcePublicly ||
    after.data.sharingSets?.length
  ) {
    return false;
  }
  const file = path.relative(course.path, infoPath);
  if (!file.startsWith('questions/') || !file.endsWith('/info.json')) return false;
  const qid = file.slice('questions/'.length, -'/info.json'.length);
  const row = await selectOptionalQuestionByQid({ course_id: course.id, qid });
  return row?.uuid === before.data.uuid.toLowerCase() && (await isPrivateQuestion(row));
}

export interface QuestionAssessmentChange {
  questionId: string;
  qid: string;
  gradingMethodChanged: boolean;
  preferencesChanged: boolean;
  preferences: QuestionJson['preferences'];
}

export async function planQuestionAssessmentSync({
  course,
  changes,
  sharingEnabled,
  skipAssessmentIds = new Set<string>(),
}: {
  course: Course;
  changes: QuestionAssessmentChange[];
  sharingEnabled: boolean;
  skipAssessmentIds?: ReadonlySet<string>;
}) {
  if (changes.length === 0) return [];
  const qids = new Set(changes.map(({ qid }) => qid));
  if (await hasErroredAssessmentsReferencingQids(course, qids, { requireReadable: true })) {
    return null;
  }

  const candidates = await selectAssessmentsReferencingQuestions({
    course_id: course.id,
    question_ids: changes.map(({ questionId }) => questionId),
  });
  const gradingQids = new Set(
    changes.filter((change) => change.gradingMethodChanged).map(({ qid }) => qid),
  );
  const preferences = new Map(
    changes
      .filter((change) => change.preferencesChanged)
      .map(({ qid, preferences }) => [qid, preferences]),
  );
  const targets = candidates.filter(({ assessment_id }) => !skipAssessmentIds.has(assessment_id));
  const plans = await mapLimit(targets, 3, async (candidate: (typeof candidates)[number]) => {
    const target = await selectOptionalAssessmentInCourse({
      assessment_id: candidate.assessment_id,
      course_id: course.id,
    });
    if (!target) return null;
    const filePath = path.join(
      'courseInstances',
      candidate.course_instance_short_name,
      'assessments',
      candidate.assessment_directory,
      'infoAssessment.json',
    );
    const info = await loadInfoFile<unknown>({ coursePath: course.path, filePath });
    if (!info?.data || hasErrors(info)) return null;
    const parsed = AssessmentJsonSchema.safeParse(info.data);
    if (!parsed.success || parsed.data.title !== target.assessment.title) return null;
    const referencedQids = [...collectAssessmentQids(parsed.data)];
    if (!referencedQids.some((qid) => qids.has(qid))) return null;

    const prepared = await prepareAssessmentStructure({
      course,
      target,
      filePath,
      data: parsed.data,
      sharingEnabled,
      proposedPreferences: preferences,
    });
    if (!prepared) return null;
    return {
      ...prepared,
      settingsChanged: false,
      // Compatible overrides are already stored on the links. Defaults come from the question.
      syncStructure: referencedQids.some((qid) => gradingQids.has(qid)),
      syncTools: false,
      syncOrder: false,
      setId: null,
      moduleId: null,
    };
  });
  if (plans.some((plan) => plan === null)) return null;
  return plans.flatMap((plan) => (plan?.syncStructure ? [plan] : []));
}

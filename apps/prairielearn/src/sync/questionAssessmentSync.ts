import { mapLimit } from 'async';

import type { Course } from '../lib/db-types.js';
import { selectDependentAssessmentsForSync } from '../models/assessment.js';
import type { QuestionJson } from '../schemas/infoQuestion.js';

import { prepareLocalAssessmentStructure } from './assessmentEdit.js';
import { stringifyWarnings } from './infofile.js';
import { hasErroredAssessmentsReferencingQids } from './questionSyncEligibility.js';

export const questionAssessmentFields = ['gradingMethod', 'preferences'] as const;

export interface QuestionAssessmentChange {
  questionId: string;
  qid: string;
  implicitPointsChanged: boolean;
  preferences: QuestionJson['preferences'];
}

export async function hasPublicAssessmentUsingRecoveredQuestion(
  course: Course,
  questionId: string,
  qid: string,
) {
  const onlySourcePublic = { onlySourcePublic: true };
  const assessments = await selectDependentAssessmentsForSync(
    course.id,
    [questionId],
    onlySourcePublic,
  );
  if (assessments.length > 0) return true;
  // An errored assessment may have neither its current sharing setting nor its links in the database.
  return await hasErroredAssessmentsReferencingQids(course, new Set([qid]), onlySourcePublic);
}

export async function planQuestionAssessmentSync({
  course,
  changes,
  sharingEnabled,
}: {
  course: Course;
  changes: QuestionAssessmentChange[];
  sharingEnabled: boolean;
}) {
  if (changes.length === 0) return [];
  const qids = new Set(changes.map(({ qid }) => qid));
  if (
    await hasErroredAssessmentsReferencingQids(course, qids, {
      requireReadable: 'unlessAlreadyMalformed',
    })
  ) {
    return null;
  }

  const candidates = await selectDependentAssessmentsForSync(
    course.id,
    changes.map(({ questionId }) => questionId),
  );
  const gradingQids = new Set(
    changes.filter((change) => change.implicitPointsChanged).map(({ qid }) => qid),
  );
  const proposedQuestionPreferences = new Map(
    changes.map(({ questionId, preferences }) => [questionId, preferences]),
  );
  const plans = await mapLimit(candidates, 3, async (target: (typeof candidates)[number]) => {
    const prepared = await prepareLocalAssessmentStructure({
      course,
      target,
      sharingEnabled,
      proposedQuestionPreferences,
    });
    if (!prepared) return null;
    const referencedQids = Object.keys(prepared.questionIds);
    if (!referencedQids.some((qid) => qids.has(qid))) return null;
    const syncStructure = referencedQids.some((qid) => gradingQids.has(qid));
    // A preference edit can change validation warnings without changing question links.
    if (
      !syncStructure &&
      stringifyWarnings(prepared.assessment) === (target.assessment.sync_warnings ?? '')
    ) {
      return [];
    }
    return [
      {
        ...prepared,
        settingsChanged: false,
        syncStructure,
        syncTools: false,
        syncOrder: false,
        setId: null,
        moduleId: null,
      },
    ];
  });
  if (plans.some((plan) => plan === null)) return null;
  return plans.flatMap((plan) => plan ?? []);
}

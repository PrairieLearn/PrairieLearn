import path from 'node:path';

import type { Course } from '../lib/db-types.js';
import { selectAssessmentsWithStaleImports } from '../models/assessment-question.js';
import {
  selectAssessmentsWithExternalDependencies,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';
import { type AssessmentJson, AssessmentJsonSchema } from '../schemas/infoAssessment.js';

import { prepareAssessmentStructure } from './assessmentEdit.js';
import { type CourseInstanceData, loadInfoFile } from './course-db.js';
import {
  preValidateAssessmentPreferences,
  validateAssessmentSharedQuestions,
} from './fromDisk/assessments.js';
import * as infofile from './infofile.js';

function collectImportedQuestions(assessment: AssessmentJson, assessmentId: string) {
  let number = 0;
  const imported = [];
  for (const zone of assessment.zones) {
    for (const block of zone.questions) {
      for (const question of block.alternatives ?? [block]) {
        // Full sync numbers every question, including local questions and all alternatives.
        number++;
        if (!question.id?.startsWith('@')) continue;
        imported.push({
          qid: question.id,
          assessment_id: assessmentId,
          number,
          has_split_points:
            (question.autoPoints ?? block.autoPoints) != null ||
            (question.maxAutoPoints ?? block.maxAutoPoints) != null ||
            (question.manualPoints ?? block.manualPoints) != null,
        });
      }
    }
  }
  return imported;
}

/** Requires the course lock. Validation only mutates the infofiles loaded here. */
export async function planExternalAssessmentSync(course: Course, sharingEnabled: boolean) {
  const candidates = await selectAssessmentsWithExternalDependencies(course.id);
  const assessments: CourseInstanceData['assessments'] = {};
  const assessmentsById = new Map<string, { filePath: string; data: AssessmentJson }>();
  const importedQuestions: ReturnType<typeof collectImportedQuestions> = [];
  for (const candidate of candidates) {
    const filePath = path.join(
      'courseInstances',
      candidate.short_name,
      'assessments',
      candidate.tid,
      'infoAssessment.json',
    );
    const loaded = await loadInfoFile<unknown>({ coursePath: course.path, filePath });
    if (!loaded?.data || infofile.hasErrors(loaded)) return null;
    const parsed = AssessmentJsonSchema.safeParse(loaded.data);
    if (!parsed.success) return null;
    const imported = collectImportedQuestions(parsed.data, candidate.id);
    if (imported.length === 0) continue;
    // Full sync must also replace development placeholders with resolved question associations.
    if (candidate.has_sync_errors || candidate.has_import_placeholders) return null;
    importedQuestions.push(...imported);
    assessmentsById.set(candidate.id, { filePath, data: parsed.data });
    assessments[filePath] = infofile.makeInfoFile({ data: parsed.data });
  }
  if (importedQuestions.length === 0) return [];
  const questionIds: Record<string, string> = {};
  const preferences = await validateAssessmentSharedQuestions(course.id, assessments, questionIds);
  if (importedQuestions.some(({ qid }) => !(qid in questionIds))) return null;
  preValidateAssessmentPreferences(assessments, {}, preferences);
  if (Object.values(assessments).some(infofile.hasErrors)) return null;
  const staleIds = await selectAssessmentsWithStaleImports(
    importedQuestions.map(({ qid, ...question }) => ({
      ...question,
      question_id: questionIds[qid],
    })),
  );
  const plans = [];
  for (const assessmentId of staleIds) {
    const candidate = assessmentsById.get(assessmentId);
    const target = await selectOptionalAssessmentInCourse({
      assessment_id: assessmentId,
      course_id: course.id,
    });
    if (!candidate || !target || target.assessment.title !== candidate.data.title) return null;
    const prepared = await prepareAssessmentStructure({
      course,
      target,
      ...candidate,
      sharingEnabled,
      sharedQuestions: { ids: questionIds, preferences },
    });
    if (
      !prepared ||
      new Set(Object.values(prepared.questionIds)).size !== Object.keys(prepared.questionIds).length
    ) {
      return null;
    }
    plans.push({
      ...prepared,
      settingsChanged: false,
      syncStructure: true,
      syncTools: false,
      syncOrder: false,
      setId: null,
      moduleId: null,
    });
  }
  return plans;
}

/** Recheck imports after any chunk uploads, immediately before writing their links. */
export async function externalAssessmentImportsMatch(
  courseId: string,
  plans: NonNullable<Awaited<ReturnType<typeof planExternalAssessmentSync>>>,
) {
  const assessments = Object.fromEntries(
    plans.map(({ assessmentId, assessment }) => [
      assessmentId,
      infofile.makeInfoFile({ data: assessment.data }),
    ]),
  );
  const currentIds: Record<string, string> = {};
  const preferences = await validateAssessmentSharedQuestions(courseId, assessments, currentIds);
  preValidateAssessmentPreferences(assessments, {}, preferences);
  return (
    !Object.values(assessments).some(infofile.hasErrors) &&
    plans.every(({ questionIds }) =>
      Object.entries(questionIds).every(
        ([qid, id]) => !qid.startsWith('@') || currentIds[qid] === id,
      ),
    )
  );
}

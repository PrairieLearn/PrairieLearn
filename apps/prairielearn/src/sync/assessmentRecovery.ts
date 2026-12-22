import path from 'node:path';

import fs from 'fs-extra';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../lib/assessment-modules.shared.js';
import { type Course } from '../lib/db-types.js';
import { collectAssessmentQids } from '../lib/infoAssessment-edits.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import {
  assessmentSetUsedOutside,
  deleteUnusedAssessmentSet,
  selectAssessmentSetsForCourse,
} from '../models/assessment-set.js';
import {
  hasOtherErroredAssessments,
  selectAssessmentPathsWithSyncErrors,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { CourseJsonSchema } from '../schemas/infoCourse.js';
import { type QuestionJson } from '../schemas/infoQuestion.js';

import { prepareLocalAssessmentStructure } from './assessmentEdit.js';
import { loadInfoFile } from './course-db.js';
import { syncAccessControl } from './fromDisk/accessControl.js';
import { syncAssessmentEdit, syncAssessmentOrder } from './fromDisk/assessments.js';
import { hasErrors } from './infofile.js';
import { hasUnchangedAssessmentSyntaxError } from './questionSyncEligibility.js';

export interface AvailableQuestion {
  qid: string;
  preferences: QuestionJson['preferences'];
  oldQid?: string;
}

export async function planAssessmentRecovery({
  course,
  available,
  sharingEnabled,
}: {
  course: Course;
  available: AvailableQuestion[];
  sharingEnabled: boolean;
}) {
  if (available.length === 0) return { assessments: [], unknownSetId: null };
  const added = new Map(available.map(({ qid, preferences }) => [qid, preferences]));
  const removed = new Set(available.flatMap(({ oldQid }) => (oldQid == null ? [] : [oldQid])));
  const candidates = await selectAssessmentPathsWithSyncErrors(course.id);
  const assessments = [];
  for (const candidate of candidates) {
    const filePath = path.join(
      'courseInstances',
      candidate.course_instance_short_name,
      'assessments',
      candidate.assessment_short_name,
      'infoAssessment.json',
    );
    const info = await loadInfoFile<unknown>({ coursePath: course.path, filePath });
    if (hasUnchangedAssessmentSyntaxError(info, candidate.sync_errors)) continue;
    if (!info?.data || hasErrors(info)) return null;
    const parsed = AssessmentJsonSchema.safeParse(info.data);
    if (!parsed.success) return null;
    const qids = [...collectAssessmentQids(parsed.data)];
    const restoredQids = qids.filter((qid) => added.has(qid));
    if (restoredQids.length === 0) continue;

    const target = await selectOptionalAssessmentInCourse({
      assessment_id: candidate.assessment_id,
      course_id: course.id,
    });
    if (
      !target?.assessment.sync_errors ||
      parsed.data.allowAccess != null ||
      (target.assessment.title != null && !target.assessment.modern_access_control) ||
      (await fs.pathExists(path.join(course.path, path.dirname(filePath), 'clientFilesAssessment')))
    ) {
      return null;
    }
    const prepared = await prepareLocalAssessmentStructure({
      course,
      target,
      sharingEnabled,
      recovering: { added, removed },
    });
    if (!prepared) return null;
    const data = parsed.data;
    assessments.push({
      ...prepared,
      setName: data.set,
      moduleName: data.module ?? DEFAULT_ASSESSMENT_MODULE_NAME,
      restoredQids,
    });
  }
  if (assessments.length === 0) return { assessments: [], unknownSetId: null };
  if (course.sync_errors) return null;

  const [sets, modules] = await Promise.all([
    selectAssessmentSetsForCourse(course.id),
    selectAssessmentModulesForCourse(course.id),
  ]);
  if (modules.some((module) => module.implicit && module.name !== DEFAULT_ASSESSMENT_MODULE_NAME)) {
    return null;
  }

  const plans = [];
  for (const assessment of assessments) {
    const set = sets.find(({ name }) => name === assessment.setName);
    const module = modules.find(({ name }) => name === assessment.moduleName);
    if (!set || set.implicit || !module) return null;
    plans.push({ ...assessment, setId: set.id, moduleId: module.id });
  }

  let unknownSetId: string | null = null;
  const ids = plans.map(({ assessmentId }) => assessmentId);
  if (!(await hasOtherErroredAssessments(course.id, ids))) {
    const courseInfo = await loadInfoFile<unknown>({
      coursePath: course.path,
      filePath: 'infoCourse.json',
    });
    if (!courseInfo || hasErrors(courseInfo)) return null;
    const authored = CourseJsonSchema.safeParse(courseInfo.data);
    if (!authored.success) return null;
    const authoredSets = new Set(authored.data.assessmentSets?.map(({ name }) => name));
    const destinationIds = new Set(plans.map(({ setId }) => setId));
    // Full sync can finally remove unused built-in sets after the last error clears.
    const builtInSets = sets.filter(
      ({ id, implicit, name }) => !implicit && !authoredSets.has(name) && !destinationIds.has(id),
    );
    const retained = await Promise.all(
      builtInSets.map(({ id }) => assessmentSetUsedOutside(id, ids)),
    );
    if (retained.some((inUse) => !inUse)) return null;

    const implicitSets = sets.filter(({ implicit }) => implicit);
    if (implicitSets.length > 0) {
      const [unknown] = implicitSets;
      if (
        implicitSets.length !== 1 ||
        unknown.name !== 'Unknown' ||
        unknown.abbreviation !== 'U' ||
        unknown.color !== 'red3' ||
        (await assessmentSetUsedOutside(unknown.id, ids))
      ) {
        return null;
      }
      unknownSetId = unknown.id;
    }
  }

  return { assessments: plans, unknownSetId };
}

/** Resolve newly available IDs after question writes, inside the same transaction. */
export async function applyAssessmentRecovery(
  courseId: string,
  recovery: NonNullable<Awaited<ReturnType<typeof planAssessmentRecovery>>>,
) {
  if (recovery.assessments.length === 0) return;
  const recoveredQids = [
    ...new Set(recovery.assessments.flatMap(({ restoredQids }) => restoredQids)),
  ];
  const restoredQuestions = await selectLiveQuestionsByQids(courseId, recoveredQids);
  if (restoredQuestions.length !== recoveredQids.length) {
    throw new Error('Could not resolve recovered question IDs.');
  }
  const restoredIds = Object.fromEntries(restoredQuestions.map(({ qid, id }) => [qid, id]));
  for (const assessment of recovery.assessments) {
    const questionIds = { ...assessment.questionIds };
    for (const qid of assessment.restoredQids) questionIds[qid] = restoredIds[qid];
    await syncAssessmentEdit({
      ...assessment,
      questionIds,
      courseId,
      settingsChanged: true,
      syncStructure: true,
      syncTools: true,
      syncOrder: false,
      recover: true,
    });
    await syncAccessControl(assessment.courseInstanceId, assessment.displayTimezone, [
      {
        assessmentId: assessment.assessmentId,
        rules: assessment.assessment.data?.accessControl ?? [],
      },
    ]);
  }
  for (const instanceId of new Set(
    recovery.assessments.map(({ courseInstanceId }) => courseInstanceId),
  )) {
    await syncAssessmentOrder(instanceId);
  }
  if (recovery.unknownSetId) await deleteUnusedAssessmentSet(courseId, recovery.unknownSetId);
}

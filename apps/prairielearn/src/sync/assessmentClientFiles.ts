import { type Course } from '../lib/db-types.js';
import { selectOptionalAssessmentByPath } from '../models/assessment.js';

export async function planAssessmentClientFilesSync({
  course,
  courseInstanceName,
  tid,
  trackedPaths,
}: {
  course: Course;
  courseInstanceName: string;
  tid: string;
  trackedPaths: string[];
}) {
  const directory = `courseInstances/${courseInstanceName}/assessments/${tid}`;
  if (!trackedPaths.includes(`${directory}/infoAssessment.json`)) return null;
  const assessment = await selectOptionalAssessmentByPath(course.id, courseInstanceName, tid);
  if (!assessment || assessment.sync_errors) return null;
  return {
    courseInstanceName,
    assessmentName: tid,
    previousAssessmentId: assessment.id,
    remove: !trackedPaths.some((file) => file.startsWith(`${directory}/clientFilesAssessment/`)),
  };
}

import { type Course } from '../lib/db-types.js';
import { selectOptionalAssessmentByPath } from '../models/assessment.js';

export async function planAssessmentClientFilesSync({
  course,
  courseInstanceName,
  assessmentShortName,
  trackedPaths,
}: {
  course: Course;
  courseInstanceName: string;
  assessmentShortName: string;
  trackedPaths: string[];
}) {
  const directory = `courseInstances/${courseInstanceName}/assessments/${assessmentShortName}`;
  if (!trackedPaths.includes(`${directory}/infoAssessment.json`)) return null;
  const assessment = await selectOptionalAssessmentByPath(
    course.id,
    courseInstanceName,
    assessmentShortName,
  );
  if (!assessment || assessment.sync_errors) return null;
  return {
    courseInstanceName,
    assessmentName: assessmentShortName,
    previousAssessmentId: assessment.id,
    remove: !trackedPaths.some((file) => file.startsWith(`${directory}/clientFilesAssessment/`)),
  };
}

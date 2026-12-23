import path from 'node:path';

import { type Course } from '../lib/db-types.js';
import { selectOptionalAssessmentByPath } from '../models/assessment.js';

import { readCourseFileChanges } from './gitChanges.js';

export async function planAssessmentClientFilesSync({
  course,
  oldHash,
  newHash,
  editedPaths,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  editedPaths: Iterable<string>;
}) {
  const files = Array.from(editedPaths, (file) => path.relative(course.path, file));
  const target = /^courseInstances\/(.+?)\/assessments\/(.+?)\/clientFilesAssessment\/.+$/.exec(
    files[0] ?? '',
  );
  if (!target) return null;

  const [, courseInstanceName, assessmentName] = target;
  const directory = `courseInstances/${courseInstanceName}/assessments/${assessmentName}`;
  const isClientFile = (file: string) => file.startsWith(`${directory}/clientFilesAssessment/`);
  if (!files.every(isClientFile)) return null;

  const diff = await readCourseFileChanges(course.path, oldHash, newHash, { editedFiles: files });
  if (!diff || !Array.from(diff.changes.keys()).every(isClientFile)) return null;
  const { trackedPaths } = diff;
  if (!trackedPaths.includes(`${directory}/infoAssessment.json`)) return null;

  const assessment = await selectOptionalAssessmentByPath(
    course.id,
    courseInstanceName,
    assessmentName,
  );
  if (!assessment || assessment.sync_errors) return null;
  return {
    courseInstanceName,
    assessmentName,
    previousAssessmentId: assessment.id,
    remove: !trackedPaths.some(isClientFile),
  };
}

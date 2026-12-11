import path from 'node:path';

import { type Course } from '../lib/db-types.js';
import { selectAssessmentHasInstances } from '../models/assessment-instance.js';
import {
  selectOptionalAssessmentByPath,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';

import { planAssessmentClientFilesSync } from './assessmentClientFiles.js';
import {
  assessmentEditPreservesSharing,
  classifyAssessmentChange,
  planAssessmentEditSync,
} from './assessmentEdit.js';
import {
  planAssessmentLifecycle,
  readPrivateAssessmentLifecycleChange,
} from './assessmentLifecycle.js';
import { type CourseChanges, readJsonAtRevision } from './courseChanges.js';

interface SaveRevisions {
  course: Course;
  oldHash: string;
  newHash: string;
  editedPaths: Iterable<string>;
}

function assessmentPath(file: string) {
  // An asset may itself be named infoAssessment.json.
  const assets = /^courseInstances\/(.+?)\/assessments\/(.+?)\/clientFilesAssessment\/.+$/.exec(
    file,
  );
  if (assets) {
    return {
      kind: 'clientFiles' as const,
      courseInstanceName: assets[1],
      assessmentShortName: assets[2],
      file,
    };
  }
  const metadata = /^courseInstances\/(.+?)\/assessments\/(.+)\/infoAssessment\.json$/.exec(file);
  if (!metadata) return null;
  return {
    kind: 'metadata' as const,
    courseInstanceName: metadata[1],
    assessmentShortName: metadata[2],
    file,
  };
}

async function readAssessmentSave({
  course,
  oldHash,
  newHash,
  editedPaths,
  diff,
}: SaveRevisions & { diff: CourseChanges }) {
  const changes = [];
  for (const [file, status] of diff.changes) {
    const target = assessmentPath(file);
    if (!target) return null;
    if (target.kind === 'metadata' && status === 'M' && diff.changedModes.has(file)) return null;
    changes.push({ ...target, status });
  }

  if (changes.length === 0) {
    // A save may restore an asset to the processed revision after a failed publication.
    for (const file of editedPaths) {
      const target = assessmentPath(path.relative(course.path, file));
      if (target?.kind !== 'clientFiles') return null;
      changes.push({ ...target, status: 'M' as const });
    }
  }
  if (changes.length === 0) return null;

  const trackedPaths = await diff.getTrackedPaths();
  if (!trackedPaths) return null;

  const metadata = changes.filter((change) => change.kind === 'metadata');
  const assets = changes.filter((change) => change.kind === 'clientFiles');
  if (!metadata.length) {
    const { courseInstanceName, assessmentShortName } = assets[0];
    if (
      assets.some(
        (asset) =>
          asset.courseInstanceName !== courseInstanceName ||
          asset.assessmentShortName !== assessmentShortName,
      )
    ) {
      return null;
    }
    const change = await planAssessmentClientFilesSync({
      course,
      courseInstanceName,
      assessmentShortName,
      trackedPaths,
    });
    return change && { kind: 'clientFiles' as const, change };
  }

  if (changes.length === 1 && metadata[0].status === 'M') {
    const target = metadata[0];
    const [before, after] = await Promise.all([
      readJsonAtRevision(course.path, oldHash, target.file),
      readJsonAtRevision(course.path, newHash, target.file),
    ]);
    if (!before || !after) return null;
    const change = classifyAssessmentChange({ before, after });
    return change && { kind: 'edit' as const, target, change };
  }

  const destination = metadata.find((change) => change.status === 'A');
  const source = metadata.find((change) => change.status === 'D');
  if (!destination || metadata.length !== (source ? 2 : 1)) return null;
  if (source && source.courseInstanceName !== destination.courseInstanceName) return null;
  if (
    assets.some(
      (asset) =>
        asset.courseInstanceName !== destination.courseInstanceName ||
        !(
          (asset.status === 'A' && asset.assessmentShortName === destination.assessmentShortName) ||
          (asset.status === 'D' && asset.assessmentShortName === source?.assessmentShortName)
        ),
    )
  ) {
    return null;
  }
  const addedClientFiles = assets.some((asset) => asset.status === 'A');
  if (source && addedClientFiles !== assets.some((asset) => asset.status === 'D')) return null;
  const change = await readPrivateAssessmentLifecycleChange({
    course,
    oldHash,
    newHash,
    courseInstanceName: destination.courseInstanceName,
    assessmentShortName: destination.assessmentShortName,
    previousAssessmentShortName: source?.assessmentShortName,
    trackedPaths,
    addedClientFiles,
  });
  return change && { kind: 'lifecycle' as const, change };
}

export async function assessmentChangesPreserveSharing(
  options: SaveRevisions & { diff: CourseChanges },
) {
  const revision = await readAssessmentSave(options);
  if (!revision) return false;
  return revision.kind !== 'edit' || assessmentEditPreservesSharing(revision.change);
}

export async function getAssessmentSyncPlan(
  options: SaveRevisions & { sharingEnabled: boolean; diff: CourseChanges },
) {
  const revision = await readAssessmentSave(options);
  if (!revision || revision.kind === 'clientFiles') return revision;
  const { course, sharingEnabled } = options;
  if (revision.kind === 'lifecycle') {
    const change = await planAssessmentLifecycle({
      course,
      sharingEnabled,
      change: revision.change,
    });
    return change && { kind: 'lifecycle' as const, change };
  }
  const { file, courseInstanceName, assessmentShortName } = revision.target;
  const byPath = await selectOptionalAssessmentByPath(
    course.id,
    courseInstanceName,
    assessmentShortName,
  );
  if (!byPath) return null;
  const target = await selectOptionalAssessmentInCourse({
    course_id: course.id,
    assessment_id: byPath.id,
  });
  if (!target) return null;
  const change = await planAssessmentEditSync({
    course,
    sharingEnabled,
    target,
    infoPath: path.join(course.path, file),
    change: revision.change,
  });
  return change && { kind: 'edit' as const, change };
}

/** Check the author's edit before publishing it, even if sync will require the full course. */
export async function assertAssessmentTypeChangesAllowed({
  course,
  oldHash,
  newHash,
  editedPaths,
}: SaveRevisions) {
  for (const absoluteFile of editedPaths) {
    const target = assessmentPath(path.relative(course.path, absoluteFile));
    if (target?.kind !== 'metadata') continue;
    const [before, after] = await Promise.all([
      readJsonAtRevision(course.path, oldHash, target.file),
      readJsonAtRevision(course.path, newHash, target.file),
    ]);
    if (
      !(before?.type === 'Exam' || before?.type === 'Homework') ||
      !(after?.type === 'Exam' || after?.type === 'Homework') ||
      before.type === after.type
    ) {
      continue;
    }
    const assessment = await selectOptionalAssessmentByPath(
      course.id,
      target.courseInstanceName,
      target.assessmentShortName,
    );
    if (assessment && (await selectAssessmentHasInstances(assessment.id))) {
      throw new Error(
        'The assessment type cannot be changed because student instances already exist for this assessment.',
      );
    }
  }
}

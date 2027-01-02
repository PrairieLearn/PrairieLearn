import path from 'node:path';

import { execa } from 'execa';

import { resolveCourseInstanceFile } from '../lib/course-instance-file.js';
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

function assessmentPath(file: string, hasFile: (path: string) => boolean) {
  const target = resolveCourseInstanceFile(file, {
    hasCourseInstance: (name) => hasFile(`courseInstances/${name}/infoCourseInstance.json`),
    hasAssessment: (name, assessmentShortName) =>
      hasFile(`courseInstances/${name}/assessments/${assessmentShortName}/infoAssessment.json`),
  });
  return target?.kind === 'clientFilesCourseInstance' ? null : target;
}

async function readAssessmentSave({
  course,
  oldHash,
  newHash,
  editedPaths,
  diff,
}: SaveRevisions & { diff: CourseChanges }) {
  const paths = diff.changes.size
    ? diff.changes
    : new Map([...editedPaths].map((file) => [path.relative(course.path, file), 'M' as const]));
  if (!paths.size || [...paths.keys()].some((file) => !file.startsWith('courseInstances/'))) {
    return null;
  }
  const trackedPaths = await diff.getTrackedPaths();
  if (!trackedPaths) return null;
  const tracked = new Set(trackedPaths);
  const hasCurrentFile = (file: string) => tracked.has(file);
  // Renames are reported as additions and deletions. Resolve each side against its own roots.
  const hadFile = (file: string) => {
    const status = diff.changes.get(file);
    return status === 'D' || (status !== 'A' && tracked.has(file));
  };
  const changes = [];
  for (const [file, status] of paths) {
    const target = assessmentPath(file, status === 'D' ? hadFile : hasCurrentFile);
    if (!target) return null;
    // An empty diff can recover a client file that was restored after an upload failure.
    if (!diff.changes.size && target.kind !== 'clientFiles') return null;
    if (target.kind === 'metadata' && status === 'M' && diff.changedModes.has(file)) return null;
    changes.push({ ...target, status });
  }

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

export function isAssessmentTypeChange(before: unknown, after: unknown) {
  return (
    (before === 'Exam' || before === 'Homework') &&
    (after === 'Exam' || after === 'Homework') &&
    before !== after
  );
}

export async function assertAssessmentTypeCanChange(assessmentId: string) {
  if (await selectAssessmentHasInstances(assessmentId)) {
    throw new Error(
      'The assessment type cannot be changed because student instances already exist for this assessment.',
    );
  }
}

/** Check the author's edit before publishing it, even if sync will require the full course. */
export async function assertAssessmentTypeChangesAllowed({
  course,
  oldHash,
  newHash,
  editedPaths,
}: SaveRevisions) {
  for (const absoluteFile of editedPaths) {
    const file = path.relative(course.path, absoluteFile);
    if (!file.startsWith('courseInstances/') || path.basename(file) !== 'infoAssessment.json') {
      continue;
    }
    const [before, after] = await Promise.all([
      readJsonAtRevision(course.path, oldHash, file),
      readJsonAtRevision(course.path, newHash, file),
    ]);
    if (!isAssessmentTypeChange(before?.type, after?.type)) continue;
    // Only inspect this file's ancestors, even when an unrelated symlink rules out partial sync.
    const markers = [];
    for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) {
      markers.push(`${dir}/infoCourseInstance.json`, `${dir}/infoAssessment.json`);
    }
    const { stdout } = await execa(
      'git',
      ['--literal-pathspecs', 'ls-files', '-z', '--', ...markers],
      {
        cwd: course.path,
      },
    );
    const tracked = new Set(stdout.split('\0'));
    const target = assessmentPath(file, (marker) => tracked.has(marker));
    if (target?.kind !== 'metadata') continue;
    const assessment = await selectOptionalAssessmentByPath(
      course.id,
      target.courseInstanceName,
      target.assessmentShortName,
    );
    if (assessment) await assertAssessmentTypeCanChange(assessment.id);
  }
}

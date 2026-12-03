import path from 'node:path';

import { execa } from 'execa';

import { type Course } from '../lib/db-types.js';
import { selectOptionalAssessmentByPath } from '../models/assessment.js';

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

  const options = { cwd: course.path, reject: false } as const;
  const [diff, tracked] = await Promise.all([
    execa(
      'git',
      [
        'diff',
        '--relative',
        '--no-renames',
        '--ignore-submodules=none',
        '--raw',
        '-z',
        oldHash,
        newHash,
        '--',
        '.',
      ],
      options,
    ),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], options),
  ]);
  if (diff.exitCode !== 0 || tracked.exitCode !== 0) return null;

  // Include pending changes since the processed revision, not just this save.
  const entries = diff.stdout.split('\0');
  const regularOrAbsent = /^(100644|100755|000000)$/;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const [before, after] = entries[index].slice(1).split(' ');
    if (
      !regularOrAbsent.test(before) ||
      !regularOrAbsent.test(after) ||
      !isClientFile(entries[index + 1])
    ) {
      return null;
    }
  }
  const indexed = tracked.stdout.split('\0');
  if (indexed.some((entry) => /^(120000|160000) /.test(entry))) return null;
  const trackedPaths = indexed.map((entry) => entry.slice(entry.indexOf('\t') + 1));
  if (!trackedPaths.includes(`${directory}/infoAssessment.json`)) return null;

  const assessment = await selectOptionalAssessmentByPath(
    course.id,
    courseInstanceName,
    assessmentName,
  );
  if (!assessment) return null;
  return {
    courseInstanceName,
    assessmentName,
    previousAssessmentId: assessment.id,
    remove: !trackedPaths.some(isClientFile),
  };
}

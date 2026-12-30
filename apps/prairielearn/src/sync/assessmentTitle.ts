import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';

import { type Course } from '../lib/db-types.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { selectOptionalAssessmentInCourse } from '../models/assessment.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';

export interface AssessmentTitleEdit {
  assessmentId: string;
  infoPath: string;
}

const JsonObjectSchema = z.record(z.string(), z.unknown());

/** Checks the authored change, including commits pending since the last sync. */
export async function readAssessmentTitleChange({
  coursePath,
  oldHash,
  newHash,
  infoPath,
}: {
  coursePath: string;
  oldHash: string;
  newHash: string;
  infoPath: string;
}) {
  if (!contains(coursePath, infoPath)) return null;
  const file = path.relative(coursePath, infoPath);
  const options = { cwd: coursePath, reject: false } as const;
  const diff = await execa(
    'git',
    ['diff', '--relative', '--no-renames', '--raw', '-z', oldHash, newHash, '--', '.'],
    options,
  );
  if (diff.exitCode !== 0) return null;
  const [header, changedFile, ...rest] = diff.stdout.split('\0');
  if (
    changedFile !== file ||
    rest.length !== 1 ||
    !/^:(100644|100755) \1 [0-9a-f]+ [0-9a-f]+ M$/.test(header)
  ) {
    return null;
  }

  const [previous, current, trackedFiles] = await Promise.all([
    execa('git', ['show', `${oldHash}:./${file}`], options),
    execa('git', ['show', `${newHash}:./${file}`], options),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], options),
  ]);
  // Another course file can point to this assessment's metadata.
  if (
    previous.exitCode !== 0 ||
    current.exitCode !== 0 ||
    trackedFiles.exitCode !== 0 ||
    trackedFiles.stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }

  try {
    const before = JsonObjectSchema.safeParse(JSON.parse(previous.stdout));
    const after = JsonObjectSchema.safeParse(JSON.parse(current.stdout));
    if (!before.success || !after.success) return null;
    if (
      typeof before.data.title !== 'string' ||
      typeof after.data.title !== 'string' ||
      before.data.title === after.data.title ||
      !isDeepStrictEqual({ ...before.data, title: after.data.title }, after.data)
    ) {
      return null;
    }
    return { before: before.data.title, after: after.data };
  } catch {
    return null;
  }
}

/** Requires a confirmed checkout and an assessment settings edit under the course lock. */
export async function planAssessmentTitleSync({
  course,
  oldHash,
  newHash,
  edit,
  editedPaths,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  edit: AssessmentTitleEdit;
  editedPaths: string[];
}) {
  if (editedPaths.length !== 1 || editedPaths[0] !== edit.infoPath) return null;
  const change = await readAssessmentTitleChange({
    coursePath: course.path,
    oldHash,
    newHash,
    infoPath: edit.infoPath,
  });
  if (!change) return null;
  const parsed = AssessmentJsonSchema.safeParse(change.after);
  if (!parsed.success) return null;

  const target = await selectOptionalAssessmentInCourse({
    assessment_id: edit.assessmentId,
    course_id: course.id,
  });
  if (
    !target?.assessment.uuid ||
    !target.assessment.short_name ||
    !target.course_instance.short_name ||
    target.assessment.sync_errors ||
    target.assessment.uuid !== parsed.data.uuid.toLowerCase() ||
    target.assessment.type !== parsed.data.type ||
    target.assessment.title !== change.before ||
    getAssessmentInfoJsonPath({ course, ...target }) !== edit.infoPath
  ) {
    return null;
  }

  // These dependencies can require revalidation even with unchanged assessment settings.
  if (
    parsed.data.shareSourcePublicly ||
    parsed.data.allowAccess?.some((rule) => rule.examUuid) ||
    parsed.data.accessControl?.some((rule) => rule.integrations?.prairieTest) ||
    parsed.data.zones.some((zone) =>
      zone.questions.some((block) =>
        (block.alternatives ?? [block]).some((question) => question.id?.startsWith('@')),
      ),
    )
  ) {
    return null;
  }
  return { assessmentId: target.assessment.id, title: parsed.data.title };
}

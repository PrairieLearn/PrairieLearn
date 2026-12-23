import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';

import { contains } from '@prairielearn/path-utils';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../lib/assessment-modules.shared.js';
import { deletionLeavesMissingInfoFile } from '../lib/course-files.js';
import type { Course } from '../lib/db-types.js';
import { collectAssessmentQids } from '../lib/infoAssessment-edits.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import {
  hasErroredAncestorAssessment,
  selectOptionalAssessmentByShortName,
} from '../models/assessment.js';
import { selectOptionalCourseInstanceById } from '../models/course-instances.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { infoAssessment } from '../schemas/jsonSchemas.js';

import { loadInfoFile, validateAssessmentForStructureSync } from './course-db.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
import { preValidateAssessmentPreferences } from './fromDisk/assessments.js';
import { hasErrors } from './infofile.js';

export type AssessmentLifecycle = {
  courseInstanceId: string;
  assessmentShortName: string;
  uuid: string;
} & (
  | { kind: 'create' | 'copy'; previous?: never }
  | { kind: 'rename'; previous: { id: string; assessmentShortName: string } }
);

export async function readPrivateAssessmentLifecycleChange({
  course,
  oldHash,
  newHash,
  edit,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  edit: AssessmentLifecycle;
}) {
  if (course.sync_errors) return null;
  const instance = await selectOptionalCourseInstanceById(edit.courseInstanceId);
  if (
    !instance?.short_name ||
    instance.course_id !== course.id ||
    instance.deleted_at ||
    instance.sync_errors ||
    instance.share_source_publicly
  ) {
    return null;
  }
  const root = path.join('courseInstances', instance.short_name, 'assessments');
  const directory = path.join(root, edit.assessmentShortName);
  const absoluteDirectory = path.join(course.path, directory);
  if (!contains(path.join(course.path, root), absoluteDirectory, false)) return null;
  const file = path.join(directory, 'infoAssessment.json');
  const clientFiles = path.join(directory, 'clientFilesAssessment');
  const previousDirectory = edit.previous && path.join(root, edit.previous.assessmentShortName);
  const previousFile = previousDirectory && path.join(previousDirectory, 'infoAssessment.json');
  const previousClientFiles =
    previousDirectory && path.join(previousDirectory, 'clientFilesAssessment');
  const gitOptions = { cwd: course.path, reject: false } as const;
  const [diff, tracked] = await Promise.all([
    execa(
      'git',
      ['diff', '--relative', '--no-renames', '--raw', '-z', oldHash, newHash, '--', '.'],
      gitOptions,
    ),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions),
  ]);
  if (diff.exitCode !== 0 || tracked.exitCode !== 0) return null;
  const entries = diff.stdout.split('\0');
  let addedMetadata = false;
  let deletedMetadata = false;
  let addedClientFiles = false;
  let deletedClientFiles = false;
  for (let i = 0; i < entries.length - 1; i += 2) {
    const [mode, changedFile] = entries.slice(i, i + 2);
    if (/^:000000 100(?:644|755) [0-9a-f]+ [0-9a-f]+ A$/.test(mode)) {
      if (changedFile === file) {
        addedMetadata = true;
        continue;
      }
      if (edit.kind !== 'create' && changedFile.startsWith(clientFiles + path.sep)) {
        addedClientFiles = true;
        continue;
      }
    } else if (/^:100(?:644|755) 000000 [0-9a-f]+ [0-9a-f]+ D$/.test(mode)) {
      if (changedFile === previousFile) {
        deletedMetadata = true;
        continue;
      }
      if (previousClientFiles && changedFile.startsWith(previousClientFiles + path.sep)) {
        deletedClientFiles = true;
        continue;
      }
    }
    return null;
  }
  if (!addedMetadata || (previousFile && !deletedMetadata)) return null;
  if (previousClientFiles) {
    if (addedClientFiles !== deletedClientFiles) return null;
    if (addedClientFiles) {
      // A Git tree identifies the relative paths, modes, and contents of all client files.
      const trees = await execa(
        'git',
        ['rev-parse', `${oldHash}:./${previousClientFiles}`, `${newHash}:./${clientFiles}`],
        gitOptions,
      );
      const [before, after] = trees.stdout.split('\n');
      if (trees.exitCode !== 0 || !before || before !== after) return null;
    }
  }
  for (const entry of tracked.stdout.split('\0')) {
    // Symlinks and submodules can expose assessments outside the paths listed by Git.
    if (/^(120000|160000) /.test(entry)) return null;
    const trackedFile = entry.slice(entry.indexOf('\t') + 1);
    // Assessment discovery stops at the assessment root, so client files are assets.
    if (
      !trackedFile.startsWith(root + path.sep) ||
      !trackedFile.endsWith('/infoAssessment.json') ||
      trackedFile === file ||
      trackedFile.startsWith(clientFiles + path.sep)
    ) {
      continue;
    }
    const trackedDir = path.join(course.path, path.dirname(trackedFile));
    if (contains(absoluteDirectory, trackedDir) || contains(trackedDir, absoluteDirectory)) {
      return null;
    }
  }
  if (
    await selectOptionalAssessmentByShortName({
      course_instance_id: instance.id,
      short_name: edit.assessmentShortName,
    })
  ) {
    return null;
  }
  const loaded = await loadInfoFile({
    coursePath: course.path,
    filePath: file,
    schema: infoAssessment,
  });
  if (!loaded?.data || hasErrors(loaded)) return null;
  const parsed = AssessmentJsonSchema.safeParse(loaded.data);
  if (
    !parsed.success ||
    parsed.data.uuid.toLowerCase() !== edit.uuid ||
    parsed.data.shareSourcePublicly ||
    parsed.data.groups ||
    parsed.data.groupWork ||
    parsed.data.allowAccess?.some((rule) => rule.examUuid) ||
    parsed.data.accessControl?.some((rule) => rule.integrations?.prairieTest)
  ) {
    return null;
  }
  if (edit.previous && previousFile) {
    const [before, previous] = await Promise.all([
      execa('git', ['show', `${oldHash}:./${previousFile}`], gitOptions),
      selectOptionalAssessmentByShortName({
        course_instance_id: instance.id,
        short_name: edit.previous.assessmentShortName,
      }),
    ]);
    if (
      before.exitCode !== 0 ||
      previous?.id !== edit.previous.id ||
      previous.uuid !== edit.uuid ||
      previous.sync_errors ||
      previous.share_source_publicly ||
      previous.group_work
    ) {
      return null;
    }
    try {
      if (!isDeepStrictEqual(JSON.parse(before.stdout), loaded.data)) return null;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  }
  const qids = [...collectAssessmentQids(parsed.data)];
  if (qids.some((qid) => qid.startsWith('@'))) return null;
  return {
    instance,
    shortName: instance.short_name,
    rawAssessment: loaded.data,
    data: parsed.data,
    qids,
    addedClientFiles,
  };
}

export async function planAssessmentLifecycle({
  sharingEnabled,
  ...options
}: Parameters<typeof readPrivateAssessmentLifecycleChange>[0] & { sharingEnabled: boolean }) {
  const change = await readPrivateAssessmentLifecycleChange(options);
  if (!change) return null;
  const { instance, shortName, rawAssessment, data, qids, addedClientFiles } = change;
  const { course, edit } = options;
  // Adding a nested assessment can turn a previously errored leaf into a container.
  if (
    edit.assessmentShortName.includes(path.sep) &&
    (await hasErroredAncestorAssessment(instance.id, edit.assessmentShortName))
  ) {
    return null;
  }
  if (
    edit.previous &&
    (await deletionLeavesMissingInfoFile(
      path.join(course.path, 'courseInstances', shortName, 'assessments'),
      [edit.previous.assessmentShortName],
      'infoAssessment.json',
    ))
  ) {
    return null;
  }
  const [questions, sets, modules] = await Promise.all([
    selectLiveQuestionsByQids(course.id, qids),
    selectAssessmentSetsForCourse(course.id),
    selectAssessmentModulesForCourse(course.id),
  ]);
  const existingQids = new Set(questions.map(({ qid }) => qid));
  if (
    existingQids.size !== questions.length ||
    questions.some((question) => !question.uuid || question.sync_errors)
  ) {
    return null;
  }
  const set = sets.find(({ name, implicit }) => name === data.set && !implicit);
  const module = modules.find(
    ({ name, implicit }) =>
      name === (data.module ?? DEFAULT_ASSESSMENT_MODULE_NAME) &&
      (!implicit || name === DEFAULT_ASSESSMENT_MODULE_NAME),
  );
  if (!set || !module) return null;
  const assessment = await validateAssessmentForStructureSync({
    coursePath: course.path,
    rawAssessment,
    assessment: data,
    ciid: shortName,
    sharingEnabled,
    existingQids,
  });
  if (!assessment?.data || hasErrors(assessment)) return null;
  const assessments = { [edit.assessmentShortName]: assessment };
  preValidateAssessmentPreferences(
    assessments,
    Object.fromEntries(
      questions.map((question) => [
        question.qid,
        { data: { preferences: question.preferences_schema ?? undefined } },
      ]),
    ),
    {},
  );
  await validateAccessControl(instance.id, assessments);
  if (hasErrors(assessment)) return null;
  return {
    instance,
    assessments,
    questionIds: Object.fromEntries(questions.map(({ id, qid }) => [qid, id])),
    warnings: assessment.warnings,
    accessRules: assessment.data.accessControl ?? [],
    clientFiles: addedClientFiles
      ? {
          courseInstanceName: shortName,
          assessmentName: edit.assessmentShortName,
          previousAssessmentId: edit.previous?.id,
        }
      : null,
  };
}

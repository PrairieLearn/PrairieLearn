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
  assessmentIdentityConflictsForSync,
  hasErroredAncestorAssessment,
  selectOptionalAssessmentByShortName,
} from '../models/assessment.js';
import { selectOptionalCourseInstanceByShortName } from '../models/course-instances.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { infoAssessment } from '../schemas/jsonSchemas.js';

import { loadInfoFile, validateAssessmentForStructureSync } from './course-db.js';
import { readJsonAtRevision } from './courseChanges.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
import { planDefaultModuleChange } from './fromDisk/assessmentModules.js';
import { preValidateAssessmentPreferences } from './fromDisk/assessments.js';
import { hasErrors } from './infofile.js';

export async function readPrivateAssessmentLifecycleChange({
  course,
  oldHash,
  newHash,
  courseInstanceName,
  assessmentShortName,
  previousAssessmentShortName,
  trackedPaths,
  addedClientFiles,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  courseInstanceName: string;
  assessmentShortName: string;
  previousAssessmentShortName?: string;
  trackedPaths: string[];
  addedClientFiles: boolean;
}) {
  if (course.sync_errors) return null;
  const instance = await selectOptionalCourseInstanceByShortName({
    course,
    shortName: courseInstanceName,
  });
  if (!instance?.short_name || instance.sync_errors || instance.share_source_publicly) {
    return null;
  }
  const root = path.join('courseInstances', instance.short_name, 'assessments');
  const directory = path.join(root, assessmentShortName);
  const absoluteDirectory = path.join(course.path, directory);
  if (!contains(path.join(course.path, root), absoluteDirectory, false)) return null;
  const file = path.join(directory, 'infoAssessment.json');
  const clientFiles = path.join(directory, 'clientFilesAssessment');
  const previousDirectory =
    previousAssessmentShortName && path.join(root, previousAssessmentShortName);
  const previousFile = previousDirectory && path.join(previousDirectory, 'infoAssessment.json');
  const previousClientFiles =
    previousDirectory && path.join(previousDirectory, 'clientFilesAssessment');
  const gitOptions = { cwd: course.path, reject: false } as const;
  const previousDestination = await execa(
    'git',
    ['ls-tree', '-z', oldHash, '--', `:(literal)${directory}`],
    gitOptions,
  );
  if (previousDestination.exitCode !== 0 || previousDestination.stdout) return null;
  if (previousDirectory && trackedPaths.some((file) => file.startsWith(previousDirectory + '/'))) {
    return null;
  }
  if (previousClientFiles && addedClientFiles) {
    // A Git tree identifies the relative paths, modes, and contents of all client files.
    const trees = await execa(
      'git',
      ['rev-parse', `${oldHash}:./${previousClientFiles}`, `${newHash}:./${clientFiles}`],
      gitOptions,
    );
    const [before, after] = trees.stdout.split('\n');
    if (trees.exitCode !== 0 || !before || before !== after) return null;
  }
  for (const trackedFile of trackedPaths) {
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
  const loaded = await loadInfoFile({
    coursePath: course.path,
    filePath: file,
    schema: infoAssessment,
  });
  if (!loaded?.data || hasErrors(loaded)) return null;
  const parsed = AssessmentJsonSchema.safeParse(loaded.data);
  if (
    !parsed.success ||
    parsed.data.shareSourcePublicly ||
    parsed.data.groups ||
    parsed.data.groupWork ||
    parsed.data.allowAccess?.some((rule) => rule.examUuid) ||
    parsed.data.accessControl?.some((rule) => rule.integrations?.prairieTest)
  ) {
    return null;
  }
  let previousAssessmentId: string | undefined;
  if (previousAssessmentShortName && previousFile) {
    const [before, previous] = await Promise.all([
      readJsonAtRevision(course.path, oldHash, previousFile),
      selectOptionalAssessmentByShortName({
        course_instance_id: instance.id,
        short_name: previousAssessmentShortName,
      }),
    ]);
    if (
      !before ||
      !isDeepStrictEqual(before, loaded.data) ||
      !previous ||
      previous.uuid !== parsed.data.uuid.toLowerCase() ||
      previous.sync_errors ||
      previous.share_source_publicly ||
      previous.group_work
    ) {
      return null;
    }
    previousAssessmentId = previous.id;
  }
  if (
    await assessmentIdentityConflictsForSync({
      courseInstanceId: instance.id,
      assessmentShortName,
      uuid: parsed.data.uuid,
      previousAssessmentId,
    })
  ) {
    return null;
  }
  const qids = [...collectAssessmentQids(parsed.data)];
  if (qids.some((qid) => qid.startsWith('@'))) return null;
  return {
    instance,
    assessmentShortName,
    previousAssessmentShortName,
    previousAssessmentId,
    shortName: instance.short_name,
    rawAssessment: loaded.data,
    data: parsed.data,
    qids,
    addedClientFiles,
  };
}

export async function planAssessmentLifecycle({
  course,
  change,
  sharingEnabled,
}: {
  course: Course;
  change: NonNullable<Awaited<ReturnType<typeof readPrivateAssessmentLifecycleChange>>>;
  sharingEnabled: boolean;
}) {
  const {
    instance,
    assessmentShortName,
    previousAssessmentShortName,
    previousAssessmentId,
    shortName,
    rawAssessment,
    data,
    qids,
    addedClientFiles,
  } = change;
  // Adding a nested assessment can turn a previously errored leaf into a container.
  if (
    assessmentShortName.includes(path.sep) &&
    (await hasErroredAncestorAssessment(instance.id, assessmentShortName))
  ) {
    return null;
  }
  if (
    previousAssessmentShortName &&
    (await deletionLeavesMissingInfoFile(
      path.join(course.path, 'courseInstances', shortName, 'assessments'),
      [previousAssessmentShortName],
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
  const assessments = { [assessmentShortName]: assessment };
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

  const moduleChanges =
    !previousAssessmentId && module.implicit && data.module === DEFAULT_ASSESSMENT_MODULE_NAME
      ? await planDefaultModuleChange({ course, moduleName: data.module, existingModules: modules })
      : undefined;
  if (moduleChanges === null) return null;
  return {
    assessment,
    moduleChanges,
    assessmentShortName,
    assessmentId: previousAssessmentId,
    courseInstanceId: instance.id,
    displayTimezone: instance.display_timezone,
    questionIds: Object.fromEntries(questions.map(({ id, qid }) => [qid, id])),
    clientFiles: addedClientFiles
      ? {
          courseInstanceName: shortName,
          assessmentName: assessmentShortName,
          previousAssessmentId,
        }
      : null,
  };
}

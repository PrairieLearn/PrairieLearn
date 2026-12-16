import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { omit } from 'es-toolkit';

import { contains } from '@prairielearn/path-utils';

import { type Course } from '../lib/db-types.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { collectAssessmentQids } from '../lib/infoAssessment-edits.js';
import { selectOptionalAssessmentInCourse } from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { type AssessmentJson, AssessmentJsonSchema } from '../schemas/infoAssessment.js';

import { loadAssessmentForStructureSync } from './course-db.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
import { preValidateAssessmentPreferences } from './fromDisk/assessments.js';
import { readCourseFileChanges, readJsonObjectAtRevision } from './gitChanges.js';
import * as infofile from './infofile.js';

export interface AssessmentEdit {
  assessmentId: string;
  infoPath: string;
}

/** Checks the authored change, including commits pending since the last sync. */
async function readAssessmentChange({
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
  const changes = await readCourseFileChanges(coursePath, oldHash, newHash, {
    unchangedModeBasename: path.basename(infoPath),
  });
  // Editing an existing assessment may modify only its metadata file.
  // Adding or deleting it requires discovering the assessments in the course again.
  if (changes?.size !== 1 || changes.get(file) !== 'M') return null;

  const [before, after] = await Promise.all([
    readJsonObjectAtRevision(coursePath, oldHash, file),
    readJsonObjectAtRevision(coursePath, newHash, file),
  ]);
  if (
    !before ||
    !after ||
    typeof before.title !== 'string' ||
    typeof after.title !== 'string' ||
    !isDeepStrictEqual(omit(before, ['title', 'zones']), omit(after, ['title', 'zones']))
  ) {
    return null;
  }
  if (!isDeepStrictEqual(before.zones, after.zones)) {
    return { kind: 'zones' as const, before, after };
  }
  if (before.title !== after.title) {
    return { kind: 'title' as const, before, after };
  }
  return null;
}

function hasExternalDependencies(assessment: AssessmentJson, qids: ReadonlySet<string>) {
  return (
    assessment.shareSourcePublicly ||
    assessment.allowAccess?.some((rule) => rule.examUuid) ||
    assessment.accessControl?.some((rule) => rule.integrations?.prairieTest) ||
    [...qids].some((qid) => qid.startsWith('@'))
  );
}

export async function assessmentEditPreservesSharing(
  options: Parameters<typeof readAssessmentChange>[0],
) {
  const change = await readAssessmentChange(options);
  if (!change) return false;
  if (change.kind === 'title') return true;

  // Restrict the pre-push shortcut to private assessments with local questions.
  return [change.before, change.after].every((json) => {
    const parsed = AssessmentJsonSchema.safeParse(json);
    return (
      parsed.success &&
      !parsed.data.shareSourcePublicly &&
      ![...collectAssessmentQids(parsed.data)].some((qid) => qid.startsWith('@'))
    );
  });
}

/** Requires a confirmed checkout and an assessment edit under the course lock. */
export async function planAssessmentEditSync({
  course,
  oldHash,
  newHash,
  edit,
  editedPaths,
  sharingEnabled,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  edit: AssessmentEdit;
  editedPaths: string[];
  sharingEnabled: boolean;
}) {
  if (editedPaths.length !== 1 || editedPaths[0] !== edit.infoPath) return null;
  const change = await readAssessmentChange({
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
    target.assessment.title !== change.before.title ||
    getAssessmentInfoJsonPath({ course, ...target }) !== edit.infoPath
  ) {
    return null;
  }

  const qids = collectAssessmentQids(parsed.data);
  if (hasExternalDependencies(parsed.data, qids)) return null;
  if (change.kind === 'title') {
    return { kind: 'title' as const, assessmentId: target.assessment.id, title: parsed.data.title };
  }

  const previous = AssessmentJsonSchema.safeParse(change.before);
  if (
    !previous.success ||
    hasExternalDependencies(previous.data, collectAssessmentQids(previous.data)) ||
    target.assessment.share_source_publicly ||
    target.course_instance.share_source_publicly ||
    target.course_instance.sync_errors ||
    target.assessment.group_work ||
    parsed.data.groups ||
    parsed.data.groupWork
  ) {
    return null;
  }

  const questions = await selectLiveQuestionsByQids(course.id, [...qids]);
  const existingQids = new Set(questions.map((question) => question.qid));
  if (
    existingQids.size !== questions.length ||
    questions.some((question) => !question.uuid || question.sync_errors)
  ) {
    return null;
  }

  const assessment = await loadAssessmentForStructureSync({
    coursePath: course.path,
    filePath: path.relative(course.path, edit.infoPath),
    ciid: target.course_instance.short_name,
    sharingEnabled,
    existingQids,
  });
  if (!assessment?.data || infofile.hasErrors(assessment)) return null;

  const assessmentShortName = target.assessment.short_name;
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
  await validateAccessControl(target.course_instance.id, assessments);
  if (infofile.hasErrors(assessment)) return null;

  return {
    kind: 'zones' as const,
    assessmentId: target.assessment.id,
    assessmentShortName,
    assessment,
    questionIds: Object.fromEntries(questions.map((question) => [question.qid, question.id])),
    displayTimezone: target.course_instance.display_timezone,
  };
}

import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../lib/assessment-modules.shared.js';
import { type Course } from '../lib/db-types.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { selectAssessmentHasInstances } from '../models/assessment-instance.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import { selectOptionalAssessmentInCourse } from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { type AssessmentJson, AssessmentJsonSchema } from '../schemas/infoAssessment.js';

import { loadAssessmentForStructureSync, loadAuthoredAssessmentSetNames } from './course-db.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
import { preValidateAssessmentPreferences } from './fromDisk/assessments.js';
import * as infofile from './infofile.js';

export interface AssessmentEdit {
  assessmentId: string;
  infoPath: string;
  typeChange?: boolean;
}

const JsonObjectSchema = z.record(z.string(), z.unknown());

const inheritedFields = ['allowRealTimeGrading', 'gradeRateMinutes', 'advanceScorePerc'];
const settingsFields = new Set([
  'type',
  'text',
  'showQuestionTitles',
  'allowIssueReporting',
  'allowPersonalNotes',
  'shuffleQuestions',
  'multipleInstance',
  'autoClose',
  'requireHonorCode',
  'honorCode',
  'maxPoints',
  'maxBonusPoints',
  'constantQuestionValue',
  'number',
  'set',
  'module',
  ...inheritedFields,
]);
const supportedFields = new Set(['title', 'zones', 'tools', ...settingsFields]);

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
    if (typeof before.data.title !== 'string' || typeof after.data.title !== 'string') {
      return null;
    }
    const keys = new Set([...Object.keys(before.data), ...Object.keys(after.data)]);
    const fields = [...keys].filter((key) => !isDeepStrictEqual(before.data[key], after.data[key]));
    if (fields.length === 0 || fields.some((field) => !supportedFields.has(field))) return null;
    return {
      titleOnly: fields.length === 1 && fields[0] === 'title',
      fields,
      before: before.data,
      after: after.data,
    };
  } catch {
    return null;
  }
}

function getQuestionQids(assessment: AssessmentJson) {
  return new Set(
    assessment.zones.flatMap((zone) =>
      zone.questions.flatMap((block) =>
        (block.alternatives ?? [block]).flatMap((question) =>
          question.id == null ? [] : [question.id],
        ),
      ),
    ),
  );
}

function hasExternalDependencies(assessment: AssessmentJson, qids: Set<string>) {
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
  if (change.titleOnly) return true;

  // Restrict the pre-push shortcut to private assessments with local questions.
  return [change.before, change.after].every((json) => {
    const parsed = AssessmentJsonSchema.safeParse(json);
    return (
      parsed.success &&
      !parsed.data.shareSourcePublicly &&
      ![...getQuestionQids(parsed.data)].some((qid) => qid.startsWith('@'))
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
  const typeChanged = change.fields.includes('type');
  if (typeChanged && !edit.typeChange) return null;
  const parsed = AssessmentJsonSchema.safeParse(change.after);
  if (!parsed.success) return null;

  const target = await selectOptionalAssessmentInCourse({
    assessment_id: edit.assessmentId,
    course_id: course.id,
  });
  if (
    !target?.assessment.uuid ||
    !target.assessment.tid ||
    !target.course_instance.short_name ||
    target.assessment.sync_errors ||
    target.assessment.uuid !== parsed.data.uuid.toLowerCase() ||
    target.assessment.type !== change.before.type ||
    target.assessment.title !== change.before.title ||
    getAssessmentInfoJsonPath({ course, ...target }) !== edit.infoPath
  ) {
    return null;
  }

  const qids = getQuestionQids(parsed.data);
  if (hasExternalDependencies(parsed.data, qids)) return null;
  if (change.titleOnly) {
    return { kind: 'title' as const, assessmentId: target.assessment.id, title: parsed.data.title };
  }

  const previous = AssessmentJsonSchema.safeParse(change.before);
  if (
    !previous.success ||
    hasExternalDependencies(previous.data, getQuestionQids(previous.data)) ||
    target.assessment.share_source_publicly ||
    target.course_instance.share_source_publicly ||
    target.course_instance.sync_errors ||
    target.assessment.team_work ||
    parsed.data.groups ||
    parsed.data.groupWork
  ) {
    return null;
  }

  if (typeChanged && (await selectAssessmentHasInstances(target.assessment.id))) {
    throw new Error(
      'The assessment type cannot be changed because student instances already exist for this assessment.',
    );
  }

  let setId: string | null = null;
  if (change.fields.includes('set')) {
    if (course.sync_errors) return null;
    const [sets, authoredSets] = await Promise.all([
      selectAssessmentSetsForCourse(course.id),
      loadAuthoredAssessmentSetNames(course.path),
    ]);
    if (!authoredSets) return null;
    const source = sets.find((set) => set.id === target.assessment.assessment_set_id);
    const destination = sets.find((set) => set.name === parsed.data.set);
    // Built-in sets can have implicit=false and still depend on assessment usage.
    if (
      !source ||
      !destination ||
      !authoredSets.has(source.name) ||
      !authoredSets.has(destination.name)
    ) {
      return null;
    }
    setId = destination.id;
  }

  let moduleId: string | null = null;
  if (change.fields.includes('module')) {
    const modules = await selectAssessmentModulesForCourse(course.id);
    const source = modules.find((module) => module.id === target.assessment.assessment_module_id);
    const destination = modules.find(
      (module) => module.name === (parsed.data.module ?? DEFAULT_ASSESSMENT_MODULE_NAME),
    );
    if (!source || !destination) return null;
    if (
      [source, destination].some(
        (module) => module.implicit && module.name !== DEFAULT_ASSESSMENT_MODULE_NAME,
      ) ||
      ((source.implicit || destination.implicit) &&
        modules.some((module) => module.implicit && module.name !== DEFAULT_ASSESSMENT_MODULE_NAME))
    ) {
      return null;
    }
    moduleId = destination.id;
  }

  const questions = await selectLiveQuestionsByQids(course.id, [...qids]);
  if (
    questions.length !== qids.size ||
    questions.some((question) => !question.uuid || question.sync_errors)
  ) {
    return null;
  }

  const assessment = await loadAssessmentForStructureSync({
    coursePath: course.path,
    filePath: path.relative(course.path, edit.infoPath),
    ciid: target.course_instance.short_name,
    sharingEnabled,
    questions: Object.fromEntries(questions.map((question) => [question.qid, question])),
  });
  if (!assessment?.data || infofile.hasErrors(assessment)) return null;

  const tid = target.assessment.tid;
  const assessments = { [tid]: assessment };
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
    kind: 'assessment' as const,
    settingsChanged: change.fields.some((field) => settingsFields.has(field)),
    syncStructure:
      typeChanged ||
      change.fields.includes('zones') ||
      inheritedFields.some((field) => change.fields.includes(field)),
    syncTools: change.fields.includes('zones') || change.fields.includes('tools'),
    syncOrder: change.fields.includes('number'),
    setId,
    moduleId,
    courseInstanceId: target.course_instance.id,
    assessmentId: target.assessment.id,
    tid,
    assessment,
    questionIds: Object.fromEntries(questions.map((question) => [question.qid, question.id])),
    displayTimezone: target.course_instance.display_timezone,
  };
}

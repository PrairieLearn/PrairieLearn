import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../lib/assessment-modules.shared.js';
import { type Course } from '../lib/db-types.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { LEGACY_GROUP_KEYS } from '../lib/group-config.js';
import { collectAssessmentQids } from '../lib/infoAssessment-edits.js';
import { selectAssessmentHasInstances } from '../models/assessment-instance.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import { selectOptionalAssessmentInCourse } from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { type AssessmentJson, AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { type QuestionJson } from '../schemas/infoQuestion.js';
import { infoAssessment } from '../schemas/jsonSchemas.js';

import {
  loadAuthoredAssessmentCatalog,
  loadInfoFile,
  validateAssessmentForStructureSync,
} from './course-db.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
import { planDefaultModuleChange } from './fromDisk/assessmentModules.js';
import { preValidateAssessmentPreferences } from './fromDisk/assessments.js';
import { readSingleJsonChange } from './gitJsonChange.js';
import * as infofile from './infofile.js';

export interface AssessmentEdit {
  assessmentId: string;
  infoPath: string;
  typeChange?: boolean;
  policy?: 'access' | 'groups' | 'sharing';
}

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
const policyFields = {
  access: new Set<string>(['accessControl', 'allowAccess']),
  groups: new Set<string>(['groups', ...LEGACY_GROUP_KEYS]),
  sharing: new Set<string>(['shareSourcePublicly']),
};
const supportedFields = new Set([
  'title',
  'zones',
  'tools',
  ...settingsFields,
  ...Object.values(policyFields).flatMap((fields) => [...fields]),
]);

async function readAssessmentChange(options: Parameters<typeof readSingleJsonChange>[0]) {
  const change = await readSingleJsonChange(options);
  if (!change) return null;
  const { before, after } = change;
  if (typeof before.title !== 'string' || typeof after.title !== 'string') return null;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const fields = [...keys].filter((key) => !isDeepStrictEqual(before[key], after[key]));
  if (fields.length === 0 || fields.some((field) => !supportedFields.has(field))) return null;
  return { ...change, titleOnly: fields.length === 1 && fields[0] === 'title', fields };
}

function hasExternalDependencies(
  assessment: AssessmentJson,
  qids: ReadonlySet<string>,
  { allowPublicSource = false } = {},
) {
  return (
    (assessment.shareSourcePublicly && !allowPublicSource) ||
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
  const typeChanged = change.fields.includes('type');
  if (typeChanged && !edit.typeChange) return null;
  const matchesPolicy = (policy: keyof typeof policyFields) =>
    edit.policy === policy && change.fields.some((field) => policyFields[policy].has(field));
  if (
    Object.entries(policyFields).some(
      ([policy, fields]) =>
        policy !== edit.policy && change.fields.some((field) => fields.has(field)),
    )
  ) {
    return null;
  }
  const syncAccess = matchesPolicy('access');
  const syncGroups = matchesPolicy('groups');
  const syncSharing = matchesPolicy('sharing');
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
    target.assessment.type !== change.before.type ||
    target.assessment.title !== change.before.title ||
    getAssessmentInfoJsonPath({ course, ...target }) !== edit.infoPath
  ) {
    return null;
  }

  if (change.titleOnly) {
    if (hasExternalDependencies(parsed.data, collectAssessmentQids(parsed.data))) return null;
    return { kind: 'title' as const, assessmentId: target.assessment.id, title: parsed.data.title };
  }

  const previous = AssessmentJsonSchema.safeParse(change.before);
  if (
    !previous.success ||
    hasExternalDependencies(previous.data, collectAssessmentQids(previous.data), {
      allowPublicSource: syncSharing,
    }) ||
    (syncAccess &&
      (target.assessment.modern_access_control !== (previous.data.allowAccess == null) ||
        parsed.data.allowAccess != null)) ||
    (syncSharing && !sharingEnabled)
  ) {
    return null;
  }

  if (typeChanged && (await selectAssessmentHasInstances(target.assessment.id))) {
    // The conversion was already pushed. Reconcile it with full sync if a student has since started.
    return null;
  }

  let setId: string | null = null;
  if (change.fields.includes('set')) {
    if (course.sync_errors) return null;
    const [sets, authored] = await Promise.all([
      selectAssessmentSetsForCourse(course.id),
      loadAuthoredAssessmentCatalog(course.path),
    ]);
    if (!authored) return null;
    const source = sets.find((set) => set.id === target.assessment.assessment_set_id);
    const destination = sets.find((set) => set.name === parsed.data.set);
    // Built-in sets can have implicit=false and still depend on assessment usage.
    if (
      !source ||
      !destination ||
      !authored.setNames.has(source.name) ||
      !authored.setNames.has(destination.name)
    ) {
      return null;
    }
    setId = destination.id;
  }

  let moduleChanges;
  let moduleId: string | null = null;
  if (change.fields.includes('module')) {
    const modules = await selectAssessmentModulesForCourse(course.id);
    const source = modules.find((module) => module.id === target.assessment.assessment_module_id);
    const destination = modules.find(
      (module) => module.name === (parsed.data.module ?? DEFAULT_ASSESSMENT_MODULE_NAME),
    );
    if (!source || !destination) return null;
    const usesImplicitModule = source.implicit || destination.implicit;
    if (
      usesImplicitModule &&
      (previous.data.module === DEFAULT_ASSESSMENT_MODULE_NAME ||
        parsed.data.module === DEFAULT_ASSESSMENT_MODULE_NAME)
    ) {
      moduleChanges = await planDefaultModuleChange({
        course,
        assessmentId: target.assessment.id,
        moduleName: parsed.data.module,
        existingModules: modules,
      });
      if (moduleChanges === null) return null;
    } else if (
      [source, destination].some(
        (module) => module.implicit && module.name !== DEFAULT_ASSESSMENT_MODULE_NAME,
      ) ||
      (usesImplicitModule &&
        modules.some((module) => module.implicit && module.name !== DEFAULT_ASSESSMENT_MODULE_NAME))
    ) {
      return null;
    }
    moduleId = destination.id;
  }

  const prepared = await prepareLocalAssessmentStructure({
    course,
    target,
    sharingEnabled,
    typeChanged,
    allowGroups: syncGroups,
    allowPublicSource: syncSharing,
  });
  if (!prepared) return null;

  return {
    kind: 'assessment' as const,
    settingsChanged: change.fields.some((field) => settingsFields.has(field)),
    syncAccess,
    migrateAccess: syncAccess && previous.data.allowAccess != null,
    syncGroups,
    syncSharing,
    syncStructure:
      typeChanged ||
      syncGroups ||
      change.fields.includes('zones') ||
      inheritedFields.some((field) => change.fields.includes(field)),
    syncTools: change.fields.includes('zones') || change.fields.includes('tools'),
    syncOrder: change.fields.includes('number'),
    setId,
    moduleId,
    moduleChanges,
    ...prepared,
  };
}

export async function prepareLocalAssessmentStructure({
  course,
  target,
  sharingEnabled,
  proposedQuestionPreferences,
  recovering,
  typeChanged = false,
  allowGroups = false,
  allowPublicSource = false,
}: {
  course: Course;
  target: NonNullable<Awaited<ReturnType<typeof selectOptionalAssessmentInCourse>>>;
  sharingEnabled: boolean;
  proposedQuestionPreferences?: ReadonlyMap<string, QuestionJson['preferences']>;
  typeChanged?: boolean;
  allowGroups?: boolean;
  allowPublicSource?: boolean;
  recovering?: {
    added: ReadonlyMap<string, QuestionJson['preferences']>;
    removed: ReadonlySet<string>;
  };
}) {
  const { assessment: row, course_instance: instance } = target;
  if (
    !row.short_name ||
    !instance.short_name ||
    (row.sync_errors && !recovering) ||
    instance.sync_errors ||
    (row.share_source_publicly && !allowPublicSource) ||
    instance.share_source_publicly ||
    (row.group_work && !allowGroups)
  ) {
    return null;
  }
  const filePath = path.relative(course.path, getAssessmentInfoJsonPath({ course, ...target }));
  const raw = await loadInfoFile({ coursePath: course.path, filePath, schema: infoAssessment });
  if (!raw?.data || infofile.hasErrors(raw)) return null;
  const parsed = AssessmentJsonSchema.safeParse(raw.data);
  if (!parsed.success) return null;
  const data = parsed.data;
  const qids = collectAssessmentQids(data);
  if (
    row.uuid !== data.uuid.toLowerCase() ||
    (row.type !== data.type && !typeChanged && !(recovering && row.title === null)) ||
    ((data.groups || data.groupWork) && !allowGroups) ||
    hasExternalDependencies(data, qids, { allowPublicSource })
  ) {
    return null;
  }

  if (recovering && [...qids].some((qid) => recovering.removed.has(qid))) return null;
  const storedQids = [...qids].filter((qid) => !recovering?.added.has(qid));
  const newQids = [...qids].filter((qid) => recovering?.added.has(qid));
  const questions = await selectLiveQuestionsByQids(course.id, storedQids);
  const existingQids = new Set(questions.map((question) => question.qid));
  if (
    existingQids.size !== questions.length ||
    // A validated repair is applied before its dependent assessments in the same transaction.
    questions.some(
      (question) =>
        !question.uuid ||
        (question.sync_errors && !proposedQuestionPreferences?.has(question.id)) ||
        (allowPublicSource &&
          data.shareSourcePublicly &&
          !question.share_publicly &&
          !question.share_source_publicly),
    )
  ) {
    return null;
  }

  const assessment = await validateAssessmentForStructureSync({
    coursePath: course.path,
    assessment: data,
    rawAssessment: raw.data,
    ciid: instance.short_name,
    sharingEnabled,
    existingQids: new Set([...existingQids, ...newQids]),
  });
  if (!assessment?.data || infofile.hasErrors(assessment)) return null;

  const assessmentShortName = row.short_name;
  const assessments = { [assessmentShortName]: assessment };
  preValidateAssessmentPreferences(
    assessments,
    Object.fromEntries([
      ...questions.map((question) => [
        question.qid,
        {
          data: {
            preferences: proposedQuestionPreferences?.has(question.id)
              ? proposedQuestionPreferences.get(question.id)
              : (question.preferences_schema ?? undefined),
          },
        },
      ]),
      ...newQids.map((qid) => [qid, { data: { preferences: recovering?.added.get(qid) } }]),
    ]),
    {},
  );
  await validateAccessControl(target.course_instance.id, assessments);
  if (infofile.hasErrors(assessment)) return null;

  return {
    courseInstanceId: instance.id,
    assessmentId: row.id,
    assessmentShortName,
    assessment,
    questionIds: Object.fromEntries(questions.map((question) => [question.qid, question.id])),
    displayTimezone: instance.display_timezone,
  };
}

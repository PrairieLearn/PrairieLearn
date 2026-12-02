import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../lib/assessment-modules.shared.js';
import { type Course } from '../lib/db-types.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { LEGACY_GROUP_KEYS } from '../lib/group-config.js';
import { selectAssessmentHasInstances } from '../models/assessment-instance.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import { selectOptionalAssessmentInCourse } from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';
import { type AssessmentJson, AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { type QuestionJson, type QuestionPreferencesSchemaJson } from '../schemas/infoQuestion.js';

import { loadAssessmentForStructureSync, loadAuthoredAssessmentSetNames } from './course-db.js';
import { validateAccessControl } from './fromDisk/accessControl.js';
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
  return change ? classifyAssessmentChange(change) : null;
}

function classifyAssessmentChange(change: {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}) {
  const { before, after } = change;
  if (typeof before.title !== 'string' || typeof after.title !== 'string') return null;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const fields = [...keys].filter((key) => !isDeepStrictEqual(before[key], after[key]));
  if (fields.length === 0 || fields.some((field) => !supportedFields.has(field))) return null;
  return { ...change, titleOnly: fields.length === 1 && fields[0] === 'title', fields };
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

function hasExternalDependencies(
  assessment: AssessmentJson,
  qids: Set<string>,
  { allowImports = false, allowPublicSource = false } = {},
) {
  return (
    (assessment.shareSourcePublicly && !allowPublicSource) ||
    assessment.allowAccess?.some((rule) => rule.examUuid) ||
    assessment.accessControl?.some((rule) => rule.integrations?.prairieTest) ||
    (!allowImports && [...qids].some((qid) => qid.startsWith('@')))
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
  return change ? await planAssessmentChange({ course, edit, change, sharingEnabled }) : null;
}

export async function planRemoteAssessmentEdit({
  course,
  edit,
  before,
  after,
  sharingEnabled,
  gradingQids,
  proposedPreferences,
}: {
  course: Course;
  edit: AssessmentEdit;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  sharingEnabled: boolean;
  gradingQids: ReadonlySet<string>;
  proposedPreferences: ReadonlyMap<string, QuestionJson['preferences']>;
}) {
  const change = classifyAssessmentChange({ before, after });
  return change
    ? await planAssessmentChange({
        course,
        edit,
        change,
        sharingEnabled,
        gradingQids,
        proposedPreferences,
      })
    : null;
}

async function planAssessmentChange({
  course,
  edit,
  change,
  sharingEnabled,
  gradingQids,
  proposedPreferences,
}: {
  course: Course;
  edit: AssessmentEdit;
  change: NonNullable<ReturnType<typeof classifyAssessmentChange>>;
  sharingEnabled: boolean;
  gradingQids?: ReadonlySet<string>;
  proposedPreferences?: ReadonlyMap<string, QuestionJson['preferences']>;
}) {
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
  if (hasExternalDependencies(parsed.data, qids, { allowPublicSource: syncSharing })) return null;
  const gradingChanged = [...qids].some((qid) => gradingQids?.has(qid));
  if (
    change.titleOnly &&
    !gradingChanged &&
    ![...qids].some((qid) => proposedPreferences?.has(qid))
  ) {
    return { kind: 'title' as const, assessmentId: target.assessment.id, title: parsed.data.title };
  }

  const previous = AssessmentJsonSchema.safeParse(change.before);
  if (
    !previous.success ||
    hasExternalDependencies(previous.data, getQuestionQids(previous.data), {
      allowPublicSource: syncSharing,
    }) ||
    (target.assessment.share_source_publicly && !syncSharing) ||
    target.course_instance.share_source_publicly ||
    target.course_instance.sync_errors ||
    ((target.assessment.team_work || parsed.data.groups || parsed.data.groupWork) && !syncGroups) ||
    (syncAccess &&
      (target.assessment.modern_access_control !== (previous.data.allowAccess == null) ||
        parsed.data.allowAccess != null)) ||
    (syncSharing && !sharingEnabled)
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

  const prepared = await prepareAssessmentStructure({
    course,
    target,
    filePath: path.relative(course.path, edit.infoPath),
    data: parsed.data,
    sharingEnabled,
    proposedPreferences,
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
      gradingChanged ||
      change.fields.includes('zones') ||
      inheritedFields.some((field) => change.fields.includes(field)),
    syncTools: change.fields.includes('zones') || change.fields.includes('tools'),
    syncOrder: change.fields.includes('number'),
    setId,
    moduleId,
    ...prepared,
  };
}

export async function prepareAssessmentStructure({
  course,
  target,
  filePath,
  data,
  sharingEnabled,
  proposedPreferences,
  recovering,
  sharedQuestions,
  typeChanged = false,
  allowGroups = false,
  allowPublicSource = false,
}: {
  course: Course;
  target: NonNullable<Awaited<ReturnType<typeof selectOptionalAssessmentInCourse>>>;
  filePath: string;
  data: AssessmentJson;
  sharingEnabled: boolean;
  proposedPreferences?: ReadonlyMap<string, QuestionJson['preferences']>;
  typeChanged?: boolean;
  sharedQuestions?: {
    ids: Record<string, string>;
    preferences: Record<string, QuestionPreferencesSchemaJson | null>;
  };
  allowGroups?: boolean;
  allowPublicSource?: boolean;
  recovering?: {
    added: ReadonlyMap<string, QuestionJson['preferences']>;
    removed: ReadonlySet<string>;
  };
}) {
  const { assessment: row, course_instance: instance } = target;
  if (
    !row.tid ||
    !instance.short_name ||
    (row.sync_errors && !recovering) ||
    instance.sync_errors ||
    row.uuid !== data.uuid.toLowerCase() ||
    (row.type !== data.type && !typeChanged && !(recovering && row.title === null)) ||
    (row.share_source_publicly && !allowPublicSource) ||
    instance.share_source_publicly ||
    ((row.team_work || data.groups || data.groupWork) && !allowGroups)
  ) {
    return null;
  }
  const qids = getQuestionQids(data);
  if (
    hasExternalDependencies(data, qids, {
      allowImports: sharedQuestions !== undefined,
      allowPublicSource,
    })
  ) {
    return null;
  }
  const importedQids = [...qids].filter((qid) => qid.startsWith('@'));
  if (importedQids.some((qid) => !sharedQuestions?.ids[qid])) return null;

  if (recovering && [...qids].some((qid) => recovering.removed.has(qid))) return null;
  const existingQids = [...qids].filter(
    (qid) => !qid.startsWith('@') && !recovering?.added.has(qid),
  );
  const questions = await selectLiveQuestionsByQids(course.id, existingQids);
  const newQids = [...qids].filter((qid) => recovering?.added.has(qid));
  if (
    questions.length !== existingQids.length ||
    questions.some(
      (question) =>
        !question.uuid ||
        question.sync_errors ||
        (allowPublicSource &&
          data.shareSourcePublicly &&
          !question.share_publicly &&
          !question.share_source_publicly),
    )
  ) {
    return null;
  }

  const assessment = await loadAssessmentForStructureSync({
    coursePath: course.path,
    filePath,
    ciid: instance.short_name,
    sharingEnabled,
    questions: Object.fromEntries([
      ...questions.map((question) => [question.qid, true]),
      ...newQids.map((qid) => [qid, true]),
    ]),
  });
  if (!assessment?.data || infofile.hasErrors(assessment)) return null;

  const tid = row.tid;
  const assessments = { [tid]: assessment };
  preValidateAssessmentPreferences(
    assessments,
    Object.fromEntries([
      ...questions.map((question) => [
        question.qid,
        {
          data: {
            preferences:
              question.qid && proposedPreferences?.has(question.qid)
                ? proposedPreferences.get(question.qid)
                : (question.preferences_schema ?? undefined),
          },
        },
      ]),
      ...newQids.map((qid) => [qid, { data: { preferences: recovering?.added.get(qid) } }]),
    ]),
    sharedQuestions?.preferences ?? {},
  );
  await validateAccessControl(target.course_instance.id, assessments);
  if (infofile.hasErrors(assessment)) return null;

  return {
    courseInstanceId: instance.id,
    assessmentId: row.id,
    tid,
    assessment,
    questionIds: Object.fromEntries([
      ...questions.map((question) => [question.qid, question.id]),
      ...importedQids.map((qid) => [qid, sharedQuestions!.ids[qid]]),
    ]),
    displayTimezone: instance.display_timezone,
  };
}

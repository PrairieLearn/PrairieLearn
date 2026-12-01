import assert from 'node:assert';

import fg from 'fast-glob';
import { z } from 'zod';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';
import { workspaceFastGlobDefaultOptions } from '@prairielearn/workspace-utils';
import { IdSchema } from '@prairielearn/zod';

import { selectPreferencesForInstanceQuestion } from '../models/assessment-question.js';
import { selectCourseById } from '../models/course.js';
import { selectQuestionById, selectQuestionByInstanceQuestionId } from '../models/question.js';
import {
  extractSharedStateDefaultsForObjects,
  readSharedStateValuesForAssessmentInstance,
  readSharedStateValuesForUser,
  selectSharedStateObjectsForQuestion,
  writeSharedStateValuesForAssessmentInstance,
  writeSharedStateValuesForUser,
} from '../models/shared-state-value.js';
import * as questionServers from '../question-servers/index.js';

import {
  type Course,
  type CourseInstance,
  type Question,
  type QuestionPreferenceValuesSchema,
  type SharedStateObjectValue,
  type Submission,
  type Variant,
  VariantSchema,
} from './db-types.js';
import { idsEqual } from './id.js';
import { writeCourseIssues } from './issues.js';
import { extractDefaultPreferences } from './question-preferences.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

type QuestionPreferenceValues = z.infer<typeof QuestionPreferenceValuesSchema>;
type SharedStateValues = Record<string, SharedStateObjectValue>;

const InstanceQuestionDataSchema = z.object({
  question_id: IdSchema,
  user_id: IdSchema.nullable(),
  team_id: IdSchema.nullable(),
  assessment_instance_id: IdSchema,
  course_instance_id: IdSchema,
  instance_question_open: z.boolean().nullable(),
  assessment_instance_open: z.boolean().nullable(),
});

interface VariantCreationData {
  variant_seed: string;
  params: Record<string, any>;
  true_answer: Record<string, any>;
  options: Record<string, any>;
  preferences: QuestionPreferenceValues;
  shared_state: SharedStateValues;
  broken: boolean;
}

/**
 * Internal function, do not call directly. Create a variant object, do not write to DB.
 */
export async function makeVariant({
  question,
  course,
  variant_course,
  variant_seed: variant_seed_option,
  preferences = {},
  shared_state = {},
  effective_user_id,
  group_id,
}: {
  question: Question;
  course: Course;
  /** The course where the variant is being created. May differ from the question's course (`course`) for shared questions. */
  variant_course: Course;
  variant_seed?: string | null;
  preferences?: Record<string, string | number | boolean>;
  shared_state?: SharedStateValues;
  /** The user that owns the variant, or `null` for group variants. Used to expose user info to `server.py` if the course has opted in. */
  effective_user_id: string | null;
  /** The group the variant belongs to, if this is a group-work variant. */
  group_id: string | null;
}): Promise<{
  courseIssues: (Error & { fatal?: boolean; data?: any })[];
  variant: VariantCreationData;
}> {
  let variant_seed: string;
  if (variant_seed_option != null) {
    variant_seed = variant_seed_option;
  } else {
    variant_seed = Math.floor(Math.random() * 2 ** 32).toString(36);
  }

  const caller = {
    userId: effective_user_id,
    groupId: group_id,
    variantCourse: variant_course,
  };

  const questionModule = questionServers.getModule(question.type);
  const { courseIssues, data } = await questionModule.generate(
    question,
    course,
    variant_seed,
    preferences,
    shared_state,
    caller,
  );
  const hasFatalIssue = courseIssues.some((issue) => issue.fatal);
  let variant: VariantCreationData = {
    variant_seed,
    params: data.params || {},
    true_answer: data.true_answer || {},
    options: data.options || {},
    preferences,
    shared_state: data.shared_state || shared_state,
    broken: hasFatalIssue,
  };

  if (question.workspace_image !== null) {
    // if workspace, add graded files to params
    variant.params._workspace_required_file_names = (question.workspace_graded_files || []).filter(
      (file) => !fg.isDynamicPattern(file, workspaceFastGlobDefaultOptions),
    );
    if (!('_required_file_names' in variant.params)) {
      variant.params._required_file_names = [];
    }
    variant.params._required_file_names = variant.params._required_file_names.concat(
      variant.params._workspace_required_file_names,
    );
  }

  if (!variant.broken) {
    const { courseIssues: prepareCourseIssues, data } = await questionModule.prepare(
      question,
      course,
      variant,
      caller,
    );
    courseIssues.push(...prepareCourseIssues);
    const hasFatalIssue = courseIssues.some((issue) => issue.fatal);
    variant = {
      variant_seed,
      params: data.params,
      true_answer: data.true_answer,
      options: data.options || {},
      broken: hasFatalIssue,
      preferences,
      shared_state: data.shared_state ?? variant.shared_state,
    };
  }

  return { courseIssues, variant };
}

/**
 * Get a file that is generated by code.
 *
 * @param options
 * @param options.filename - The name of the file.
 * @param options.variant - The variant.
 * @param options.submission - The submission, or null if this is not a submission file.
 * @param options.question - The question for the variant.
 * @param options.variant_course - The course for the variant.
 * @param options.user_id - The current effective user.
 * @param options.authn_user_id - The current authenticated user.
 */
export async function getDynamicFile({
  filename,
  variant,
  submission,
  question,
  variant_course,
  user_id,
  authn_user_id,
}: {
  filename: string;
  variant: Variant;
  submission: Submission | null;
  question: Question;
  variant_course: Course;
  user_id: string;
  authn_user_id: string;
}): Promise<Buffer> {
  const question_course = await getQuestionCourse(question, variant_course);
  const questionModule = questionServers.getModule(question.type);
  if (!questionModule.file) {
    throw new Error(`Question type ${question.type} does not support file generation`);
  }
  const { courseIssues, data: fileData } = await questionModule.file(
    filename,
    variant,
    submission,
    question,
    question_course,
    {
      userId: variant.user_id,
      groupId: variant.team_id,
      variantCourse: variant_course,
    },
  );

  const studentMessage = 'Error creating file: ' + filename;
  const courseData = { variant, question, course: variant_course };
  await writeCourseIssues(
    courseIssues,
    variant,
    user_id,
    authn_user_id,
    studentMessage,
    courseData,
  );
  return fileData;
}

/**
 * Internal function, do not call directly. Get a question by either question_id or instance_question_id.
 * @param question_id - The question for the new variant. Can be null if instance_question_id is provided.
 * @param instance_question_id - The instance question for the new variant. Can be null if question_id is provided.
 */
async function selectQuestion(
  question_id: string | null,
  instance_question_id: string | null,
): Promise<Question> {
  if (question_id != null) {
    return await selectQuestionById(question_id);
  } else if (instance_question_id != null) {
    return await selectQuestionByInstanceQuestionId(instance_question_id);
  } else {
    throw new Error('question_id and instance_question_id cannot both be null');
  }
}

async function lockAssessmentInstanceForInstanceQuestion(
  instance_question_id: string,
): Promise<void> {
  const assessment_instance_id = await sqldb.queryOptionalScalar(
    sql.select_and_lock_assessment_instance_for_instance_question,
    { instance_question_id },
    IdSchema,
  );
  if (assessment_instance_id == null) {
    throw new error.HttpStatusError(404, 'Instance question not found');
  }
}

async function selectVariantForInstanceQuestion(
  instance_question_id: string,
  require_open: boolean,
): Promise<Variant | null> {
  return await sqldb.queryOptionalRow(
    sql.select_variant_for_instance_question,
    { instance_question_id, require_open },
    VariantSchema,
  );
}

/**
 * Internal function, do not call directly. Create a variant object, and write it to the DB.
 * @param params
 * @param params.question_id - The question for the new variant. Can be null if instance_question_id is provided.
 * @param params.instance_question_id - The instance question for the new variant, or null for a floating variant.
 * @param params.user_id - The user for the new variant.
 * @param params.authn_user_id - The current authenticated user.
 * @param params.course_instance - The course instance for this variant. Can be null for instructor questions.
 * @param params.variant_course - The course for the variant.
 * @param params.question_course - The course for the question.
 * @param params.options - Options controlling the creation.
 * @param params.options.variant_seed - The seed for the variant.
 * @param params.options.preferences - Assessment question preferences for a variant that has no
 * instance question, such as a print form's. Most callers should omit this: variants for instance
 * questions already get these preferences from the instance question.
 * @param params.require_open - If true, only use an existing variant if it is open.
 * @param params.client_fingerprint_id - The client fingerprint for this variant.
 */
async function makeAndInsertVariant({
  question_id,
  instance_question_id,
  user_id,
  authn_user_id,
  course_instance,
  variant_course,
  question_course,
  options,
  require_open,
  client_fingerprint_id,
}: {
  question_id: string | null;
  instance_question_id: string | null;
  user_id: string;
  authn_user_id: string;
  course_instance: CourseInstance | null;
  variant_course: Course;
  question_course: Course;
  options: { variant_seed?: string | null; preferences?: QuestionPreferenceValues };
  require_open: boolean;
  client_fingerprint_id: string | null;
}): Promise<Variant> {
  const question = await selectQuestion(question_id, instance_question_id);

  // Look up preferences for this question instance
  let preferences: QuestionPreferenceValues = extractDefaultPreferences(
    question.preferences_schema,
  );

  if (options.preferences) {
    preferences = { ...preferences, ...options.preferences };
  }

  if (instance_question_id) {
    const result = await selectPreferencesForInstanceQuestion(instance_question_id);
    preferences = result ? { ...preferences, ...result } : preferences;
  }

  const sharedStateObjects = await selectSharedStateObjectsForQuestion({
    course_id: question_course.id,
    question,
  });

  // Look up the variant's owner and group for instance-question-backed variants
  // so we can build the user/group context for `generate`/`prepare`, which run
  // before the variant is persisted (and so before `variant.user_id` exists).
  let variant_user_id: string | null = user_id;
  let group_id: string | null = null;
  let assessment_instance_id: string | null = null;
  if (instance_question_id != null) {
    const instance_question = await sqldb.queryOptionalRow(
      sql.select_instance_question_data,
      { instance_question_id },
      InstanceQuestionDataSchema,
    );
    variant_user_id = instance_question?.user_id ?? null;
    group_id = instance_question?.team_id ?? null;
    assessment_instance_id = instance_question?.assessment_instance_id ?? null;
  }

  let sharedStateBefore: SharedStateValues = {};
  if (Object.keys(sharedStateObjects).length > 0) {
    if (assessment_instance_id != null) {
      sharedStateBefore = await readSharedStateValuesForAssessmentInstance({
        assessment_instance_id,
        objects: sharedStateObjects,
      });
    } else if (instance_question_id == null) {
      // A floating/preview variant has no assessment instance to scope shared
      // state to, so it's scoped to the previewing user instead, letting
      // writes persist across "New variant" clicks.
      sharedStateBefore = await readSharedStateValuesForUser({
        user_id,
        objects: sharedStateObjects,
      });
    } else {
      sharedStateBefore = extractSharedStateDefaultsForObjects(sharedStateObjects);
    }
  }

  const { courseIssues, variant: variantData } = await makeVariant({
    question,
    course: question_course,
    variant_course,
    variant_seed: options.variant_seed,
    preferences,
    shared_state: sharedStateBefore,
    effective_user_id: variant_user_id,
    group_id,
  });

  const variant = await sqldb.runInTransactionAsync(async () => {
    let real_user_id: string | null = user_id;
    let real_group_id: string | null = null;
    let new_number: number | null = 1;

    if (instance_question_id != null) {
      await lockAssessmentInstanceForInstanceQuestion(instance_question_id);
      const instance_question = await sqldb.queryOptionalRow(
        sql.select_instance_question_data,
        { instance_question_id },
        InstanceQuestionDataSchema,
      );
      if (instance_question == null) {
        throw new error.HttpStatusError(404, 'Instance question not found');
      }

      // This handles the race condition where we simultaneously start
      // generating two variants for the same instance question. If we're the
      // second one to try and insert a variant, just pull the existing variant
      // back out of the database and use that instead.
      const existing_variant = await selectVariantForInstanceQuestion(
        instance_question_id,
        require_open,
      );
      if (existing_variant != null) {
        return existing_variant;
      }

      if (!instance_question.instance_question_open) {
        throw new error.HttpStatusError(403, 'Instance question is not open');
      }
      if (!instance_question.assessment_instance_open) {
        throw new error.HttpStatusError(403, 'Assessment instance is not open');
      }

      // We never expect these to fail, but we'll assert just to be sure.
      assert(course_instance);
      assert(instance_question.course_instance_id === course_instance.id);

      // Persist this variant's shared-state patch now that we know we're
      // actually inserting a new variant (not falling back to an existing
      // one from a concurrent request). This runs inside the same
      // transaction as the variant insert and under the same
      // assessment-instance lock acquired above, so a losing
      // variant-creation race never mutates shared state.
      if (Object.keys(sharedStateObjects).length > 0) {
        const { issues } = await writeSharedStateValuesForAssessmentInstance({
          assessment_instance_id: instance_question.assessment_instance_id,
          objects: sharedStateObjects,
          before: sharedStateBefore,
          after: variantData.shared_state,
        });
        if (issues.length > 0) {
          variantData.broken = true;
          courseIssues.push(
            ...issues.map((issue) => Object.assign(new Error(issue), { fatal: true })),
          );
        }
      }

      question_id = instance_question.question_id;
      real_user_id = instance_question.user_id;
      real_group_id = instance_question.team_id;

      new_number = await sqldb.queryOptionalScalar(
        sql.next_variant_number,
        { instance_question_id },
        z.number().nullable(),
      );
    } else {
      if (question_id == null) {
        throw new Error(
          'Attempt to create a variant without a question ID or instance question ID',
        );
      }

      if (course_instance != null && !idsEqual(course_instance.course_id, variant_course.id)) {
        throw new error.HttpStatusError(403, 'Course instance not found in course');
      }

      // Persist this floating/preview variant's shared-state patch, scoped to
      // the previewing user since there's no assessment instance to scope it
      // to instead.
      if (Object.keys(sharedStateObjects).length > 0) {
        const { issues } = await writeSharedStateValuesForUser({
          user_id,
          objects: sharedStateObjects,
          before: sharedStateBefore,
          after: variantData.shared_state,
        });
        if (issues.length > 0) {
          variantData.broken = true;
          courseIssues.push(
            ...issues.map((issue) => Object.assign(new Error(issue), { fatal: true })),
          );
        }
      }
    }

    const question = await selectQuestionById(question_id);
    let workspace_id: string | null = null;
    if (question.workspace_image !== null) {
      workspace_id = await sqldb.queryOptionalScalar(
        sql.insert_workspace,
        { url_rewrite: question.workspace_url_rewrite },
        IdSchema,
      );
    }

    // `shared_state` is not a column on `variants` (it's live, not frozen),
    // so it's deliberately excluded from the insert params below.
    const { shared_state: _shared_state, ...variantColumns } = variantData;

    return await sqldb.queryRow(
      sql.insert_variant,
      {
        ...variantColumns,
        instance_question_id,
        question_id,
        course_instance_id: course_instance?.id ?? null,
        user_id: real_user_id,
        group_id: real_group_id,
        number: new_number ?? 1,
        authn_user_id,
        workspace_id,
        course_id: variant_course.id,
        client_fingerprint_id,
      },
      VariantSchema,
    );
  });

  const studentMessage = 'Error creating question variant';
  const courseData = { variant, question, course: variant_course };
  await writeCourseIssues(
    courseIssues,
    variant,
    user_id,
    authn_user_id,
    studentMessage,
    courseData,
  );
  return variant;
}

/**
 * Ensure that there is a variant for the given instance question.
 *
 * @param params
 * @param params.question_id - The question for the new variant. Can be null if instance_question_id is provided.
 * @param params.instance_question_id - The instance question for the new variant, or null for a floating variant.
 * @param params.user_id - The user for the new variant.
 * @param params.authn_user_id - The current authenticated user.
 * @param params.course_instance - The course instance for this variant. Can be null for instructor questions.
 * @param params.variant_course - The course for the variant.
 * @param params.question_course - The course for the question.
 * @param params.options - Options controlling the creation.
 * @param params.options.variant_seed - The seed for the variant.
 * @param params.options.preferences - Assessment question preferences for a variant that has no
 * instance question, such as a print form's. Most callers should omit this: variants for instance
 * questions already get these preferences from the instance question.
 * @param params.require_open - If true, only use an existing variant if it is open.
 * @param params.client_fingerprint_id - The client fingerprint for this variant. Can be null.
 */
export async function ensureVariant({
  question_id,
  instance_question_id,
  user_id,
  authn_user_id,
  course_instance,
  variant_course,
  question_course,
  options,
  require_open,
  client_fingerprint_id,
}: {
  question_id: string | null;
  instance_question_id: string | null;
  user_id: string;
  authn_user_id: string;
  course_instance: CourseInstance | null;
  variant_course: Course;
  question_course: Course;
  options: { variant_seed?: string | null; preferences?: QuestionPreferenceValues };
  require_open: boolean;
  client_fingerprint_id: string | null;
}): Promise<Variant> {
  if (instance_question_id != null) {
    // See if we have a useable existing variant, otherwise make a new one. This
    // test is also performed in makeAndInsertVariant inside a transaction to
    // avoid race conditions, but we do it here too to avoid the
    // generate/prepare overhead in the most common cases.
    const variant = await selectVariantForInstanceQuestion(instance_question_id, require_open);
    if (variant != null) {
      return variant;
    }
  }
  // if we don't have instance_question_id or if it's not open, just make a new variant
  return await makeAndInsertVariant({
    question_id,
    instance_question_id,
    user_id,
    authn_user_id,
    course_instance,
    variant_course,
    question_course,
    options,
    require_open,
    client_fingerprint_id,
  });
}

/**
 * Get the course associated with the question
 *
 * @param question - The question for the variant.
 * @param variant_course - The course for the variant.
 */
export async function getQuestionCourse(
  question: Question,
  variant_course: Course,
): Promise<Course> {
  if (question.course_id === variant_course.id) {
    return variant_course;
  } else {
    return selectCourseById(question.course_id);
  }
}

import { z } from 'zod';

import {
  type CursorIterator,
  execute,
  loadSqlEquiv,
  queryCursor,
  queryOptionalRow,
  queryOptionalScalar,
  queryRow,
  queryRows,
  queryScalar,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  type Assessment,
  AssessmentModuleSchema,
  AssessmentSchema,
  AssessmentSetSchema,
  type AssessmentTool,
  AssessmentToolSchema,
  type CourseInstance,
  CourseInstanceSchema,
} from '../lib/db-types.js';
import { EnumAssessmentToolSchema } from '../schemas/infoAssessment.js';

const sql = loadSqlEquiv(import.meta.url);

export async function selectAssessmentById(assessment_id: string): Promise<Assessment> {
  return await queryRow(sql.select_assessment_by_id, { assessment_id }, AssessmentSchema);
}

export async function selectOptionalAssessmentById(
  assessment_id: string,
): Promise<Assessment | null> {
  return await queryOptionalRow(sql.select_assessment_by_id, { assessment_id }, AssessmentSchema);
}

/**
 * Returns the assessment together with its course instance, scoped to the
 * given course. Returns `null` when the assessment does not exist, has been
 * deleted, belongs to a deleted course instance, or belongs to a different
 * course.
 */
export async function selectOptionalAssessmentInCourse({
  assessment_id,
  course_id,
}: {
  assessment_id: string;
  course_id: string;
}): Promise<{ assessment: Assessment; course_instance: CourseInstance } | null> {
  return await queryOptionalRow(
    sql.select_assessment_in_course,
    { assessment_id, course_id },
    z.object({
      assessment: AssessmentSchema,
      course_instance: CourseInstanceSchema,
    }),
  );
}

/** Live, error-free assessments that have an active question link to one of the given questions. */
export function selectDependentAssessmentsForSync(
  course_id: string,
  question_ids: string[],
  { onlySourcePublic = false } = {},
) {
  return queryRows(
    sql.select_dependent_assessments_for_sync,
    { course_id, question_ids, only_source_public: onlySourcePublic },
    z.object({ assessment: AssessmentSchema, course_instance: CourseInstanceSchema }),
  );
}

export async function selectOptionalAssessmentByPath(
  courseId: string,
  courseInstanceShortName: string,
  assessmentShortName: string,
) {
  return await queryOptionalRow(
    sql.select_assessment_by_path,
    {
      course_id: courseId,
      course_instance_short_name: courseInstanceShortName,
      assessment_short_name: assessmentShortName,
    },
    AssessmentSchema.pick({ id: true, sync_errors: true }),
  );
}

export async function selectAssessmentByShortName({
  course_instance_id,
  short_name,
}: {
  course_instance_id: string;
  short_name: string;
}) {
  return await queryRow(
    sql.select_assessment_by_short_name,
    { course_instance_id, short_name },
    AssessmentSchema,
  );
}

export async function selectOptionalAssessmentByShortName({
  course_instance_id,
  short_name,
}: {
  course_instance_id: string;
  short_name: string;
}) {
  return await queryOptionalRow(
    sql.select_assessment_by_short_name,
    { course_instance_id, short_name },
    AssessmentSchema,
  );
}

export async function selectAssessmentByUuid({
  course_instance_id,
  uuid,
}: {
  course_instance_id: string;
  uuid: string;
}) {
  return await queryRow(
    sql.select_assessment_by_uuid,
    { course_instance_id, uuid },
    AssessmentSchema,
  );
}

/** Full sync reconciles reused UUIDs and unresolved assessment identities. */
export async function assessmentIdentityConflictsForSync({
  courseInstanceId,
  assessmentShortName,
  uuid,
  previousAssessmentId,
}: {
  courseInstanceId: string;
  assessmentShortName: string;
  uuid: string;
  previousAssessmentId?: string;
}) {
  return await queryScalar(
    sql.assessment_identity_conflicts_for_sync,
    {
      course_instance_id: courseInstanceId,
      short_name: assessmentShortName,
      uuid,
      previous_assessment_id: previousAssessmentId ?? null,
    },
    z.boolean(),
  );
}

export async function selectAssessmentInfoForJob(assessment_id: string) {
  return await queryRow(
    sql.select_assessment_info_for_job,
    { assessment_id },
    z.object({
      assessment_label: z.string(),
      course_instance_id: IdSchema,
      course_id: IdSchema,
    }),
  );
}

const AssessmentStatsRowSchema = AssessmentSchema.extend({
  needs_statistics_update: z.boolean().optional(),
});
export type AssessmentStatsRow = z.infer<typeof AssessmentStatsRowSchema>;

const AssessmentRowSchema = AssessmentStatsRowSchema.extend({
  name: AssessmentSetSchema.shape.name,
  start_new_assessment_group: z.boolean(),
  assessment_set: AssessmentSetSchema,
  assessment_module: AssessmentModuleSchema,
  label: z.string(),
  open_issue_count: z.coerce.number(),
  ungraded_manual_grading_submission_count: z.coerce.number(),
});
export type AssessmentRow = z.infer<typeof AssessmentRowSchema>;

/**
 * Returns the effective enabled tools for a question in a given zone and
 * assessment. Zone-level tool configuration overrides assessment-level
 * configuration on a per-tool basis: if a zone defines a tool (even as
 * disabled), the assessment-level row for that tool is ignored.
 */
export async function selectEnabledAssessmentTools({
  assessment_id,
  zone_id,
}: {
  assessment_id: string;
  zone_id: string;
}): Promise<AssessmentTool[]> {
  const allTools = await queryRows(
    sql.select_assessment_tools,
    { assessment_id, zone_id },
    AssessmentToolSchema,
  );

  const zoneTools = new Set(allTools.filter((t) => t.zone_id != null).map((t) => t.tool));

  return allTools.filter((t) => {
    if (t.zone_id != null) {
      // Zone-level tool: include only if enabled.
      return t.enabled;
    }
    // Assessment-level tool: include only if enabled AND not overridden at zone level.
    return t.enabled && !zoneTools.has(t.tool);
  });
}

export async function selectEnabledToolsForInstanceQuestion({
  instance_question_id,
  assessment_id,
}: {
  instance_question_id: string;
  assessment_id: string;
}) {
  const zone_id = await queryOptionalScalar(
    sql.select_zone_id_for_instance_question,
    { instance_question_id },
    IdSchema.nullable(),
  );
  if (zone_id == null) return [];
  return selectEnabledAssessmentTools({ assessment_id, zone_id });
}

export async function selectZoneToolOverrides({ assessment_id }: { assessment_id: string }) {
  return queryRows(
    sql.select_zone_tool_overrides,
    { assessment_id },
    z.object({
      zone_number: z.number(),
      tool: EnumAssessmentToolSchema,
      enabled: z.boolean(),
      settings: AssessmentToolSchema.shape.settings,
    }),
  );
}

export async function selectAssessmentToolDefaults({ assessment_id }: { assessment_id: string }) {
  return queryRows(
    sql.select_assessment_tools,
    // assessment_id and zone_id are exclusive, so we can use null for zone_id to get assessment-level tools.
    { assessment_id, zone_id: null },
    AssessmentToolSchema,
  );
}

const AssessmentReferencingQuestionsSchema = z.object({
  assessment_id: IdSchema,
  has_sync_diagnostics: z.boolean(),
  assessment_label: z.string(),
  assessment_color: AssessmentSetSchema.shape.color,
  assessment_set_abbreviation: AssessmentSetSchema.shape.abbreviation,
  assessment_set_name: AssessmentSetSchema.shape.name,
  assessment_number: AssessmentSchema.shape.number,
  course_instance_id: IdSchema,
  course_instance_short_name: CourseInstanceSchema.shape.short_name,
  assessment_short_name: AssessmentSchema.shape.short_name.unwrap(),
});
type AssessmentReferencingQuestions = z.infer<typeof AssessmentReferencingQuestionsSchema>;

/**
 * Returns the assessments (in `course_id`) that reference any of
 * `question_ids` via their synced `assessment_questions`. Includes the
 * directory names needed to locate the assessment's `infoAssessment.json`
 * on disk.
 */
export async function selectAssessmentsReferencingQuestions({
  course_id,
  question_ids,
}: {
  course_id: string;
  question_ids: string[];
}): Promise<AssessmentReferencingQuestions[]> {
  return queryRows(
    sql.select_assessments_referencing_questions,
    { course_id, question_ids },
    AssessmentReferencingQuestionsSchema,
  );
}

/**
 * Returns, for each assessment in `course_instance_id` that references any of
 * `question_ids` via its synced `assessment_questions`, the number of distinct
 * `question_ids` it references. Assessments referencing none of the questions
 * are omitted.
 */
export async function selectAssessmentReferencedQuestionCounts({
  course_instance_id,
  question_ids,
}: {
  course_instance_id: string;
  question_ids: string[];
}): Promise<{ assessment_id: string; referenced_count: number }[]> {
  return queryRows(
    sql.select_assessment_referenced_question_counts,
    { course_instance_id, question_ids },
    z.object({ assessment_id: IdSchema, referenced_count: z.coerce.number() }),
  );
}

export async function selectAssessments({
  course_instance_id,
}: {
  course_instance_id: string;
}): Promise<AssessmentRow[]> {
  return queryRows(
    sql.select_assessments_for_course_instance,
    { course_instance_id },
    AssessmentRowSchema,
  );
}

/**
 * Acquires a row-level lock on the assessment. Must be called within a transaction.
 */
export async function lockAssessment(assessment: Assessment): Promise<void> {
  await execute(sql.lock_assessment_row, { assessment_id: assessment.id });
}

/**
 * Best-effort invalidation of cached statistics for assessments with instances in the course
 * instance. This must be called in the same transaction as the change that invalidated the cache.
 * See the SQL query for the deliberately accepted concurrent-refresh race.
 */
export async function invalidateAssessmentStatisticsForCourseInstance({
  course_instance_id,
}: {
  course_instance_id: string;
}): Promise<void> {
  await execute(sql.invalidate_statistics_for_course_instance, { course_instance_id });
}

export function selectAssessmentsCursor({
  course_instance_id,
}: {
  course_instance_id: string;
}): Promise<CursorIterator<AssessmentRow>> {
  return queryCursor(
    sql.select_assessments_for_course_instance,
    { course_instance_id },
    AssessmentRowSchema,
  );
}

export async function selectAssessmentZonePointsRange({
  assessment_id,
}: {
  assessment_id: string;
}): Promise<{ min: number; max: number }> {
  const row = await queryRow(
    sql.select_assessment_zone_points_range,
    { assessment_id },
    z.object({ min_total: z.coerce.number(), max_total: z.coerce.number() }),
  );
  return { min: row.min_total, max: row.max_total };
}

export async function hasErroredAncestorAssessment(course_instance_id: string, short_name: string) {
  return await queryScalar(
    sql.has_errored_ancestor_assessment,
    { course_instance_id, short_name },
    z.boolean(),
  );
}

export async function selectAssessmentPathsWithSyncErrors(course_id: string) {
  return await queryRows(
    sql.select_assessment_paths_with_sync_errors,
    { course_id },
    z.object({
      assessment_id: IdSchema,
      course_instance_short_name: z.string(),
      assessment_short_name: z.string(),
      sync_errors: z.string(),
    }),
  );
}

export async function hasOtherErroredAssessments(course_id: string, assessment_ids: string[]) {
  return await queryScalar(
    sql.has_other_errored_assessments,
    { course_id, assessment_ids },
    z.boolean(),
  );
}

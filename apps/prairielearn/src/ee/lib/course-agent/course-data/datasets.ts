import { z } from 'zod';

import {
  COURSE_DATA_COMPARISONS,
  COURSE_DATA_MAX_IN_VALUES,
  CourseDataQuerySchema,
  courseDataQuerySchema,
} from '@prairielearn/course-agent-types';
import { loadSqlEquiv } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import type { CourseRole, InstructorCourseInstanceRole } from '../../../../lib/authz-data-lib.js';
import {
  EnumAssessmentTypeSchema,
  EnumEnrollmentStatusSchema,
  EnumGradingMethodSchema,
  EnumInstanceQuestionStatusSchema,
  EnumModeSchema,
} from '../../../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

// Rows are JSON: IDs are strings, as in the rest of the API, and timestamps are ISO 8601 in UTC.
const TimestampSchema = z.iso.datetime();

// The names the course files use, so a row can be matched to its files without another download.
const CourseInstanceShortNameSchema = z
  .string()
  .describe("The course instance's directory name in the course files, under courseInstances/.");
const AssessmentTidSchema = z
  .string()
  .nullable()
  .describe("The assessment's directory within its course instance's assessments/ directory.");
const QidSchema = z
  .string()
  .nullable()
  .describe(
    "The question's directory within the course's questions/ directory. For a question an assessment imports from another course as @sharing_name/qid, its qid in that course; such questions are not in the questions dataset.",
  );

// PrairieLearn no longer uses the SEB mode, so it isn't offered.
const ModeSchema = EnumModeSchema.exclude(['SEB']);

// A JSON object from a jsonb column, such as a question's parameters.
const JsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * The least role that can read a dataset; higher roles can too. A course instance role limits the
 * rows to course instances where the user has it.
 */
type DatasetAccess =
  | { courseRole: CourseRole; courseInstanceRole?: never }
  | { courseInstanceRole: InstructorCourseInstanceRole; courseRole?: never };

// A dataset query can use this parameter, the IDs of the course instances where the user can view
// student data, to hide student data in rows that are otherwise course content.
const READABLE_COURSE_INSTANCE_IDS_PARAM = /\$readable_course_instance_ids\b/;

function dataset<Shape extends Record<string, z.ZodType>>({
  description,
  access,
  query,
  schema,
  largeColumns = [],
}: {
  description: string;
  access: DatasetAccess;
  query: string;
  schema: z.ZodObject<Shape>;
  /** Columns whose values can be large, so rows that include them are read a few at a time. */
  largeColumns?: (keyof Shape & string)[];
}) {
  // Rows are filtered by course_instance_id, so it must exist and be non-null.
  const courseInstanceId = schema.shape.course_instance_id as z.ZodType | undefined;
  if (
    access.courseInstanceRole !== undefined &&
    (!courseInstanceId || courseInstanceId.safeParse(null).success)
  ) {
    throw new Error(
      'A dataset that requires a course instance role needs a non-null course_instance_id column.',
    );
  }
  return {
    description,
    access,
    query,
    usesReadableCourseInstanceIds: READABLE_COURSE_INSTANCE_IDS_PARAM.test(query),
    schema,
    largeColumns: new Set<string>(largeColumns),
    querySchema: courseDataQuerySchema(schema.shape),
  };
}

type CourseDataset = ReturnType<typeof dataset>;

/**
 * Whether a dataset holds student data: its rows come only from course instances where the user
 * has a student data role.
 */
export function isStudentData(dataset: Pick<CourseDataset, 'access'>) {
  return dataset.access.courseInstanceRole !== undefined;
}

/**
 * The course data datasets: the single source of truth for what the course agent can read. Reads
 * and the request schemas are derived from this registry, and a test checks that each query
 * returns exactly its schema's columns. The course agent reads the datasets from PrairieLearn on
 * each request, so they can change freely: a request for a dataset or column that no longer exists
 * gets an error the model can recover from.
 */
export const COURSE_DATA_DATASETS = {
  course_instances: dataset({
    description: 'Offerings of the course, each with its own students and assessments.',
    access: { courseRole: 'Previewer' },
    query: sql.select_course_instances_by_course_id,
    schema: z.object({
      id: IdSchema,
      short_name: CourseInstanceShortNameSchema,
      long_name: z.string().nullable().describe('Long name of the course instance.'),
      display_timezone: z
        .string()
        .describe(
          'Timezone for all date input and display in the course instance, as an IANA identifier.',
        ),
      publishing_start_date: TimestampSchema.nullable().describe(
        'When students can first access the course instance. Null when access is set by legacy allowAccess rules.',
      ),
      publishing_end_date: TimestampSchema.nullable().describe(
        'When students lose access to the course instance. Null when access is set by legacy allowAccess rules.',
      ),
    }),
  }),
  assessments: dataset({
    description: 'Assessments in each course instance.',
    access: { courseRole: 'Previewer' },
    query: sql.select_assessments_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      tid: AssessmentTidSchema,
      title: z.string().nullable().describe('Title of the assessment.'),
      label: z
        .string()
        .describe(
          'Short label shown to students, made of the assessment set abbreviation and number.',
        ),
      set_name: z
        .string()
        .nullable()
        .describe('Name of the assessment set the assessment belongs to.'),
      number: z.string().describe('Number of the assessment within its set.'),
      type: EnumAssessmentTypeSchema.describe(
        'Homework: students can retry questions on new variants to earn points. Exam: each question has a list of point values for successive tries, and attempts are often timed or proctored.',
      ),
      max_points: z
        .number()
        .nullable()
        .describe(
          "maxPoints from infoAssessment.json: points needed for a score of 100%. Null when not set; then each attempt computes its own max_points in assessment_instances from its questions' points minus max_bonus_points, so it can differ between attempts.",
        ),
      max_bonus_points: z
        .number()
        .nullable()
        .describe('Additional points that can be earned beyond max_points.'),
      multiple_instance: z
        .boolean()
        .describe('Whether students can start additional attempts at the assessment.'),
      team_work: z.boolean().describe('Whether students take the assessment in teams.'),
    }),
  }),
  questions: dataset({
    description: 'Questions in the course question bank.',
    access: { courseRole: 'Previewer' },
    query: sql.select_questions_by_course_id,
    schema: z.object({
      id: IdSchema,
      qid: QidSchema,
      title: z.string().nullable().describe('Title of the question.'),
      topic: z.string().nullable().describe('Category the question belongs to.'),
      grading_method: EnumGradingMethodSchema.describe(
        "The question's default grading method. An assessment can grade the question differently; see max_auto_points and max_manual_points in assessment_questions.",
      ),
      single_variant: z
        .boolean()
        .nullable()
        .describe('Whether the question is not randomized and only generates a single variant.'),
      draft: z.boolean().describe('Whether the question is an unfinished draft.'),
    }),
  }),
  assessment_questions: dataset({
    description:
      'Questions as placed on an assessment, with their points and statistics. The statistics cover attempts that count in statistics and are recalculated every few minutes, so the latest activity may be missing.',
    access: { courseRole: 'Previewer' },
    query: sql.select_assessment_questions_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      question_id: IdSchema,
      qid: QidSchema,
      number: z.number().nullable().describe('Position of the question on the assessment, from 1.'),
      max_points: z
        .number()
        .nullable()
        .describe(
          'Most points a student can earn on the question, from automatic and manual grading.',
        ),
      max_auto_points: z.number().nullable().describe('Points available from automatic grading.'),
      max_manual_points: z.number().nullable().describe('Points available from manual grading.'),
      mean_question_score: z
        .number()
        .nullable()
        .describe('Mean score of students on the question, from 0 to 100.'),
      discrimination: z
        .number()
        .nullable()
        .describe(
          "Correlation between students' scores on this question and on the whole assessment, times 100, from -100 to 100. Low values mean the question doesn't separate stronger from weaker students.",
        ),
    }),
  }),
  assessment_instances: dataset({
    description:
      'Attempts at assessments by students or teams, with totals. An assessment with multiple_instance can have several attempts per student.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_assessment_instances_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      user_id: IdSchema.nullable().describe('Student who owns the attempt. Null for team work.'),
      team_id: IdSchema.nullable().describe(
        'Team that owns the attempt. Null for individual work.',
      ),
      number: z.number().describe('Attempt number for this student and assessment, from 1.'),
      mode: ModeSchema.nullable().describe(
        'Where the attempt was started: Public for normal access, or Exam in a proctored exam session (such as PrairieTest).',
      ),
      open: z.boolean().describe('Whether the attempt still accepts answers.'),
      started_at: TimestampSchema.nullable().describe('When the attempt started.'),
      date_limit: TimestampSchema.nullable().describe(
        'When the attempt closes due to its time limit. Null when the attempt has no time limit.',
      ),
      closed_at: TimestampSchema.nullable().describe('When the attempt closed. Null while open.'),
      duration: z
        .number()
        .nullable()
        .describe(
          'Estimated time spent on the attempt, in seconds, summed from the gaps between its start and each submission. Gaps of an hour or more are skipped for Homework and while the attempt is open; a closed Exam counts every gap. Time after the last submission is not counted.',
        ),
      points: z.number().nullable().describe('Points earned on the attempt.'),
      max_points: z.number().nullable().describe('Points needed for a score of 100%.'),
      score_perc: z
        .number()
        .nullable()
        .describe('Score from 0 to 100, which bonus points can exceed.'),
      include_in_statistics: z
        .boolean()
        .describe(
          'Whether the attempt counts in assessment statistics. False for attempts started by course staff.',
        ),
    }),
  }),
  instance_questions: dataset({
    description: "Questions in a student's assessment attempt, with their scores.",
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_instance_questions_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      assessment_instance_id: IdSchema,
      include_in_statistics: z
        .boolean()
        .describe(
          'Whether the attempt counts in assessment statistics. False for attempts started by course staff.',
        ),
      assessment_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      status: EnumInstanceQuestionStatusSchema.nullable().describe(
        'unanswered: no submission. saved: answer saved but not graded. grading: waiting for an external grader. invalid: the latest answer could not be graded. incorrect: graded, never fully correct. correct: a submission was fully correct and more points are available. complete: no more points are available, from full points or no tries left, or staff graded it manually, so it does not mean correct.',
      ),
      points: z
        .number()
        .nullable()
        .describe('Points earned on the question, from automatic and manual grading.'),
      auto_points: z.number().nullable().describe('Points earned from automatic grading.'),
      manual_points: z.number().nullable().describe('Points earned from manual grading.'),
      score_perc: z.number().nullable().describe('Score on the question, from 0 to 100.'),
      highest_submission_score: z
        .number()
        .nullable()
        .describe('Best submission score, from 0 to 1.'),
      requires_manual_grading: z.boolean().describe('Whether manual grading is pending.'),
      duration: z
        .number()
        .nullable()
        .describe(
          "Estimated time spent on the question, in seconds: the time between the student's actions, skipping gaps over an hour.",
        ),
      created_at: TimestampSchema.nullable().describe(
        'When the question was added to the attempt.',
      ),
    }),
  }),
  variants: dataset({
    description:
      'Generated versions of a question that students saw. Instructor previews are excluded.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_variants_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      instance_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      user_id: IdSchema.nullable().describe(
        'Student the variant was generated for. Null for team work.',
      ),
      team_id: IdSchema.nullable().describe(
        'Team the variant was generated for. Null for individual work.',
      ),
      number: z
        .number()
        .nullable()
        .describe('Number of the variant among those generated for the question in the attempt.'),
      created_at: TimestampSchema.nullable().describe('When the variant was generated.'),
      open: z.boolean().nullable().describe('Whether the variant still accepts submissions.'),
      broken: z
        .boolean()
        .describe(
          "Whether the question's code failed for the variant, so students couldn't use it.",
        ),
      params: JsonObjectSchema.nullable().describe(
        'Parameters the question generated for the variant. Can be large.',
      ),
      true_answer: JsonObjectSchema.nullable().describe(
        'Correct answer for the variant, keyed by answer name. Can be large.',
      ),
    }),
    largeColumns: ['params', 'true_answer'],
  }),
  submissions: dataset({
    description: 'Student answer submissions. Instructor previews are excluded.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_submissions_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      assessment_instance_id: IdSchema,
      instance_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      variant_id: IdSchema,
      user_id: IdSchema.nullable().describe(
        'For individual work, the student who owns the assessment instance. Null for team work.',
      ),
      team_id: IdSchema.nullable().describe(
        'For team work, the team that owns the assessment instance. Null for individual work.',
      ),
      submitted_by_user_id: IdSchema.nullable().describe(
        'User who submitted the answer. This may be an instructor submitting on behalf of a student or team.',
      ),
      submitted_at: TimestampSchema.nullable().describe('When the answer was submitted.'),
      mode: ModeSchema.nullable().describe(
        'Where the answer was submitted: Public for normal access, or Exam in a proctored exam session (such as PrairieTest).',
      ),
      gradable: z
        .boolean()
        .nullable()
        .describe('Whether the answer could be graded. False when it had format errors.'),
      broken: z
        .boolean()
        .nullable()
        .describe("Whether the question's code failed while grading the answer."),
      graded_at: TimestampSchema.nullable().describe(
        'When the submission was graded. Null if not graded.',
      ),
      score: z
        .number()
        .nullable()
        .describe(
          'Automatic grading score from 0 to 1. When staff overrode it in manual grading (overridden), their value. Null if not graded. Manual grading points are not included; they are in instance_questions.manual_points.',
        ),
      correct: z
        .boolean()
        .nullable()
        .describe(
          'Whether the submission was fully correct, or above 50% after a manual override. Null if not graded.',
        ),
      overridden: z
        .boolean()
        .describe('Whether staff overrode the automatic score in manual grading.'),
      credit: z
        .number()
        .nullable()
        .describe(
          "Credit percentage from the assessment's access rules at submission time, which scales the points earned, such as 50 for a late submission.",
        ),
      submitted_answer: JsonObjectSchema.nullable().describe(
        'The answer, keyed by answer name. Uploaded files are omitted. Can be large.',
      ),
      format_errors: JsonObjectSchema.nullable().describe(
        'Why parts of the answer could not be parsed, keyed by answer name.',
      ),
      partial_scores: JsonObjectSchema.nullable().describe(
        'Score of each graded answer part, keyed by answer name. Can be large.',
      ),
      feedback: JsonObjectSchema.nullable().describe(
        'Feedback from grading, such as autograder results. Can be large.',
      ),
      rubric_adjust_points: z
        .number()
        .nullable()
        .describe(
          'Point adjustment added to the rubric total in manual grading. Null when not graded with a rubric.',
        ),
    }),
    largeColumns: ['submitted_answer', 'partial_scores', 'feedback'],
  }),
  rubrics: dataset({
    description:
      'Manual grading rubrics configured on assessment questions, one row per assessment question that has a rubric.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_rubrics_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      assessment_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      starting_points: z
        .number()
        .describe('Points before rubric items are applied, such as 0 for positive grading.'),
      min_points: z
        .number()
        .describe('Minimum points from rubric items before any point adjustment.'),
      max_extra_points: z
        .number()
        .describe('Maximum extra points allowed above the question maximum before adjustment.'),
      replace_auto_points: z
        .boolean()
        .describe(
          'Whether the rubric computes total question points instead of only manual points.',
        ),
      grader_guidelines: z
        .string()
        .nullable()
        .describe('General instructions for graders applying the rubric.'),
    }),
  }),
  rubric_items: dataset({
    description: 'Items on manual grading rubrics, ordered by number.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_rubric_items_by_course_id,
    schema: z.object({
      id: IdSchema,
      rubric_id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      assessment_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      number: z.number().describe('Zero-based position of the item on the rubric.'),
      points: z.number().describe('Points added or subtracted when the item is selected.'),
      description: z.string().describe('Short label shown to graders and students.'),
      explanation: z
        .string()
        .nullable()
        .describe('Additional explanation shown to students when the item is visible.'),
      grader_note: z
        .string()
        .nullable()
        .describe('Private guidance shown only to graders and AI grading.'),
      always_show_to_students: z
        .boolean()
        .describe(
          'True when students always see the item; false when students see it only if selected.',
        ),
    }),
  }),
  submission_rubric_items: dataset({
    description: 'Rubric items applied to graded student submissions, one row per selected item.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_submission_rubric_items_by_course_id,
    schema: z.object({
      submission_id: IdSchema,
      instance_question_id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      assessment_question_id: IdSchema,
      question_id: IdSchema,
      qid: QidSchema,
      rubric_item_id: IdSchema,
      points: z.number().describe('Points of the rubric item when the submission was graded.'),
      description: z
        .string()
        .describe('Description of the rubric item when the submission was graded.'),
    }),
  }),
  issues: dataset({
    description:
      "Problems reported on the course's questions, by students or staff with the question's report button, or by PrairieLearn when a question's code fails. As on the Issues page, includes issues from deleted course instances and assessments, which other datasets leave out.",
    // Viewer, not Previewer: question pages show the console output only to course Viewers.
    access: { courseRole: 'Viewer' },
    query: sql.select_issues_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema.nullable().describe(
        'Course instance the issue was reported in. Null when reported from a question preview outside any course instance.',
      ),
      course_instance_short_name: CourseInstanceShortNameSchema.nullable(),
      assessment_id: IdSchema.nullable().describe(
        'Assessment the issue was reported in. Null when reported outside an assessment.',
      ),
      assessment_tid: AssessmentTidSchema,
      question_id: IdSchema.nullable(),
      qid: QidSchema,
      instance_question_id: IdSchema.nullable().describe(
        'The question in the attempt, as id in instance_questions. Null outside an assessment, outside a course instance, or when the instructor cannot view student data in the course instance.',
      ),
      variant_id: IdSchema.nullable().describe(
        'Version of the question the reporter was looking at, as id in variants for an issue from an assessment. Null outside a course instance, or when the instructor cannot view student data in the course instance.',
      ),
      user_id: IdSchema.nullable().describe(
        'User who was working on the question, who can be course staff. Null outside a course instance, or when the instructor cannot view student data in the course instance.',
      ),
      reported_at: TimestampSchema.nullable().describe('When the issue was reported.'),
      open: z.boolean().describe('Whether the issue still waits for staff to resolve it.'),
      manually_reported: z
        .boolean()
        .describe(
          "True when a person reported it with the question's report button. False when PrairieLearn reported it because the question's code failed.",
        ),
      student_message: z
        .string()
        .nullable()
        .describe("The reporter's description, or a short description of the failure."),
      instructor_message: z
        .string()
        .nullable()
        .describe(
          "For a report from the report button, 'student-reported issue' or 'instructor-reported issue', which tells who reported it. For a code failure, the error the code raised.",
        ),
      console_output: z
        .string()
        .nullable()
        .describe(
          "What the question's code printed, with its errors, when it failed, as a question page shows it under Console log. Up to 10,000 characters, so select it only for the issues you need. Null when no output was captured, including for every report from the report button.",
        ),
    }),
    largeColumns: ['console_output'],
  }),
  students: dataset({
    description:
      'People enrolled in or invited to each course instance. Course staff are not listed.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_students_by_course_id,
    schema: z.object({
      enrollment_id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      user_id: IdSchema.nullable().describe(
        'The user, as user_id in other datasets. Null only for an invitation (invited or rejected) to someone who never joined; a former student who is invited again keeps their user_id. Use status, not user_id, to find invitations.',
      ),
      name: z.string().nullable(),
      uid: z
        .string()
        .nullable()
        .describe('Login identifier, typically a username. May differ from the email address.'),
      uin: z.string().nullable().describe('Institutional ID, typically a student number.'),
      email: z.string().nullable(),
      status: EnumEnrollmentStatusSchema.describe(
        'invited: invited but not yet joined. joined: enrolled. rejected: declined the invitation. left: left on their own. removed: removed by staff. blocked: blocked by staff.',
      ),
      first_joined_at: TimestampSchema.nullable().describe(
        'When the student first joined. Null if they never joined, and for some older enrollments.',
      ),
    }),
  }),
  student_label_members: dataset({
    description:
      'Which students are in which student labels. Labels are defined in "studentLabels" in infoCourseInstance.json. Includes every enrollment status; join to students on enrollment_id for it.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_student_label_members_by_course_id,
    schema: z.object({
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      label_name: z.string().describe('Name of the label.'),
      enrollment_id: IdSchema.describe('The student, as enrollment_id in students.'),
      user_id: IdSchema.nullable().describe(
        'The student, as user_id in other datasets. Null only for an invitation to someone who never joined.',
      ),
    }),
  }),
  publishing_extension_members: dataset({
    description:
      "Students with extended access to a course instance after it closes for everyone else, one row per student per extension. A student's latest end_date applies, and only when it is after publishing_end_date in course_instances. Includes every enrollment status; join to students on enrollment_id for it.",
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_publishing_extension_members_by_course_id,
    schema: z.object({
      extension_id: IdSchema.describe('The extension. A student can be in several.'),
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      extension_name: z
        .string()
        .nullable()
        .describe('Name of the extension. Null for an unnamed extension.'),
      end_date: TimestampSchema.describe("When the extension's access ends."),
      enrollment_id: IdSchema.describe('The student, as enrollment_id in students.'),
      user_id: IdSchema.nullable().describe(
        'The student, as user_id in other datasets. Null only for an invitation to someone who never joined.',
      ),
    }),
  }),
  teams: dataset({
    description: 'Groups on assessments with team work enabled, including empty groups.',
    access: { courseInstanceRole: 'Student Data Viewer' },
    query: sql.select_teams_by_course_id,
    schema: z.object({
      id: IdSchema,
      course_instance_id: IdSchema,
      course_instance_short_name: CourseInstanceShortNameSchema,
      assessment_id: IdSchema,
      assessment_tid: AssessmentTidSchema,
      name: z.string().describe('Unique within the assessment.'),
      user_ids: z
        .array(IdSchema)
        .describe('Current members, including staff who are excluded from students.'),
    }),
  }),
};

type CourseDatasetName = keyof typeof COURSE_DATA_DATASETS;

export function isCourseDataset(name: string): name is CourseDatasetName {
  return Object.hasOwn(COURSE_DATA_DATASETS, name);
}

const COURSE_DATA_VERSION = 1;

const JsonSchemaProperty = z.looseObject({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  format: z.string().optional(),
  enum: z.array(z.unknown()).optional(),
  items: z.looseObject({ type: z.string().optional() }).optional(),
  description: z.string().optional(),
});
const ColumnSchema = JsonSchemaProperty.extend({
  anyOf: z.array(JsonSchemaProperty).optional(),
});
const CourseDataSchemaShape = z.object({
  version: z.number(),
  datasets: z.record(
    z.string(),
    z.object({
      description: z.string(),
      schema: z.object({ properties: z.record(z.string(), ColumnSchema) }),
    }),
  ),
});

/** One line per column, such as `graded_at (date-time, nullable): Null if not graded.` */
function describeColumn(name: string, property: z.infer<typeof ColumnSchema>) {
  const variants = property.anyOf ?? [property];
  const types = variants.flatMap((variant) =>
    Array.isArray(variant.type) ? variant.type : variant.type ? [variant.type] : [],
  );
  const nullable = types.includes('null');
  const values = variants.flatMap((variant) => variant.enum ?? []);
  const itemType = variants.find((variant) => variant.items?.type)?.items?.type;
  const type =
    values.length > 0
      ? `one of ${values.join(', ')}`
      : itemType
        ? `array of ${itemType}`
        : (variants.find((variant) => variant.format)?.format ??
          types.filter((t) => t !== 'null').join(' or '));
  const description =
    property.description ?? variants.find((variant) => variant.description)?.description ?? '';
  return `  ${name} (${type}${nullable ? ', nullable' : ''})${description ? `: ${description}` : ''}`;
}

function describeCourseDatasets(schema: z.infer<typeof CourseDataSchemaShape>) {
  return [
    `Course datasets (API version ${schema.version}). IDs are strings. When joining datasets, never match null IDs to each other.`,
    "Timestamps are ISO 8601 in UTC, so convert them to the course instance's display_timezone before grouping by day.",
    'Results carry course_instance_short_name, assessment_tid, and qid, the directory names in the course files, so filter by those rather than looking up IDs.',
    `Select only the columns you need. Use ${COURSE_DATA_COMPARISONS.join(', ')} or in (up to ${COURSE_DATA_MAX_IN_VALUES} values) for scalar columns, like or ilike for text columns, and contains for array columns. Sort by any column.`,
    ...Object.entries(schema.datasets).flatMap(([name, dataset]) => [
      '',
      `${name}: ${dataset.description}`,
      ...Object.entries(dataset.schema.properties).map(([column, property]) =>
        describeColumn(column, property),
      ),
    ]),
  ].join('\n');
}

/** The dataset list endpoint's response. */
export function courseDataSchema() {
  const datasets = Object.fromEntries(
    Object.entries(COURSE_DATA_DATASETS).map(([name, dataset]) => [
      name,
      {
        description: dataset.description,
        schema: z.toJSONSchema(dataset.schema),
      },
    ]),
  );
  const description = describeCourseDatasets(
    CourseDataSchemaShape.parse({ version: COURSE_DATA_VERSION, datasets }),
  );
  return {
    version: COURSE_DATA_VERSION,
    description,
    // TODO: Drop `query` and `datasets` once the course-agent Worker reads `description`.
    query: z.toJSONSchema(CourseDataQuerySchema),
    datasets,
  };
}

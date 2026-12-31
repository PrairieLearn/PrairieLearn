import { type Request, type Response } from 'express';
import asyncHandler from 'express-async-handler';
import z from 'zod';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import type { AssessmentInstanceAuthzResult } from '../lib/assessment-access-control/authz-result.js';
import { resolveModernAssessmentInstanceAccess } from '../lib/assessment-access-control/authz.js';
import { formatLegacyAssessmentInstanceAccess } from '../lib/assessment-access-control/legacy.js';
import {
  type AssessmentInstanceTimeLimit,
  assessmentInstanceLabel,
  getAssessmentInstanceTimeLimit,
} from '../lib/assessment.shared.js';
import {
  AssessmentInstanceSchema,
  AssessmentQuestionSchema,
  AssessmentSchema,
  AssessmentSetSchema,
  EnumQuestionAccessModeSchema,
  FileSchema,
  type GroupConfig,
  GroupSchema,
  InstanceQuestionSchema,
  QuestionSchema,
  SprocAuthzAssessmentInstanceSchema,
  SprocUsersGetDisplayedRoleSchema,
  UserSchema,
} from '../lib/db-types.js';
import {
  type QuestionGroupPermissions,
  getGroupConfig,
  getGroupInfo,
  getQuestionGroupPermissions,
} from '../lib/groups.js';
import type { GroupInfo } from '../lib/groups.shared.js';
import type { SimpleVariantWithScore } from '../models/variant.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const InstanceQuestionInfoSchema = z.object({
  id: IdSchema,
  prev_instance_question: z.object({
    id: IdSchema.nullable(),
  }),
  next_instance_question: z.object({
    id: IdSchema.nullable(),
    question_access_mode: EnumQuestionAccessModeSchema.nullable(),
  }),
  question_number: z.string(),
  advance_score_perc: z.number().nullable(),
  question_access_mode: EnumQuestionAccessModeSchema,
  instructor_question_number: z.string(),
});
type InstanceQuestionInfo = z.infer<typeof InstanceQuestionInfoSchema>;

const SelectAndAuthzInstanceQuestionRowSchema = z.object({
  assessment_instance: AssessmentInstanceSchema,
  instance_enrollment_id: IdSchema.nullable(),
  instance_user: UserSchema.nullable(),
  instance_role: SprocUsersGetDisplayedRoleSchema,
  instance_group: GroupSchema.nullable(),
  instance_group_members: z.array(
    z.object({ uid: z.string(), enrollment_id: IdSchema.nullable() }),
  ),
  instance_question: InstanceQuestionSchema,
  instance_question_info: InstanceQuestionInfoSchema,
  assessment_question: AssessmentQuestionSchema,
  question: QuestionSchema,
  assessment: AssessmentSchema,
  assessment_set: AssessmentSetSchema,
  authz_result: SprocAuthzAssessmentInstanceSchema,
  file_list: z.array(FileSchema),
});

type SelectAndAuthzInstanceQuestion = Omit<
  z.infer<typeof SelectAndAuthzInstanceQuestionRowSchema>,
  'authz_result'
> & {
  authz_result: AssessmentInstanceAuthzResult;
};

export type ResLocalsInstanceQuestion = SelectAndAuthzInstanceQuestion &
  AssessmentInstanceTimeLimit & {
    assessment_instance_label: string;

    instance_question_info: InstanceQuestionInfo & {
      previous_variants?: SimpleVariantWithScore[];
    };

    /** These are only set if the assessment has group work. */
    prev_instance_question_role_permissions?: QuestionGroupPermissions;
    next_instance_question_role_permissions?: QuestionGroupPermissions;
    group_config?: GroupConfig;
    group_info?: GroupInfo;
    group_role_permissions?: QuestionGroupPermissions;
  };

export async function selectAndAuthzInstanceQuestion(req: Request, res: Response) {
  const rawRow = await sqldb.queryOptionalRow(
    sql.select_and_auth,
    {
      instance_question_id: req.params.instance_question_id,
      assessment_id: req.params.assessment_id,
      course_instance_id: res.locals.course_instance.id,
      authz_data: res.locals.authz_data,
      req_date: res.locals.req_date,
    },
    SelectAndAuthzInstanceQuestionRowSchema,
  );
  if (rawRow === null) throw new error.HttpStatusError(403, 'Access denied');

  // Sequence/lockpoint restrictions should not block instructors from accessing
  // student question instances (e.g. for manual grading or viewing submissions).
  // We check *effective* permissions so that an instructor emulating a student
  // still sees the same restrictions the student sees.
  const isInstructor =
    res.locals.authz_data?.has_course_permission_preview ||
    res.locals.authz_data?.has_course_instance_permission_view;
  const accessMode = rawRow.instance_question_info.question_access_mode;
  if (!isInstructor && (accessMode === 'blocked_sequence' || accessMode === 'blocked_lockpoint')) {
    throw new error.HttpStatusError(403, 'Access denied');
  }

  const authzResult = rawRow.assessment.modern_access_control
    ? await resolveModernAssessmentInstanceAccess({
        assessment: rawRow.assessment,
        userId: res.locals.authz_data.user.id,
        courseInstance: res.locals.course_instance,
        authzData: res.locals.authz_data,
        reqDate: res.locals.req_date,
        assessmentInstance: rawRow.assessment_instance,
      })
    : formatLegacyAssessmentInstanceAccess(
        rawRow.authz_result,
        res.locals.course_instance.display_timezone,
        res.locals.req_date,
      );
  const row: SelectAndAuthzInstanceQuestion = { ...rawRow, authz_result: authzResult };

  if (!row.authz_result.authorized) throw new error.HttpStatusError(403, 'Access denied');

  Object.assign(res.locals, row, {
    ...getAssessmentInstanceTimeLimit({
      examAccessEnd: row.authz_result.exam_access_end,
      date: row.assessment_instance.date,
      dateLimit: row.assessment_instance.date_limit,
      reqDate: res.locals.req_date,
    }),
    assessment_instance_label: assessmentInstanceLabel(
      row.assessment_instance,
      row.assessment,
      row.assessment_set,
    ),
  });
  if (res.locals.assessment.group_work) {
    res.locals.group_config = await getGroupConfig(res.locals.assessment.id);
    res.locals.group_info = await getGroupInfo(
      res.locals.assessment_instance.group_id,
      res.locals.group_config,
    );
    if (res.locals.group_config.has_roles) {
      if (
        !res.locals.group_info.start &&
        !res.locals.authz_data.has_course_instance_permission_view
      ) {
        throw new error.HttpStatusError(
          400,
          'Group role assignments do not match required settings for this assessment. Questions cannot be viewed until the group role assignments are updated.',
        );
      }

      // Get the role permissions. If the current user has course instance
      // permission and is viewing in "Student view without access permissions",
      // then role restrictions don't apply.
      if (res.locals.authz_data.has_course_instance_permission_view) {
        res.locals.group_role_permissions = { can_view: true, can_submit: true };
      } else {
        res.locals.group_role_permissions = await getQuestionGroupPermissions(
          res.locals.instance_question.id,
          res.locals.assessment_instance.group_id,
          res.locals.authz_data.user.id,
        );
        if (!res.locals.group_role_permissions.can_view) {
          throw new error.HttpStatusError(
            400,
            'Your current group role does not give you permission to see this question.',
          );
        }
      }
    }
  }
}

export default asyncHandler(async (req, res, next) => {
  await selectAndAuthzInstanceQuestion(req, res);
  next();
});

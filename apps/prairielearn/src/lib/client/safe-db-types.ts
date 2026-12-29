// `oxlint.config.mts` keeps the objects in this file sorted; update it if this file moves.
/**
 * These schemas are used on any client page that needs to display data from the database. They are a more
 * strict version of the db-types.ts schemas.
 *
 * The schemas are grouped into the following categories, and get progressively more strict:
 *
 * - Admin*Schema
 * - Staff*Schema
 * - Student*Schema
 * - Public*Schema
 *
 * The `Raw` prefix indicates that the schema is unbranded. In almost all scenarios,
 * you should use the branded schema for type safety.
 */

import { z } from 'zod';

import { AssessmentInstanceAuthzResultSchema as RawAssessmentInstanceAuthzResultSchema } from '../assessment-access-control/authz-result.js';
import {
  AccessTokenSchema as RawAccessTokenSchema,
  AlternativePoolSchema as RawAlternativePoolSchema,
  AssessmentAccessControlRuleSchema as RawAssessmentAccessControlRuleSchema,
  AssessmentInstanceSchema as RawAssessmentInstanceSchema,
  AssessmentModuleSchema as RawAssessmentModuleSchema,
  AssessmentQuestionSchema as RawAssessmentQuestionSchema,
  AssessmentSchema as RawAssessmentSchema,
  AssessmentSetSchema as RawAssessmentSetSchema,
  AuditEventSchema as RawAuditEventSchema,
  AuthnProviderSchema as RawAuthnProviderSchema,
  CourseAgentConversationSchema as RawCourseAgentConversationSchema,
  CourseInstanceAiGradingCredentialSchema as RawCourseInstanceAiGradingCredentialSchema,
  CourseInstancePublishingExtensionSchema as RawCourseInstancePublishingExtensionSchema,
  CourseInstanceSchema as RawCourseInstanceSchema,
  CourseSchema as RawCourseSchema,
  EnrollmentSchema as RawEnrollmentSchema,
  GroupConfigSchema as RawGroupConfigSchema,
  InstanceQuestionGroupSchema as RawInstanceQuestionGroupSchema,
  InstanceQuestionSchema as RawInstanceQuestionSchema,
  InstitutionSchema as RawInstitutionSchema,
  InstitutionSettingsSchema as RawInstitutionSettingsSchema,
  JobSchema as RawJobSchema,
  JobSequenceSchema as RawJobSequenceSchema,
  PrintFormSchema as RawPrintFormSchema,
  QuestionSchema as RawQuestionSchema,
  RubricItemSchema as RawRubricItemSchema,
  RubricSchema as RawRubricSchema,
  SharingSetSchema as RawSharingSetSchema,
  StudentLabelSchema as RawStudentLabelSchema,
  TagSchema as RawTagSchema,
  GroupSchema as RawTeamSchema,
  TopicSchema as RawTopicSchema,
  UnsavedSubmissionSchema as RawUnsavedSubmissionSchema,
  UserSchema as RawUserSchema,
  ZoneSchema as RawZoneSchema,
} from '../db-types.js';

/** Access Tokens */
export const RawUserAccessTokenSchema = RawAccessTokenSchema.pick({
  created_at: true,
  id: true,
  last_used_at: true,
  name: true,
  user_id: true,
});
export const UserAccessTokenSchema = RawUserAccessTokenSchema.brand<'UserAccessToken'>();
export type UserAccessToken = z.infer<typeof UserAccessTokenSchema>;

/** Alternative Pools */
export const StaffAlternativePoolSchema = RawAlternativePoolSchema.brand<'StaffAlternativePool'>();
export type StaffAlternativePool = z.infer<typeof StaffAlternativePoolSchema>;

/** Assessment Access Control Rules */
export const RawStaffAssessmentAccessControlRuleSchema = RawAssessmentAccessControlRuleSchema;
export const StaffAssessmentAccessControlRuleSchema =
  RawAssessmentAccessControlRuleSchema.brand<'StaffAssessmentAccessControlRule'>();
export type StaffAssessmentAccessControlRule = z.infer<
  typeof StaffAssessmentAccessControlRuleSchema
>;

/** Assessments */
export const RawStaffAssessmentSchema = RawAssessmentSchema;
export const StaffAssessmentSchema = RawStaffAssessmentSchema.brand<'StaffAssessment'>();
export type StaffAssessment = z.infer<typeof StaffAssessmentSchema>;

export const RawStudentAssessmentSchema = RawStaffAssessmentSchema.pick({
  advance_score_perc: true,
  allow_issue_reporting: true,
  allow_personal_notes: true,
  assessment_module_id: true,
  assessment_set_id: true,
  auto_close: true,
  constant_question_value: true,
  course_instance_id: true,
  deleted_at: true,
  honor_code: true,
  id: true,
  max_bonus_points: true,
  max_points: true,
  multiple_instance: true,
  number: true,
  require_honor_code: true,
  shuffle_questions: true,
  team_work: true,
  text: true,
  tid: true,
  title: true,
  type: true,
});
export const StudentAssessmentSchema = RawStudentAssessmentSchema.brand<'StudentAssessment'>();
export type StudentAssessment = z.infer<typeof StudentAssessmentSchema>;

export const RawPublicAssessmentSchema = RawStudentAssessmentSchema.pick({
  id: true,
  tid: true,
  title: true,
  type: true,
});
export const PublicAssessmentSchema = RawPublicAssessmentSchema.brand<'PublicAssessment'>();
export type PublicAssessment = z.infer<typeof PublicAssessmentSchema>;

/** Assessment Instances */

export const RawStaffAssessmentInstanceSchema = RawAssessmentInstanceSchema;
export const StaffAssessmentInstanceSchema =
  RawStaffAssessmentInstanceSchema.brand<'StaffAssessmentInstance'>();
export type StaffAssessmentInstance = z.infer<typeof StaffAssessmentInstanceSchema>;

export const RawStudentAssessmentInstanceSchema__UNSAFE = RawStaffAssessmentInstanceSchema.pick({
  assessment_id: true,
  auth_user_id: true,
  auto_close: true,
  closed_at: true,
  date: true,
  date_limit: true,
  duration: true,
  grading_needed: true,
  id: true,
  max_bonus_points: true,
  max_points: true,
  mode: true,
  modified_at: true,
  number: true,
  open: true,
  team_id: true,
  // '__UNSAFE' indicates that this schema needs further transformations before being sent to the client.
  points: true, // potentially sensitive
  score_perc: true, // potentially sensitive
  score_perc_pending: true, // potentially sensitive
  user_id: true,
});
export const StudentAssessmentInstanceSchema__UNSAFE =
  RawStudentAssessmentInstanceSchema__UNSAFE.brand<'StudentAssessmentInstance'>();
export type StudentAssessmentInstance__UNSAFE = z.infer<
  typeof StudentAssessmentInstanceSchema__UNSAFE
>;

/** Print Forms */
export const RawStaffPrintFormSchema = RawPrintFormSchema.pick({
  archived_at: true,
  assessment_id: true,
  created_at: true,
  id: true,
  label: true,
  question_selection_locked_at: true,
  settings: true,
});
export const StaffPrintFormSchema = RawStaffPrintFormSchema.brand<'StaffPrintForm'>();
export type StaffPrintForm = z.infer<typeof StaffPrintFormSchema>;

export const StaffPrintPreparationFormSchema = RawStaffPrintFormSchema.extend({
  has_randomizable_questions: z.boolean(),
}).brand<'StaffPrintPreparationForm'>();
export type StaffPrintPreparationForm = z.infer<typeof StaffPrintPreparationFormSchema>;

/** Assessment Instance Authz Results */
export const RawStudentAssessmentInstanceAuthzResultSchema =
  RawAssessmentInstanceAuthzResultSchema.pick({
    active: true,
    authorized_edit: true,
    credit_date_string: true,
    password: true,
    show_closed_assessment: true,
  }).transform(({ password, ...rest }) => ({
    ...rest,
    has_password: password != null,
  }));
export const StudentAssessmentInstanceAuthzResultSchema =
  RawStudentAssessmentInstanceAuthzResultSchema.brand<'StudentAssessmentInstanceAuthzResult'>();
export type StudentAssessmentInstanceAuthzResult = z.infer<
  typeof StudentAssessmentInstanceAuthzResultSchema
>;

/** Assessment Modules */

export const RawStaffAssessmentModuleSchema = RawAssessmentModuleSchema;
export const StaffAssessmentModuleSchema =
  RawStaffAssessmentModuleSchema.brand<'StaffAssessmentModule'>();
export type StaffAssessmentModule = z.infer<typeof StaffAssessmentModuleSchema>;

export const RawPublicAssessmentModuleSchema = RawStaffAssessmentModuleSchema.pick({
  heading: true,
  id: true,
  implicit: true,
  name: true,
});
export const PublicAssessmentModuleSchema =
  RawPublicAssessmentModuleSchema.brand<'PublicAssessmentModule'>();
export type PublicAssessmentModule = z.infer<typeof PublicAssessmentModuleSchema>;

/** Assessment Sets */

export const RawStaffAssessmentSetSchema = RawAssessmentSetSchema;
export const StaffAssessmentSetSchema = RawStaffAssessmentSetSchema.brand<'StaffAssessmentSet'>();
export type StaffAssessmentSet = z.infer<typeof StaffAssessmentSetSchema>;

export const RawStudentAssessmentSetSchema = RawStaffAssessmentSetSchema.pick({
  abbreviation: true,
  color: true,
  course_id: true,
  heading: true,
  id: true,
  implicit: true,
  name: true,
  number: true,
});
export const StudentAssessmentSetSchema =
  RawStudentAssessmentSetSchema.brand<'StudentAssessmentSet'>();
export type StudentAssessmentSet = z.infer<typeof StudentAssessmentSetSchema>;

export const RawPublicAssessmentSetSchema = RawStudentAssessmentSetSchema;
export const PublicAssessmentSetSchema =
  RawPublicAssessmentSetSchema.brand<'PublicAssessmentSet'>();
export type PublicAssessmentSet = z.infer<typeof PublicAssessmentSetSchema>;

/** Assessment Questions */
export const RawStaffAssessmentQuestionSchema = RawAssessmentQuestionSchema;
export const StaffAssessmentQuestionSchema =
  RawStaffAssessmentQuestionSchema.brand<'StaffAssessmentQuestion'>();
export type StaffAssessmentQuestion = z.infer<typeof StaffAssessmentQuestionSchema>;

export const RawStudentAssessmentQuestionSchema = RawStaffAssessmentQuestionSchema.pick({
  allow_real_time_grading: true,
  grade_rate_minutes: true,
  init_points: true,
  max_auto_points: true,
  max_manual_points: true,
  max_points: true,
});
export const StudentAssessmentQuestionSchema =
  RawStudentAssessmentQuestionSchema.brand<'StudentAssessmentQuestion'>();
export type StudentAssessmentQuestion = z.infer<typeof StudentAssessmentQuestionSchema>;

/** Audit Events */
export const StaffAuditEventSchema = RawAuditEventSchema.brand<'StaffAuditEvent'>();
export type StaffAuditEvent = z.infer<typeof StaffAuditEventSchema>;

/** Authn Providers */
export const RawStaffAuthnProviderSchema = RawAuthnProviderSchema.pick({
  id: true,
  name: true,
});
export const StaffAuthnProviderSchema = RawStaffAuthnProviderSchema.brand<'StaffAuthnProvider'>();
export type StaffAuthnProvider = z.infer<typeof StaffAuthnProviderSchema>;

/** Course Agent Conversations */
// Omits `agent_conversation_id`: only the server addresses the agent service.
export const RawStaffCourseAgentConversationSchema = RawCourseAgentConversationSchema.pick({
  created_at: true,
  id: true,
  title: true,
});
export const StaffCourseAgentConversationSchema =
  RawStaffCourseAgentConversationSchema.brand<'StaffCourseAgentConversation'>();
export type StaffCourseAgentConversation = z.infer<typeof StaffCourseAgentConversationSchema>;

/** Courses */
export const RawAdminCourseSchema = RawCourseSchema;
export const AdminCourseSchema = RawAdminCourseSchema.brand<'AdminCourse'>();
export type AdminCourse = z.infer<typeof AdminCourseSchema>;

export const RawStaffCourseSchema = RawAdminCourseSchema.pick({
  announcement_color: true,
  announcement_html: true,
  branch: true,
  commit_hash: true,
  course_instance_enrollment_limit: true,
  created_at: true,
  deleted_at: true,
  display_timezone: true,
  example_course: true,
  id: true,
  institution_id: true,
  json_comment: true,
  options: true,
  path: true,
  repository: true,
  sharing_name: true,
  short_name: true,
  show_getting_started: true,
  sync_errors: true,
  sync_job_sequence_id: true,
  sync_warnings: true,
  template_course: true,
  title: true,
  uuid: true,
});
export const StaffCourseSchema = RawStaffCourseSchema.brand<'StaffCourse'>();
export type StaffCourse = z.infer<typeof StaffCourseSchema>;

export const RawPublicCourseSchema = RawStaffCourseSchema.pick({
  id: true,
  sharing_name: true,
  short_name: true,
  title: true,
});
export const PublicCourseSchema = RawPublicCourseSchema.brand<'PublicCourse'>();
export type PublicCourse = z.infer<typeof PublicCourseSchema>;

export const RawStudentCourseSchema = RawStaffCourseSchema.pick({
  created_at: true,
  deleted_at: true,
  display_timezone: true,
  example_course: true,
  id: true,
  institution_id: true,
  short_name: true,
  template_course: true,
  title: true,
});
export const StudentCourseSchema = RawStudentCourseSchema.brand<'StudentCourse'>();
export type StudentCourse = z.infer<typeof StudentCourseSchema>;

/** Course Instances */
export const RawAdminCourseInstanceSchema = RawCourseInstanceSchema;
export const AdminCourseInstanceSchema =
  RawAdminCourseInstanceSchema.brand<'AdminCourseInstance'>();
export type AdminCourseInstance = z.infer<typeof AdminCourseInstanceSchema>;

export const RawStaffCourseInstanceSchema = RawAdminCourseInstanceSchema;
export const StaffCourseInstanceSchema =
  RawStaffCourseInstanceSchema.brand<'StaffCourseInstance'>();
export type StaffCourseInstance = z.infer<typeof StaffCourseInstanceSchema>;

export const RawStudentCourseInstanceSchema = RawStaffCourseInstanceSchema.pick({
  assessments_group_by: true,
  course_id: true,
  deleted_at: true,
  display_timezone: true,
  id: true,
  long_name: true,
  modern_publishing: true,
  publishing_end_date: true,
  publishing_start_date: true,
  short_name: true,
});
export const StudentCourseInstanceSchema =
  RawStudentCourseInstanceSchema.brand<'StudentCourseInstance'>();
export type StudentCourseInstance = z.infer<typeof StudentCourseInstanceSchema>;

export const RawPublicCourseInstanceSchema = RawStaffCourseInstanceSchema.pick({
  assessments_group_by: true,
  display_timezone: true,
  id: true,
  long_name: true,
  self_enrollment_enabled: true,
  self_enrollment_use_enrollment_code: true,
  short_name: true,
});
export const PublicCourseInstanceSchema =
  RawPublicCourseInstanceSchema.brand<'PublicCourseInstance'>();
export type PublicCourseInstance = z.infer<typeof PublicCourseInstanceSchema>;

/** Enrollments */
export const RawStaffEnrollmentSchema = RawEnrollmentSchema.pick({
  course_instance_id: true,
  created_at: true,
  first_joined_at: true,
  id: true,
  is_guest: true,
  lti13_course_instance_id: true,
  pending_email: true,
  pending_lti13_sub: true,
  pending_name: true,
  pending_uid: true,
  pending_uin: true,
  removed_by_roster: true,
  status: true,
  user_id: true,
});
export const StaffEnrollmentSchema = RawStaffEnrollmentSchema.brand<'StaffEnrollment'>();
export type StaffEnrollment = z.infer<typeof StaffEnrollmentSchema>;

export const RawStudentEnrollmentSchema = RawStaffEnrollmentSchema.pick({
  course_instance_id: true,
  created_at: true,
  first_joined_at: true,
  id: true,
  pending_uid: true,
  status: true,
  user_id: true,
});
export const StudentEnrollmentSchema = RawStudentEnrollmentSchema.brand<'StudentEnrollment'>();
export type StudentEnrollment = z.infer<typeof StudentEnrollmentSchema>;

/** Group Configs */
export const RawStaffGroupConfigSchema = RawGroupConfigSchema;
export const StaffGroupConfigSchema = RawStaffGroupConfigSchema.brand<'StaffGroupConfig'>();
export type StaffGroupConfig = z.infer<typeof StaffGroupConfigSchema>;

/** Groups (the `teams` table; "group" is the UI-facing name) */
export const RawStaffGroupSchema = RawTeamSchema.pick({
  course_instance_id: true,
  date: true,
  deleted_at: true,
  id: true,
  name: true,
  team_config_id: true,
});
export const StaffGroupSchema = RawStaffGroupSchema.brand<'StaffGroup'>();
export type StaffGroup = z.infer<typeof StaffGroupSchema>;

/** Instance Question Groups */
export const RawStaffInstanceQuestionGroupSchema = RawInstanceQuestionGroupSchema;
export const StaffInstanceQuestionGroupSchema =
  RawStaffInstanceQuestionGroupSchema.brand<'StaffInstanceQuestionGroup'>();
export type StaffInstanceQuestionGroup = z.infer<typeof StaffInstanceQuestionGroupSchema>;

/** Instance Questions */
export const RawStaffInstanceQuestionSchema = RawInstanceQuestionSchema;
export const StaffInstanceQuestionSchema =
  RawStaffInstanceQuestionSchema.brand<'StaffInstanceQuestion'>();
export type StaffInstanceQuestion = z.infer<typeof StaffInstanceQuestionSchema>;

export const RawStudentInstanceQuestionSchema = RawStaffInstanceQuestionSchema.pick({
  auto_points: true,
  current_value: true,
  highest_submission_score: true,
  id: true,
  manual_points: true,
  number_attempts: true,
  open: true,
  points: true,
  points_list: true,
  points_list_original: true,
  requires_manual_grading: true,
  score_perc: true,
  status: true,
});
export const StudentInstanceQuestionSchema =
  RawStudentInstanceQuestionSchema.brand<'StudentInstanceQuestion'>();
export type StudentInstanceQuestion = z.infer<typeof StudentInstanceQuestionSchema>;

/** Institutions */
export const RawAdminInstitutionSchema = RawInstitutionSchema.pick({
  course_instance_enrollment_limit: true,
  default_authn_provider_id: true,
  display_timezone: true,
  id: true,
  long_name: true,
  short_name: true,
  uid_regexp: true,
  yearly_enrollment_limit: true,
});
export const AdminInstitutionSchema = RawAdminInstitutionSchema.brand<'AdminInstitution'>();
export type AdminInstitution = z.infer<typeof AdminInstitutionSchema>;

export const RawAdminInstitutionSettingsSchema = RawInstitutionSettingsSchema.pick({
  course_request_message: true,
  github_course_owner: true,
  institution_id: true,
});
export const AdminInstitutionSettingsSchema =
  RawAdminInstitutionSettingsSchema.brand<'AdminInstitutionSettings'>();
export type AdminInstitutionSettings = z.infer<typeof AdminInstitutionSettingsSchema>;

// An admin institution paired with its institution_settings, as returned by
// `selectAllInstitutionsWithSettings`. Keeping the institution and its
// settings as distinct fields lets the institution stay a branded
// `AdminInstitution` rather than a flattened look-alike.
export const AdminInstitutionWithSettingsSchema = z.object({
  institution: AdminInstitutionSchema,
  institution_settings: AdminInstitutionSettingsSchema.nullable(),
});
export type AdminInstitutionWithSettings = z.infer<typeof AdminInstitutionWithSettingsSchema>;

export const RawStaffInstitutionSchema = RawInstitutionSchema.pick({
  default_authn_provider_id: true,
  display_timezone: true,
  id: true,
  long_name: true,
  short_name: true,
});
export const StaffInstitutionSchema = RawStaffInstitutionSchema.brand<'StaffInstitution'>();
export type StaffInstitution = z.infer<typeof StaffInstitutionSchema>;

/** Jobs */
export const RawStaffJobSchema = RawJobSchema.pick({
  arguments: true,
  command: true,
  description: true,
  error_message: true,
  exit_code: true,
  exit_signal: true,
  finish_date: true,
  id: true,
  number_in_sequence: true,
  output: true,
  start_date: true,
  status: true,
  working_directory: true,
});
export const StaffJobSchema = RawStaffJobSchema.brand<'StaffJob'>();
export type StaffJob = z.infer<typeof StaffJobSchema>;

/** Job Sequences */
export const RawStaffJobSequenceSchema = RawJobSequenceSchema.pick({
  description: true,
  id: true,
  legacy: true,
  number: true,
  start_date: true,
  status: true,
});
export const StaffJobSequenceSchema = RawStaffJobSequenceSchema.brand<'StaffJobSequence'>();
export type StaffJobSequence = z.infer<typeof StaffJobSequenceSchema>;

/** Publishing Extensions */
export const StaffCourseInstancePublishingExtensionSchema =
  RawCourseInstancePublishingExtensionSchema.brand<'StaffCourseInstancePublishingExtension'>();
export type StaffCourseInstancePublishingExtension = z.infer<
  typeof StaffCourseInstancePublishingExtensionSchema
>;

/** Questions */
export const RawStaffQuestionSchema = RawQuestionSchema;
export const StaffQuestionSchema = RawStaffQuestionSchema.brand<'StaffQuestion'>();
export type StaffQuestion = z.infer<typeof StaffQuestionSchema>;

export const RawStudentQuestionSchema = RawStaffQuestionSchema.pick({
  id: true,
  title: true,
});
export const StudentQuestionSchema = RawStudentQuestionSchema.brand<'StudentQuestion'>();
export type StudentQuestion = z.infer<typeof StudentQuestionSchema>;

export const RawPublicQuestionSchema = RawStaffQuestionSchema.pick({
  id: true,
  qid: true,
  share_source_publicly: true,
  title: true,
});
export const PublicQuestionSchema = RawPublicQuestionSchema.brand<'PublicQuestion'>();
export type PublicQuestion = z.infer<typeof PublicQuestionSchema>;

/** Sharing Sets */
export const RawPublicSharingSetSchema = RawSharingSetSchema.pick({
  name: true,
});
export const PublicSharingSetSchema = RawPublicSharingSetSchema.brand<'PublicSharingSet'>();
export type PublicSharingSet = z.infer<typeof PublicSharingSetSchema>;

/** Topics */
export const StaffTopicSchema = RawTopicSchema.brand<'StaffTopic'>();
export type StaffTopic = z.infer<typeof StaffTopicSchema>;

export const RawPublicTopicSchema = RawTopicSchema.pick({
  color: true,
  name: true,
});
export const PublicTopicSchema = RawPublicTopicSchema.brand<'PublicTopic'>();
export type PublicTopic = z.infer<typeof PublicTopicSchema>;

/** Tags */
export const StaffTagSchema = RawTagSchema.brand<'StaffTag'>();
export type StaffTag = z.infer<typeof StaffTagSchema>;

export const RawPublicTagSchema = RawTagSchema.pick({
  color: true,
  name: true,
});
export const PublicTagSchema = RawPublicTagSchema.brand<'PublicTag'>();
export type PublicTag = z.infer<typeof PublicTagSchema>;

/** Unsaved submissions */
export const RawStaffUnsavedSubmissionSchema = RawUnsavedSubmissionSchema.pick({
  credit: true,
  id: true,
  instance_question_id: true,
  updated_at: true,
  user_id: true,
  variant_id: true,
});
export const StaffUnsavedSubmissionSchema =
  RawStaffUnsavedSubmissionSchema.brand<'StaffUnsavedSubmission'>();
export type StaffUnsavedSubmission = z.infer<typeof StaffUnsavedSubmissionSchema>;

/** Users */
export const RawStaffUserSchema = RawUserSchema.pick({
  email: true,
  id: true,
  institution_id: true,
  name: true,
  uid: true,
  uin: true,
});
export type RawStaffUser = z.infer<typeof RawStaffUserSchema>;
export const StaffUserSchema = RawStaffUserSchema.brand<'StaffUser'>();
export type StaffUser = z.infer<typeof StaffUserSchema>;

export const StaffUnsavedSubmissionMetadataSchema = z.object({
  assessment_instance_id: RawAssessmentInstanceSchema.shape.id,
  revision: z.string(),
  unsaved_submission: StaffUnsavedSubmissionSchema,
  user: StaffUserSchema,
  variant_invalidated: z.boolean(),
});
export type StaffUnsavedSubmissionMetadata = z.infer<typeof StaffUnsavedSubmissionMetadataSchema>;

const RawStudentUserSchema = RawStaffUserSchema.pick({
  id: true,
  institution_id: true,
  name: true,
  uid: true,
});
export const StudentUserSchema = RawStudentUserSchema.brand<'StudentUser'>();
export type StudentUser = z.infer<typeof StudentUserSchema>;

/** Zones */
export const StaffZoneSchema = RawZoneSchema.brand<'StaffZone'>();
export type StaffZone = z.infer<typeof StaffZoneSchema>;

export const RawStudentZoneSchema = RawZoneSchema.pick({
  best_questions: true,
  id: true,
  lockpoint: true,
  max_points: true,
  number: true,
  title: true,
});
export const StudentZoneSchema = RawStudentZoneSchema.brand<'StudentZone'>();
export type StudentZone = z.infer<typeof StudentZoneSchema>;

export const StaffRubricSchema = RawRubricSchema.brand<'StaffRubric'>();
export type StaffRubric = z.infer<typeof StaffRubricSchema>;

export const StaffRubricItemSchema = RawRubricItemSchema.brand<'StaffRubricItem'>();
export type StaffRubricItem = z.infer<typeof StaffRubricItemSchema>;

/** Student Labels */
export const RawStaffStudentLabelSchema = RawStudentLabelSchema.pick({
  color: true,
  id: true,
  name: true,
  uuid: true,
});
export const StaffStudentLabelSchema = RawStaffStudentLabelSchema.brand<'StaffStudentLabel'>();
export type StaffStudentLabel = z.infer<typeof StaffStudentLabelSchema>;

/** AI grading provider configuration metadata; keys are never exposed. */
export const StaffAiGradingCredentialSchema = RawCourseInstanceAiGradingCredentialSchema.pick({
  base_url: true,
  created_at: true,
  id: true,
  provider: true,
})
  .extend({ apiKeyMasked: z.string(), dateAdded: z.string() })
  .brand<'StaffAiGradingCredential'>();

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { Review } from '@prairielearn/course-agent-types';
import {
  execute,
  loadSqlEquiv,
  queryOptionalScalar,
  queryRow,
  queryRows,
  queryScalar,
  queryScalars,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import type { CourseAgentConversation, User } from '../../../../lib/db-types.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import { insertPublishingExtension } from '../../../../models/course-instance-publishing-extensions.js';
import { selectCourseInstanceById } from '../../../../models/course-instances.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
  updateCourseInstancePermissionsRole,
} from '../../../../models/course-permissions.js';
import { selectCourseById } from '../../../../models/course.js';
import { generateAndEnrollUsers } from '../../../../models/enrollment.js';
import * as helperCourse from '../../../../tests/helperCourse.js';
import * as helperDb from '../../../../tests/helperDb.js';
import { withConfig } from '../../../../tests/utils/config.js';
import {
  insertCourseAgentConversation,
  updateCourseAgentConversationApprovalMode,
} from '../../../models/course-agent-conversation.js';
import { selectOptionalCourseAgentReview } from '../../../models/course-agent-review.js';
import { autoApproveReview, getReview, postReviewDecision } from '../apply-changes.js';
import { deliverCourseAgentReviewResult, getCourseAgentReview } from '../client.js';

import { buildCourseActionContext } from './action.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

// Other suites can load the real dependencies because Vitest disables module isolation.
vi.hoisted(() => vi.resetModules());

vi.mock('../client.js', () => ({
  getCourseAgentReview: vi.fn(),
  deliverCourseAgentReviewResult: vi.fn(),
  resumeCourseAgentConversation: vi.fn(),
}));

const sql = loadSqlEquiv(import.meta.url);

const ASSESSMENT = { course_instance_short_name: 'Sp15', assessment_tid: 'hw1-automaticTestSuite' };

let owner: User;
let limited: User;
let student: User;
let classmate: User;
/** A course Viewer who can edit student data in Sp15. */
let assistant: User;
let conversation: CourseAgentConversation;
let limitedConversation: CourseAgentConversation;
let questionIds: string[];
let review: Extract<Review, { kind: 'action' }>;

const points = (instance_question_id: string) =>
  queryScalar(sql.select_instance_question_points, { instance_question_id }, z.number().nullable());

beforeAll(async () => {
  await helperDb.before();
  await helperCourse.syncCourse();
  owner = await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid: 'owner@example.com',
    course_role: 'Owner',
    authn_user_id: '1',
  });
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: owner.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  // A course owner with no access to student data in the course instance.
  limited = await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid: 'limited@example.com',
    course_role: 'Owner',
    authn_user_id: '1',
  });
  const insertConversation = (user_id: string) =>
    insertCourseAgentConversation({
      course_id: '1',
      user_id,
      agent_conversation_id: crypto.randomUUID(),
      title: 'Test',
      approval_mode: 'approval_required',
    });
  conversation = await insertConversation(owner.id);
  limitedConversation = await insertConversation(limited.id);
  assistant = await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid: 'assistant@example.com',
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: assistant.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  [student, classmate] = await generateAndEnrollUsers({ count: 2, course_instance_id: '1' });
  questionIds = await queryScalars(
    sql.select_instance_question_ids,
    { assessment_instance_id: await startAttempt(student) },
    IdSchema,
  );
});

async function startAttempt(user: User) {
  return await makeAssessmentInstance({
    assessment: await selectAssessmentByTid({
      course_instance_id: '1',
      tid: ASSESSMENT.assessment_tid,
    }),
    user_id: user.id,
    authn_user_id: user.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
}
afterAll(helperDb.after);

beforeEach(() => {
  vi.resetAllMocks();
  review = {
    id: crypto.randomUUID(),
    kind: 'action',
    action: 'instance_questions_set_score',
    input: { ...ASSESSMENT, instance_question_id: questionIds[0], points: 3 },
  };
  vi.mocked(getCourseAgentReview).mockImplementation(async (_, id) =>
    id === review.id ? review : null,
  );
});

function decide(decision: 'approved' | 'denied', user = owner, of = conversation) {
  return postReviewDecision({
    course: { id: '1' },
    conversation: of,
    user,
    authzData: { has_course_permission_edit: true, authn_user: { id: user.id } },
    reviewId: review.id,
    decision,
  });
}

function storedResult(of = conversation) {
  return selectOptionalCourseAgentReview({
    course_agent_conversation_id: of.id,
    agent_review_id: review.id,
  }).then((row) => row && { kind: row.kind, result: row.result });
}

function requestAutoApproval(of = conversation) {
  return withConfig(
    {
      isEnterprise: true,
      courseAgentServiceUrl: 'http://agent.test',
      courseAgentServiceToken: ['token'],
      features: { 'course-agent': true },
    },
    () => autoApproveReview(of.agent_conversation_id, review.id, 'action'),
  );
}

it('runs an approved action as the instructor, records its outcome, and runs it only once', async () => {
  review.input.points = 2;
  expect(await getReview(await selectCourseById('1'), conversation, review.id)).toEqual({
    kind: 'action',
    status: 'pending',
    sentence: `Set the score of question ${questionIds[0]} in hw1-automaticTestSuite to 2 points`,
    input: review.input,
  });
  await expect(requestAutoApproval()).resolves.toEqual({ approved: false });
  await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  expect(await points(questionIds[0])).toBe(2);
  const result = {
    kind: 'action',
    action: review.action,
    input: review.input,
    decision: 'approved',
    outcome: { status: 'succeeded', summary: expect.stringContaining('score to 2 of') },
  };
  expect(await storedResult()).toEqual({ kind: 'action', result });
  expect(deliverCourseAgentReviewResult).toHaveBeenCalledExactlyOnceWith(
    conversation.agent_conversation_id,
    review.id,
    result,
  );

  review.input.points = 1;
  await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  await expect(decide('denied')).rejects.toThrow('already has a different decision');
  expect(await points(questionIds[0])).toBe(2);
});

it('runs an auto-approved action as the owner before answering', async () => {
  conversation = await updateCourseAgentConversationApprovalMode({
    conversation,
    approval_mode: 'always_approve',
  });
  try {
    await expect(requestAutoApproval()).resolves.toEqual({ approved: true });
  } finally {
    conversation = await updateCourseAgentConversationApprovalMode({
      conversation,
      approval_mode: 'approval_required',
    });
  }
  expect(await points(questionIds[0])).toBe(3);
  expect(vi.mocked(deliverCourseAgentReviewResult).mock.calls[0][2]).toMatchObject({
    decision: 'approved',
    outcome: { status: 'succeeded' },
    autoApproved: true,
  });
  expect(await getReview(await selectCourseById('1'), conversation, review.id)).toMatchObject({
    kind: 'action',
    status: 'decided',
    autoApproved: true,
  });
});

it('refuses an action the instructor lacks the role for, when asked and when it runs', async () => {
  review.input.points = 4;
  await expect(requestAutoApproval(limitedConversation)).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining('Student Data Editor access in the course instance "Sp15"'),
  });
  expect(await storedResult(limitedConversation)).toBeNull();

  // The role was there when the agent asked, but was removed before the instructor approved.
  await expect(requestAutoApproval()).resolves.toEqual({ approved: false });
  const setRole = (course_instance_role: 'None' | 'Student Data Editor') =>
    updateCourseInstancePermissionsRole({
      course_id: '1',
      course_instance_id: '1',
      user_id: owner.id,
      course_instance_role,
      authn_user_id: '1',
    });
  await setRole('None');
  try {
    await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  } finally {
    await setRole('Student Data Editor');
  }
  expect(await storedResult()).toMatchObject({
    result: {
      outcome: { status: 'failed', message: expect.stringContaining('Student Data Editor') },
    },
  });
  expect(await points(questionIds[0])).toBe(3);
});

it('records a run that fails partway as failed, and changes nothing', async () => {
  // The score is written before the missing submission for the feedback is found.
  review.input = { ...review.input, points: 5, feedback: 'Good work.' };
  await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  expect(await storedResult()).toMatchObject({
    result: { outcome: { status: 'failed', message: expect.stringContaining('no submission') } },
  });
  expect(await points(questionIds[0])).toBe(3);
});

async function runAction(name: string, input: Record<string, unknown>, user = owner) {
  const ctx = await buildCourseActionContext(user, '1');
  return await runInTransactionAsync(() => COURSE_AGENT_ACTIONS[name].run(ctx, input));
}

const enrollmentId = (user: User) =>
  queryScalar(sql.select_enrollment_id, { user_id: user.id }, IdSchema);

it('reports an issue on a question version, as the "Report an issue" button does', async () => {
  const variant_id = await queryScalar(sql.insert_preview_variant, { user_id: owner.id }, IdSchema);
  const { summary } = await runAction('issues_report', {
    variant_id,
    description: 'The figure does not load.',
  });
  const issue_id = /^Reported issue #(\d+) on addNumbers\.$/.exec(summary)![1];
  expect(
    await queryRow(
      sql.select_issue,
      { issue_id },
      z.object({
        variant_id: IdSchema,
        student_message: z.string(),
        manually_reported: z.boolean(),
        user_id: IdSchema,
      }),
    ),
  ).toEqual({
    variant_id,
    student_message: 'The figure does not load.',
    manually_reported: true,
    user_id: owner.id,
  });
});

it("invites students, as the Students page's invite does", async () => {
  const newcomer = 'newcomer@example.com';
  const { summary } = await runAction('students_invite', {
    course_instance_short_name: 'Sp15',
    uids: [newcomer, student.uid, newcomer],
  });
  expect(summary).toBe('Invited 1 student, and skipped 1 already enrolled.');
  expect(
    await queryOptionalScalar(sql.select_enrollment_status, { uid: newcomer }, z.string()),
  ).toBe('invited');
});

it("closes and reopens issues, as the Issues page does, and refuses another course's", async () => {
  const insertIssue = (course_id: string, open: boolean) =>
    queryScalar(sql.insert_issue, { course_id, open }, IdSchema);
  const isOpen = (issue_id: string) =>
    queryScalar(sql.select_issue_open, { issue_id }, z.boolean());
  const auditLogs = (issue_id: string) =>
    queryRows(
      sql.select_issue_audit_logs,
      { issue_id, user_id: owner.id },
      z.object({ old_state: z.unknown(), new_state: z.unknown() }),
    );
  const open = await insertIssue('1', true);
  const closed = await insertIssue('1', false);
  const otherCourse = await queryScalar(sql.insert_other_course, {}, IdSchema);
  const elsewhere = await insertIssue(otherCourse, true);

  await expect(runAction('issues_close', { issue_ids: [open, elsewhere] })).rejects.toThrow(
    `This course has no issue with ID ${elsewhere}.`,
  );
  await expect(runAction('issues_close', { issue_ids: [open] }, assistant)).rejects.toThrow(
    'Editor access to the course',
  );
  expect(await isOpen(open)).toBe(true);
  expect(await isOpen(elsewhere)).toBe(true);

  expect(await runAction('issues_close', { issue_ids: [open, closed] })).toEqual({
    summary: 'Closed 1 issue, and left 1 already closed.',
  });
  expect(await isOpen(open)).toBe(false);
  expect(await auditLogs(open)).toEqual([{ old_state: null, new_state: { open: false } }]);
  expect(await auditLogs(closed)).toEqual([]);

  expect(await runAction('issues_reopen', { issue_ids: [open] })).toEqual({
    summary: 'Reopened 1 issue.',
  });
  expect(await isOpen(open)).toBe(true);
  expect((await auditLogs(open)).at(-1)).toEqual({
    old_state: { open: false },
    new_state: { open: true },
  });
});

it('adds, edits, and removes an extension, as the Publishing page does', async () => {
  const extensions = (course_instance_id = '1') =>
    queryRows(
      sql.select_extensions,
      { course_instance_id },
      z.object({
        id: IdSchema,
        name: z.string().nullable(),
        end_date: z.date(),
        enrollment_ids: z.array(IdSchema).nullable(),
      }),
    );
  const [studentEnrollment, classmateEnrollment] = [
    await enrollmentId(student),
    await enrollmentId(classmate),
  ];
  const add = {
    course_instance_short_name: 'Sp15',
    name: 'Makeup week',
    end_date: '2400-06-01T12:00',
    uids: [student.uid, classmate.uid],
  };
  expect(COURSE_AGENT_ACTIONS.extensions_add.describe(add)).toBe(
    'Extend 2 students\' access to Sp15 until Jun 1, 2400, 12:00 PM, as "Makeup week"',
  );
  // The Publishing page needs course Editor access as well as Student Data Editor.
  await expect(runAction('extensions_add', add, assistant)).rejects.toThrow(
    'Editor access to the course',
  );
  await expect(
    runAction('extensions_add', { ...add, end_date: '2400-05-01T12:00' }),
  ).rejects.toThrow('an extension must end later than that');

  expect(await runAction('extensions_add', add)).toEqual({
    summary: expect.stringMatching(
      /^Added the extension "Makeup week" \(ID \d+\), giving 2 students access until .*2400/,
    ),
  });
  const [added] = await extensions();
  expect(added).toMatchObject({
    name: 'Makeup week',
    enrollment_ids: [studentEnrollment, classmateEnrollment].sort((a, b) => Number(a) - Number(b)),
  });
  await expect(runAction('extensions_add', add)).rejects.toThrow(
    'already has an extension named "Makeup week"',
  );

  const extension_id = added.id;
  await runAction('extensions_edit', {
    course_instance_short_name: 'Sp15',
    extension_id,
    enrollment_ids: [classmateEnrollment],
  });
  expect(await extensions()).toEqual([{ ...added, enrollment_ids: [classmateEnrollment] }]);

  expect(
    await runAction('extensions_remove', { course_instance_short_name: 'Sp15', extension_id }),
  ).toEqual({ summary: 'Removed the extension "Makeup week", which covered 1 student.' });
  expect(await extensions()).toEqual([]);
});

it("refuses another course instance's extension, and changes nothing", async () => {
  const extension = await insertPublishingExtension({
    courseInstance: await selectCourseInstanceById(
      await queryScalar(sql.select_course_instance_id, { short_name: 'public' }, IdSchema),
    ),
    name: 'Elsewhere',
    endDate: new Date('2400-06-01T00:00:00Z'),
  });
  await expect(
    runAction('extensions_remove', {
      course_instance_short_name: 'Sp15',
      extension_id: extension.id,
    }),
  ).rejects.toThrow(`The course instance "Sp15" has no extension with ID ${extension.id}.`);
  expect(
    await queryRows(
      sql.select_extensions,
      { course_instance_id: extension.course_instance_id },
      z.unknown(),
    ),
  ).toHaveLength(1);
});

it("changes the time limit on a student's attempt, as the Students tab does", async () => {
  const assessment_instance_id = await startAttempt(classmate);
  const attempt = () =>
    queryRow(
      sql.select_attempt,
      { assessment_instance_id, user_id: owner.id },
      z.object({
        open: z.boolean(),
        date_limit: z.date().nullable(),
        score_perc: z.number().nullable(),
        state_logs: z.number(),
        score_logs: z.number(),
      }),
    );
  const input = { ...ASSESSMENT, assessment_instance_ids: [assessment_instance_id] };

  await expect(
    runAction('assessment_instances_set_time_limit', {
      ...input,
      assessment_tid: 'exam1-automaticTestSuite',
      change: 'remove_limit',
    }),
  ).rejects.toThrow(`has no attempt with ID ${assessment_instance_id}`);
  await expect(
    runAction('assessment_instances_set_time_limit', {
      ...input,
      change: 'add_minutes',
      minutes: 10,
    }),
  ).rejects.toThrow('no time limit to add to or subtract from');
  expect(await attempt()).toMatchObject({ date_limit: null, state_logs: 0 });

  expect(
    COURSE_AGENT_ACTIONS.assessment_instances_set_time_limit.describe({
      ...input,
      change: 'set_remaining_minutes',
      minutes: 30,
    }),
  ).toBe('Give 1 attempt on hw1-automaticTestSuite 30 minutes from now');
  await runAction('assessment_instances_set_time_limit', {
    ...input,
    change: 'set_remaining_minutes',
    minutes: 30,
  });
  const limited = await attempt();
  expect(limited.state_logs).toBe(1);
  expect(limited.date_limit?.getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);
  expect(limited.date_limit?.getTime()).toBeLessThan(Date.now() + 31 * 60_000);

  await execute(sql.close_attempt, { assessment_instance_id });
  await expect(
    runAction('assessment_instances_set_time_limit', { ...input, change: 'remove_limit' }),
  ).rejects.toThrow('This attempt is closed');
  expect(
    await runAction('assessment_instances_set_time_limit', {
      ...input,
      change: 'remove_limit',
      reopen_closed: true,
    }),
  ).toEqual({ summary: 'Changed the time limit on 1 attempt, reopening 1 that had closed.' });
  expect(await attempt()).toMatchObject({ open: true, date_limit: null, state_logs: 2 });

  expect(
    await runAction('assessment_instances_set_score', {
      ...ASSESSMENT,
      assessment_instance_id,
      score_perc: 80,
    }),
  ).toEqual({
    summary: expect.stringMatching(
      /^Set the attempt's total score to 80% \(.* points\), which was 0%\.$/,
    ),
  });
  expect(await attempt()).toMatchObject({ score_perc: 80, score_logs: 1 });
});

it('adds students to a label and removes them, as the Students page does', async () => {
  const members = (label_name: string) =>
    queryScalars(sql.select_label_members, { label_name }, IdSchema);
  const auditEvents = (action_detail: string) =>
    queryScalar(sql.count_label_audit_events, { action_detail, user_id: owner.id }, z.number());
  const [studentEnrollment, classmateEnrollment] = [
    await enrollmentId(student),
    await enrollmentId(classmate),
  ];
  const label = { course_instance_short_name: 'Sp15', label_name: 'Extra time' };

  await expect(
    runAction('student_labels_add_students', {
      ...label,
      uids: [student.uid, 'nobody@example.com'],
    }),
  ).rejects.toThrow('has no student with UID nobody@example.com');
  await expect(
    runAction('student_labels_add_students', {
      ...label,
      enrollment_ids: [studentEnrollment],
      uids: [classmate.uid],
    }),
  ).rejects.toThrow('either enrollment_ids or uids');
  expect(await members('Extra time')).toEqual([]);

  expect(await runAction('student_labels_add_students', { ...label, uids: [student.uid] })).toEqual(
    { summary: 'Added 1 student to the label "Extra time".' },
  );
  expect(
    await runAction('student_labels_add_students', {
      ...label,
      enrollment_ids: [studentEnrollment, classmateEnrollment],
    }),
  ).toEqual({
    summary: 'Added 1 student to the label "Extra time", and left 1 who already had it.',
  });
  expect(await members('Extra time')).toHaveLength(2);
  expect(await auditEvents('enrollment_added')).toBe(2);

  expect(
    await runAction('student_labels_remove_students', {
      ...label,
      enrollment_ids: [classmateEnrollment],
    }),
  ).toEqual({ summary: 'Removed 1 student from the label "Extra time".' });
  expect(await members('Extra time')).toEqual([studentEnrollment]);
  expect(await auditEvents('enrollment_removed')).toBe(1);
});

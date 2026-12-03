import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { Review } from '@prairielearn/course-agent-types';
import {
  loadSqlEquiv,
  queryOptionalScalar,
  queryRow,
  queryScalar,
  queryScalars,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import type { CourseAgentConversation, User } from '../../../../lib/db-types.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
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
  [student] = await generateAndEnrollUsers({ count: 1, course_instance_id: '1' });
  const assessment_instance_id = await makeAssessmentInstance({
    assessment: await selectAssessmentByTid({
      course_instance_id: '1',
      tid: ASSESSMENT.assessment_tid,
    }),
    user_id: student.id,
    authn_user_id: student.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  questionIds = await queryScalars(
    sql.select_instance_question_ids,
    { assessment_instance_id },
    IdSchema,
  );
});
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

async function runAction(name: string, input: Record<string, unknown>) {
  const ctx = await buildCourseActionContext(owner, '1');
  return await runInTransactionAsync(() => COURSE_AGENT_ACTIONS[name].run(ctx, input));
}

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

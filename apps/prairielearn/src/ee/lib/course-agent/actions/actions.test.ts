import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { Review } from '@prairielearn/course-agent-types';
import {
  loadSqlEquiv,
  queryRows,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import type { CourseAgentConversation, User } from '../../../../lib/db-types.js';
import { insertReportedIssue } from '../../../../lib/issues.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../../../../models/course-permissions.js';
import { selectCourseById } from '../../../../models/course.js';
import { generateAndEnrollUsers } from '../../../../models/enrollment.js';
import { selectIssuesByIdsInCourse } from '../../../../models/issue.js';
import { selectOptionalVariantById } from '../../../../models/variant.js';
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

import { CourseActionError, action, buildCourseActionContext } from './action.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

// Other suites can load the real dependencies because Vitest disables module isolation.
vi.hoisted(() => vi.resetModules());

vi.mock('../client.js', () => ({
  getCourseAgentReview: vi.fn(),
  deliverCourseAgentReviewResult: vi.fn(),
  resumeCourseAgentConversation: vi.fn(),
}));

const sql = loadSqlEquiv(import.meta.url);

let owner: User;
// A course owner with no access to student data.
let limited: User;
let student: User;
let conversation: CourseAgentConversation;
let limitedConversation: CourseAgentConversation;
// Its owner has no role in the course.
let studentConversation: CourseAgentConversation;
let studentVariantId: string;
let review: Extract<Review, { kind: 'action' }>;

const issues = (variant_id: string) =>
  queryRows(
    sql.select_issues,
    { variant_id },
    z.object({ student_message: z.string(), manually_reported: z.boolean(), user_id: IdSchema }),
  );

beforeAll(async () => {
  await helperDb.before();
  await helperCourse.syncCourse();
  const insertOwner = (uid: string) =>
    insertCoursePermissionsByUserUid({
      course_id: '1',
      uid,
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
  owner = await insertOwner('owner@example.com');
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: owner.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  conversation = await insertConversation(owner.id);
  limited = await insertOwner('limited@example.com');
  limitedConversation = await insertConversation(limited.id);
  [student] = await generateAndEnrollUsers({ count: 1, course_instance_id: '1' });
  studentConversation = await insertConversation(student.id);
  const assessment_instance_id = await makeAssessmentInstance({
    assessment: await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw1-automaticTestSuite',
    }),
    user_id: student.id,
    authn_user_id: student.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  studentVariantId = await queryScalar(
    sql.insert_student_variant,
    {
      user_id: student.id,
      instance_question_id: await queryScalar(
        sql.select_instance_question_id,
        { assessment_instance_id },
        IdSchema,
      ),
    },
    IdSchema,
  );
});
afterAll(helperDb.after);

beforeEach(async () => {
  vi.resetAllMocks();
  review = {
    id: crypto.randomUUID(),
    kind: 'action',
    action: 'issues_report',
    input: {
      variant_id: await queryScalar(sql.insert_preview_variant, { user_id: owner.id }, IdSchema),
      description: 'The figure does not load.',
    },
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
  const variantId = z.string().parse(review.input.variant_id);
  expect(await getReview(await selectCourseById('1'), conversation, review.id)).toEqual({
    kind: 'action',
    status: 'pending',
    action: 'issues_report',
  });
  await expect(requestAutoApproval()).resolves.toEqual({ approved: false });
  expect(await issues(variantId)).toEqual([]);
  await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  const reported = [
    { student_message: 'The figure does not load.', manually_reported: true, user_id: owner.id },
  ];
  expect(await issues(variantId)).toEqual(reported);
  const result = {
    kind: 'action',
    action: review.action,
    input: review.input,
    decision: 'approved',
    outcome: {
      status: 'succeeded',
      summary: expect.stringMatching(/^Reported issue #\d+ on addNumbers\.$/),
    },
  };
  expect(await storedResult()).toEqual({ kind: 'action', result });
  expect(deliverCourseAgentReviewResult).toHaveBeenCalledExactlyOnceWith(
    conversation.agent_conversation_id,
    review.id,
    result,
  );

  await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  await expect(decide('denied')).rejects.toThrow('already has a different decision');
  expect(await issues(variantId)).toEqual(reported);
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
  expect(await issues(z.string().parse(review.input.variant_id))).toHaveLength(1);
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

it('refuses a request when asked if its input does not parse or its owner lacks the role', async () => {
  await expect(requestAutoApproval(studentConversation)).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining('access'),
  });
  expect(await storedResult(studentConversation)).toBeNull();

  review.input = { variant_id: review.input.variant_id };
  await expect(requestAutoApproval()).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining('description'),
  });
  expect(await storedResult()).toBeNull();
});

it('records a run the instructor may not carry out as failed, and changes nothing', async () => {
  // Whose version it is, and so which role it needs, is only known once the run looks it up.
  review.input.variant_id = studentVariantId;
  await expect(requestAutoApproval(limitedConversation)).resolves.toEqual({ approved: false });
  await expect(decide('approved', limited, limitedConversation)).resolves.toEqual({
    decision: 'approved',
  });
  expect(await storedResult(limitedConversation)).toMatchObject({
    result: {
      outcome: { status: 'failed', message: expect.stringContaining('Student Data Viewer') },
    },
  });
  expect(await issues(studentVariantId)).toEqual([]);
});

it('undoes what a run wrote before it failed', async () => {
  const variantId = z.string().parse(review.input.variant_id);
  COURSE_AGENT_ACTIONS.fails_after_writing = action({
    description: 'Reports an issue, then fails.',
    requiredRole: ['Previewer'],
    input: z.strictObject({}),
    run: async ({ ctx }) => {
      await insertReportedIssue({
        variant: (await selectOptionalVariantById(variantId))!,
        description: 'Written before the failure.',
        reportedBy: 'instructor',
        courseData: {},
        userId: ctx.user.id,
        authnUserId: ctx.user.id,
      });
      throw new CourseActionError('It failed after writing.');
    },
  });
  review = { ...review, action: 'fails_after_writing', input: {} };
  try {
    await expect(decide('approved')).resolves.toEqual({ decision: 'approved' });
  } finally {
    delete COURSE_AGENT_ACTIONS.fails_after_writing;
  }
  expect(await storedResult()).toMatchObject({
    result: { outcome: { status: 'failed', message: 'It failed after writing.' } },
  });
  expect(await issues(variantId)).toEqual([]);
});

async function runAction(name: string, input: Record<string, unknown>) {
  const ctx = await buildCourseActionContext(owner, '1');
  return await runInTransactionAsync(() => COURSE_AGENT_ACTIONS[name].run(ctx, input));
}

it('closes and reopens issues, as the Issues page does', async () => {
  const reported = await runAction('issues_report', review.input);
  const issue_ids = [/#(\d+)/.exec(reported.summary)![1]];
  const open = async () =>
    (await selectIssuesByIdsInCourse({ course_id: '1', issue_ids })).map((issue) => issue.open);

  expect(await runAction('issues_close', { issue_ids })).toEqual({ summary: 'Closed 1 issue.' });
  expect(await open()).toEqual([false]);
  expect(await runAction('issues_close', { issue_ids })).toEqual({
    summary: 'Closed 0 issues, and left 1 already closed.',
  });
  expect(await runAction('issues_reopen', { issue_ids })).toEqual({
    summary: 'Reopened 1 issue.',
  });
  expect(await open()).toEqual([true]);
  await expect(runAction('issues_close', { issue_ids: ['999999999'] })).rejects.toThrow(
    'no issue with ID 999999999',
  );
});

it('adds and removes label members, and is refused when asked without student data access', async () => {
  const input = {
    course_instance_short_name: 'Sp15',
    label_name: 'Section A',
    uids: [student.uid],
  };
  expect(await runAction('student_labels_add_students', input)).toEqual({
    summary: 'Added 1 student to the label "Section A".',
  });
  expect(await runAction('student_labels_add_students', input)).toEqual({
    summary: 'Added 0 students to the label "Section A", and left 1 who already had it.',
  });
  expect(await runAction('student_labels_remove_students', input)).toEqual({
    summary: 'Removed 1 student from the label "Section A".',
  });
  await expect(
    runAction('student_labels_add_students', { ...input, uids: ['nobody@example.com'] }),
  ).rejects.toThrow('no student with UID nobody@example.com');

  // The role is in the course instance the input names, so it is checked before anyone is asked.
  review = { ...review, action: 'student_labels_add_students', input };
  await expect(requestAutoApproval(limitedConversation)).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining('Student Data Editor access in the course instance "Sp15"'),
  });
  expect(await storedResult(limitedConversation)).toBeNull();
});
